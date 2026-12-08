// wait_for_log with a server print: the bridge ring line matches at once, the later fxserver.log copy is not matched again.
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BridgeClient } from '../src/bridge.js';
import type { AppContext } from '../src/context.js';
import { EventHub } from '../src/events.js';
import { ServerLogTail } from '../src/serverLog.js';
import { waitForLogAction } from '../src/tools/logTools.js';
import type { BridgeEvent, BridgeEventsResponse } from '../src/types.js';

class FakeBridge {
  events: BridgeEvent[] = [];
  down = false;
  async eventsCall(since?: number, limit = 500): Promise<BridgeEventsResponse> {
    if (this.down) throw new Error('bridge rate limited (HTTP 429)');
    const evs = since ? this.events.filter((e) => e.seq >= since).slice(0, limit) : this.events.slice(-limit);
    return { ok: true, events: evs, next: evs.length ? evs.at(-1)!.seq + 1 : since ? since : this.events.length + 1, dropped: 0 };
  }
  print(resource: string, text: string): void {
    this.events.push({ seq: this.events.length + 1, ts: Date.now(), kind: 'console', level: 'info', text, channel: `script:${resource}`, resource });
  }
  other(kind: BridgeEvent['kind'], text: string): void {
    this.events.push({ seq: this.events.length + 1, ts: Date.now(), kind, level: 'info', text, channel: 'mcp_bridge', resource: 'mcp_bridge' });
  }
}

let dir: string;
let log: string;
let bridge: FakeBridge;
let hub: EventHub;
let ctx: AppContext;
const fileLine = (res: string, text: string): string => `[    script:${res}] ${text}\n`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fdm-ring-'));
  log = join(dir, 'fxserver.log');
  writeFileSync(log, '[           resources] Started resource old\n');
  bridge = new FakeBridge();
  hub = new EventHub({ serverLog: new ServerLogTail({ logPath: log }), bridge: { events: (s?: number, l?: number) => bridge.eventsCall(s, l) } as unknown as BridgeClient });
  ctx = { hub, config: { bridgeResourceName: 'mcp_bridge' } } as unknown as AppContext;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const wait = (pattern: string, extra: Record<string, unknown> = {}) =>
  waitForLogAction(ctx, { pattern, sources: ['server'], timeoutMs: 1500, ringLines: true, ...extra } as never);

describe('wait_for_log ring lines', () => {
  it('matches a print from the ring before the file has it, and not again when the file copy comes later', async () => {
    const mark = await hub.mark();
    bridge.print('myres', 'claim done 5');
    const w = await wait('claim done', { cursor: mark });
    expect(w.hits).toHaveLength(1);
    expect(w.hits[0]!.via).toBe('bridge');
    // The file copy arrives 4 s later: same cursor chain, no second match.
    appendFileSync(log, fileLine('myres', 'claim done 5'));
    const again = await waitForLogAction(ctx, { pattern: 'claim done', sources: ['server'], timeoutMs: 400, ringLines: true, cursor: w.cursor });
    expect(again.hits).toHaveLength(0);
  });

  it('two identical real prints give two matches', async () => {
    const mark = await hub.mark();
    bridge.print('myres', 'tick');
    bridge.print('myres', 'tick');
    const w = await wait('tick', { cursor: mark });
    expect(w.hits).toHaveLength(2);
    appendFileSync(log, fileLine('myres', 'tick') + fileLine('myres', 'tick'));
    const again = await waitForLogAction(ctx, { pattern: 'tick', sources: ['server'], timeoutMs: 400, ringLines: true, cursor: w.cursor });
    expect(again.hits).toHaveLength(0);
    // A third print later is a new match.
    appendFileSync(log, fileLine('myres', 'tick'));
    const third = await waitForLogAction(ctx, { pattern: 'tick', sources: ['server'], timeoutMs: 1500, ringLines: true, cursor: again.cursor });
    expect(third.hits).toHaveLength(1);
  });

  it('a marker that only appears in the bridge own lines never matches', async () => {
    const mark = await hub.mark();
    bridge.print('mcp_bridge', 'exec_lua print("MARKER-X")');
    bridge.print('mcp_bridge', 'MARKER-X');
    bridge.other('exec', 'code: print("MARKER-X")');
    bridge.other('test', 'MARKER-X');
    const w = await wait('MARKER-X', { cursor: mark, timeoutMs: 600 });
    expect(w.hits).toHaveLength(0);
  });

  it('a 429 from the bridge falls back to the file only', async () => {
    const mark = await hub.mark();
    bridge.down = true;
    appendFileSync(log, fileLine('myres', 'from the file'));
    const w = await wait('from the file', { cursor: mark });
    expect(w.hits).toHaveLength(1);
    expect(w.hits[0]!.via).toBe('fxserver.log');
  });

  it('without ringLines the old file only behavior stays', async () => {
    const mark = await hub.mark();
    bridge.print('myres', 'only in the ring');
    const w = await wait('only in the ring', { cursor: mark, ringLines: false, timeoutMs: 600 });
    expect(w.hits).toHaveLength(0);
  });
});
