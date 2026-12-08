import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BridgeClient } from '../src/bridge.js';
import { ClientLogTail } from '../src/clientLog.js';
import type { DevconClient } from '../src/devcon.js';
import { EventHub, eventKey } from '../src/events.js';
import { ServerLogTail } from '../src/serverLog.js';
import type { BridgeEvent, BridgeEventsResponse, DevconStatus, LogEvent, ReadResult } from '../src/types.js';

/** Minimal stand-in for DevconClient: a ring the test fills by hand. */
class FakeDevcon {
  connected = true;
  ring: LogEvent[] = [];
  status(): DevconStatus {
    return { state: this.connected ? 'connected' : 'disconnected', channels: [], commands: 0, firstSeq: 0, nextSeq: this.ring.length };
  }
  readSince(seq: number | undefined): ReadResult<number> {
    return { events: this.ring.slice(seq ?? 0), next: this.ring.length, hasMore: false };
  }
  push(text: string, extra: Partial<LogEvent> = {}): void {
    this.ring.push({ source: 'client', seq: this.ring.length, ts: Date.now(), level: 'info', text, ...extra });
  }
}

class FakeBridge {
  events: BridgeEvent[] = [];
  down = false;
  async eventsCall(since?: number, limit = 500): Promise<BridgeEventsResponse> {
    if (this.down) throw new Error('bridge rate limited (HTTP 429)');
    const nextSeq = this.events.length + 1;
    const evs = since ? this.events.filter((e) => e.seq >= since).slice(0, limit) : this.events.slice(-limit);
    return { ok: true, events: evs, next: evs.length ? evs.at(-1)!.seq + 1 : since ? since : nextSeq, dropped: 0 };
  }
  push(kind: BridgeEvent['kind'], text: string, level: BridgeEvent['level'] = 'info'): void {
    this.events.push({ seq: this.events.length + 1, ts: Date.now(), kind, level, text, channel: 'resources' });
  }
}

let dir: string;
let serverLog: string;
let clientDir: string;
let clientFile: string;
let devcon: FakeDevcon;
let bridge: FakeBridge;
let hub: EventHub;

