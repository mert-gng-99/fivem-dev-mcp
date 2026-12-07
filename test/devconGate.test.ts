import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClientLogTail } from '../src/clientLog.js';
import { DevconClient } from '../src/devcon.js';
import { DevconGate } from '../src/devconGate.js';
import { sleep } from '../src/util.js';

function ainf(): Buffer {
  const cl = Buffer.from('"FiveM.exe"\0');
  const b = Buffer.alloc(97 + cl.length);
  b.write('AINF', 0, 'ascii');
  b.writeUInt16BE(211, 4);
  b.writeUInt32BE(b.length, 6);
  b.write('CitizenFX', 24, 'ascii');
  b.write('FiveM', 56, 'ascii');
  b.writeUInt32BE(cl.length, 93);
  cl.copy(b, 97);
  return b;
}

let dir: string;
let stateDir: string;
let logDir: string;
let logFile: string;
let server: net.Server;
let port: number;
let connections: number;
let players: number | 'error';
let clock: number;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fdm-gate-'));
  stateDir = join(dir, 'state');
  logDir = join(dir, 'logs');
  mkdirSync(logDir);
  logFile = join(logDir, 'CitizenFX_log_2026-01-01T00_00_00.log');
  writeFileSync(logFile, 'boot\n');
  const old = new Date(Date.now() - 60_000);
  utimesSync(logFile, old, old);
  connections = 0;
  players = 1;
  clock = Date.now();
  server = net.createServer((sock) => {
    connections++;
    sock.on('error', () => undefined);
    sock.on('data', (d) => {
      if (d.toString('ascii', 0, 4) === 'PPCR') sock.write(ainf());
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as net.AddressInfo).port;
});

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  await new Promise<void>((r) => {
    server.closeAllConnections?.();
    server.close(() => r());
  });
  rmSync(dir, { recursive: true, force: true });
});

function make(mode: 'off' | 'lazy', extra: Partial<ConstructorParameters<typeof DevconGate>[0]> = {}) {
  const devcon = new DevconClient({ host: '127.0.0.1', ports: [port], quietMs: 0 });
  const gate = new DevconGate({
    config: { devcon: mode },
    devcon,
    clientLog: new ClientLogTail({ logDir }),
    ping: async () => {
      if (players === 'error') throw new Error('bridge down');
      return { players: Array.from({ length: players }, () => ({})) };
    },
    now: () => clock,
    stateDir,
    crashPollMs: 50,
    heartbeatMs: 50,
    ...extra,
  });
  cleanups.push(() => gate.dispose());
  return { gate, devcon };
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor timeout');
    await sleep(10);
  }
}

describe('DevconGate mode off', () => {
  it('never connects and reports disabled', async () => {
    const { gate } = make('off');
    expect(await gate.ensure('test')).toBe(false);
    await sleep(100);
    expect(connections).toBe(0);
    expect(gate.status()).toMatchObject({ mode: 'off', state: 'disabled' });
    expect(gate.status().note).toMatch(/client log/);
    gate.hold()();
    expect(existsSync(stateDir)).toBe(false);
  });
});