const clientLine = (text: string): string => `[    1234] [b3570_GTAProce]             MainThrd/ ${text}\n`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fdm-events-'));
  serverLog = join(dir, 'fxserver.log');
  writeFileSync(serverLog, '[           resources] Started resource old\n');
  clientDir = join(dir, 'clogs');
  mkdirSync(clientDir);
  clientFile = join(clientDir, 'CitizenFX_log_2026-12-06T120000.log');
  writeFileSync(clientFile, clientLine('boot'));
  devcon = new FakeDevcon();
  bridge = new FakeBridge();
  const bridgeLike = { events: (s?: number, l?: number) => bridge.eventsCall(s, l) } as unknown as BridgeClient;
  hub = new EventHub({
    serverLog: new ServerLogTail({ logPath: serverLog }),
    clientLog: new ClientLogTail({ logDir: clientDir }),
    devcon: devcon as unknown as DevconClient,
    bridge: bridgeLike,
  });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('EventHub', () => {
  it('a mark taken while the bridge is down does not return older bridge events later', async () => {
    bridge.push('resource', 'Started resource myres');
    bridge.events.at(-1)!.ts = Date.now() - 5000;
    bridge.down = true;
    const mark = await hub.markToken();
    bridge.down = false;
    bridge.push('test', 'new event');
    const r = await hub.read(mark, { sources: ['bridge'] });
    expect(r.events.map((e) => e.text)).toEqual(['new event']);
    bridge.push('test', 'after');
    const r2 = await hub.read(r.next, { sources: ['bridge'] });
    expect(r2.events.map((e) => e.text)).toEqual(['after']);
  });

  it('mark + read returns only new events from every source', async () => {
    const mark = await hub.markToken();
    appendFileSync(serverLog, '[           resources] Started resource a\n');
    bridge.push('test', 'test x PASS');
    devcon.push('hello from client');
    const r = await hub.read(mark);
    expect(r.events.map((e) => `${e.via}:${e.text}`)).toEqual([
      'fxserver.log:Started resource a',
      'bridge:test x PASS',
      'devcon:hello from client',
    ]);
    expect(r.channels).toEqual({ server: true, client: 'devcon', bridge: true });
    const again = await hub.read(r.next);
    expect(again.events).toEqual([]);
  });

  it('dedups the same client error from devcon and the client log file, in either order', async () => {
    const mark = await hub.markToken();
    const err = 'SCRIPT ERROR: @x/client.lua:5: boom';
    devcon.push(err, { level: 'error', resource: 'x', file: '@x/client.lua', line: 5 });
    appendFileSync(clientFile, clientLine(err));
    const r1 = await hub.read(mark);
    expect(r1.events.filter((e) => e.level === 'error').map((e) => e.via)).toEqual(['devcon']);

    // File first, devcon later.
    const err2 = 'SCRIPT ERROR: @x/client.lua:9: second';
    appendFileSync(clientFile, clientLine(err2));
    const r2 = await hub.read(r1.next);
    expect(r2.events.map((e) => e.via)).toEqual(['client.log']);
    devcon.push(err2, { level: 'error', resource: 'x', file: '@x/client.lua', line: 9 });
    const r3 = await hub.read(r2.next);
    expect(r3.events).toEqual([]);
  });

  it('falls back to the client log file when devcon is down', async () => {
    devcon.connected = false;
    const mark = await hub.markToken();
    appendFileSync(clientFile, clientLine('only in file'));
    const r = await hub.read(mark, { sources: ['client'] });
    expect(r.channels.client).toBe('file');
    expect(r.events.map((e) => e.text)).toEqual(['only in file']);
    expect(r.notes.join()).toMatch(/devcon\) not connected/);
  });

  it('dedups lifecycle lines between the bridge and fxserver.log; bridge console only when the file is missing', async () => {
    const mark = await hub.markToken();
    bridge.push('resource', 'Started resource a');
    bridge.push('console', 'Started resource a');
    appendFileSync(serverLog, '[           resources] Started resource a (1 warning)\n');
    const r = await hub.read(mark, { sources: ['server', 'bridge'] });
    expect(r.events.map((e) => e.via)).toEqual(['fxserver.log']);

    rmSync(serverLog);
    bridge.push('console', 'printed on server');
    const r2 = await hub.read(r.next, { sources: ['server'] });
    expect(r2.channels.server).toBe(false);
    expect(r2.events.map((e) => `${e.via}:${e.text}`)).toEqual(['bridge:printed on server']);
  });

  it('eventKey normalizes lifecycle and error lines', () => {
    const base = { source: 'server' as const, seq: 0, ts: 0, level: 'info' as const };
    expect(eventKey({ ...base, text: 'Started resource a (1 warning)' })).toBe(eventKey({ ...base, text: 'Started resource a' }));
    expect(eventKey({ ...base, text: 'Stopping resource a' })).toBe(eventKey({ ...base, text: 'Stopped resource a' }));
    const e = { ...base, level: 'error' as const, file: '@a/b.lua', line: 3 };
    expect(eventKey({ ...e, text: 'SCRIPT ERROR: @a/b.lua:3: x' })).toBe(eventKey({ ...e, text: 'SCRIPT ERROR:  @a/b.lua:3:  x' }));
  });

  it('rejects a garbage cursor', async () => {
    await expect(hub.read('not-a-cursor!!')).rejects.toThrow(/Invalid cursor/);
  });
});

describe('EventHub reads the sources together', () => {
  it('starts the file, bridge and client reads together, keeps the order of the result and asks the bridge once per read', async () => {
    const mark = await hub.markToken();
    let bridgeCalls = 0;
    const order: string[] = [];
    const real = bridge.eventsCall.bind(bridge);
    bridge.eventsCall = async (s, l) => {
      bridgeCalls++;
      order.push('bridge-start');
      await new Promise((r) => setTimeout(r, 40));
      order.push('bridge-end');
      return real(s, l);
    };
    const serverRead = (hub as unknown as { deps: { serverLog: ServerLogTail } }).deps.serverLog;
    const realRead = serverRead.readSince.bind(serverRead);
    serverRead.readSince = async (c, o) => {
      order.push('file-start');
      await new Promise((r) => setTimeout(r, 40));
      order.push('file-end');
      return realRead(c, o);
    };
    appendFileSync(serverLog, '[           resources] Started resource b\n');
    bridge.push('test', 'test y PASS');
    devcon.push('client says hi');
    const r = await hub.read(mark, { bridgeConsole: 'include' });
    expect(r.events.map((e) => e.via)).toEqual(['fxserver.log', 'bridge', 'devcon']);
    expect(bridgeCalls).toBe(1);
    // Both slow reads were in flight at the same time.
    expect(order.indexOf('bridge-start')).toBeLessThan(order.indexOf('file-end'));
    expect(order.indexOf('file-start')).toBeLessThan(order.indexOf('bridge-end'));
  });
});