describe('DevconGate lazy mode', () => {
  it('connects when the gate is open, once, and takes the lock', async () => {
    const { gate } = make('lazy');
    expect(await gate.ensure('test')).toBe(true);
    expect(await gate.ensure('again')).toBe(true);
    expect(connections).toBe(1);
    expect(gate.status().state).toBe('connected');
    expect(JSON.parse(readFileSync(gate.lockPath, 'utf8')).pid).toBe(process.pid);
  });

  it('stays standby when a live process owns the lock', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},5000)'], { stdio: 'ignore' });
    cleanups.push(async () => void child.kill());
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'devcon.lock'), JSON.stringify({ pid: child.pid, heartbeatAt: Date.now() }));
    const { gate } = make('lazy');
    expect(await gate.ensure('test')).toBe(false);
    expect(connections).toBe(0);
    expect(gate.status()).toMatchObject({ state: 'standby' });
    expect(gate.status().note).toBe('another fivem-dev-mcp process owns the F8 socket');
  });

  it('steals a lock of a dead pid', async () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'devcon.lock'), JSON.stringify({ pid: 999999, heartbeatAt: Date.now() }));
    const { gate } = make('lazy');
    expect(await gate.ensure('test')).toBe(true);
    expect(JSON.parse(readFileSync(gate.lockPath, 'utf8')).pid).toBe(process.pid);
  });

  it('steals a lock with an old heartbeat even for a live pid', async () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'devcon.lock'), JSON.stringify({ pid: process.ppid, heartbeatAt: Date.now() - 20_000 }));
    const { gate } = make('lazy');
    expect(await gate.ensure('test')).toBe(true);
  });

  it('refreshes the heartbeat while it owns the lock', async () => {
    const { gate } = make('lazy');
    await gate.ensure('test');
    const first = JSON.parse(readFileSync(gate.lockPath, 'utf8')).heartbeatAt as number;
    await sleep(200);
    expect(JSON.parse(readFileSync(gate.lockPath, 'utf8')).heartbeatAt).toBeGreaterThan(first);
  });

  describe('gate closed', () => {
    const closed = async (setup: () => void, re: RegExp, dev?: Partial<ConstructorParameters<typeof DevconGate>[0]>) => {
      const { gate } = make('lazy', dev);
      setup();
      expect(await gate.ensure('test')).toBe(false);
      expect(gate.status().note).toMatch(re);
      expect(connections).toBe(0);
    };

    it('client log changed 1 s ago', () =>
      closed(() => {
        const t = new Date(clock - 1000);
        utimesSync(logFile, t, t);
      }, /last 5 s/));
    it('no client log', async () => {
      rmSync(logFile);
      await closed(() => undefined, /no client log/);
    });
    it('a hold is active', () => {
      const { gate } = make('lazy');
      const release = gate.hold();
      return gate.ensure('t').then((ok) => {
        expect(ok).toBe(false);
        expect(gate.status().note).toMatch(/running/);
        release();
        expect(connections).toBe(0);
      });
    });
    it('a hold ended less than 10 s ago, then opens', async () => {
      const { gate } = make('lazy');
      gate.hold()();
      expect(await gate.ensure('t')).toBe(false);
      expect(gate.status().note).toMatch(/10 s/);
      clock += 11_000;
      const t = new Date(clock - 20_000);
      utimesSync(logFile, t, t);
      expect(await gate.ensure('t')).toBe(true);
    });
    it('no players', () => {
      players = 0;
      return closed(() => undefined, /no player/);
    });
    it('bridge error', () => {
      players = 'error';
      return closed(() => undefined, /bridge unreachable/);
    });
    it('marker present', () =>
      closed(() => {
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(join(stateDir, 'devcon.disabled'), JSON.stringify({ at: 'x', module: 'devcon.dll', log: 'l' }));
      }, /stood down after a game crash.*devcon\.dll.*devcon\.disabled/));
    it('last disconnect less than 60 s ago, and no auto reconnect', async () => {
      const { gate, devcon } = make('lazy');
      expect(await gate.ensure('t')).toBe(true);
      await devcon.stop();
      await waitFor(() => !existsSync(gate.lockPath));
      expect(await gate.ensure('t')).toBe(false);
      expect(gate.status().note).toMatch(/60 s/);
      expect(connections).toBe(1);
      clock += 61_000;
      const t = new Date(clock - 20_000);
      utimesSync(logFile, t, t);
      expect(await gate.ensure('t')).toBe(true);
      expect(connections).toBe(2);
    });
  });

  it('a refused connection frees the lock and starts the cooldown', async () => {
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const dead = (s.address() as net.AddressInfo).port;
    await new Promise<void>((r) => s.close(() => r()));
    const devcon = new DevconClient({ host: '127.0.0.1', ports: [dead], quietMs: 0 });
    const gate = new DevconGate({ config: { devcon: 'lazy' }, devcon, clientLog: new ClientLogTail({ logDir }), ping: async () => ({ players: [{}] }), now: () => clock, stateDir });
    cleanups.push(() => gate.dispose());
    expect(await gate.ensure('t')).toBe(false);
    expect(existsSync(gate.lockPath)).toBe(false);
    expect(await gate.ensure('t')).toBe(false);
    expect(gate.status().note).toMatch(/60 s/);
  });

  it('stands down for good when a crash line appears in the client log', async () => {
    const { gate, devcon } = make('lazy');
    expect(await gate.ensure('t')).toBe(true);
    appendFileSync(logFile, 'An error at ntdll.dll+112FC5 caused FiveM to stop working\nstack: devcon.dll+10139\n');
    await waitFor(() => existsSync(join(stateDir, 'devcon.disabled')));
    const marker = JSON.parse(readFileSync(join(stateDir, 'devcon.disabled'), 'utf8'));
    expect(marker.module).toBe('devcon.dll');
    expect(marker.log).toBe('CitizenFX_log_2026-01-01T00_00_00.log');
    await waitFor(() => devcon.status().state !== 'connected');
    expect(gate.status().state).toBe('stood_down');
    expect(gate.status().note).toMatch(/Delete .*devcon\.disabled to allow the F8 socket again/);
    expect(existsSync(gate.lockPath)).toBe(false);
    clock += 120_000;
    expect(await gate.ensure('t')).toBe(false);
    // Another process sees the marker too.
    const other = make('lazy');
    expect(await other.gate.ensure('t')).toBe(false);
    expect(connections).toBe(1);
  });

  it('dispose releases its own lock and leaves a foreign one', async () => {
    const { gate } = make('lazy');
    await gate.ensure('t');
    await gate.dispose();
    expect(existsSync(gate.lockPath)).toBe(false);

    const second = make('lazy');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(second.gate.lockPath, JSON.stringify({ pid: 1, heartbeatAt: Date.now() }));
    await second.gate.dispose();
    expect(existsSync(second.gate.lockPath)).toBe(true);
  });
});
