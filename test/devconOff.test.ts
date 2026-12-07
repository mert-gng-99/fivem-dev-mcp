import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { AppContext } from '../src/context.js';
import { createServer } from '../src/server.js';
import { getStatus } from '../src/status.js';
import { luaBytes } from '../src/tools/gameTools.js';

const root = join(import.meta.dirname, '..');

describe('config devcon', () => {
  const load = (env: Record<string, string>) => loadConfig({ env, projectRoot: 'C:/p', configPath: 'C:/nope/missing.json' });
  it('defaults to off with one port', () => {
    const c = load({ LOCALAPPDATA: 'C:/L' });
    expect(c.devcon).toBe('off');
    expect(c.devconPorts).toEqual([29200]);
    expect(c.devconStateDir).toBe(join('C:/L', 'fivem-dev-mcp'));
  });
  it('accepts lazy and a state dir, rejects anything else', () => {
    expect(load({ FIVEM_DEVCON: 'lazy', FIVEM_DEVCON_STATE_DIR: 'C:/s' })).toMatchObject({ devcon: 'lazy', devconStateDir: 'C:/s' });
    expect(() => load({ FIVEM_DEVCON: 'on' })).toThrow(/off.*lazy/);
  });
});

describe('static checks', () => {
  it('one-shot scripts force devcon off', () => {
    for (const f of ['scripts/call.mjs', 'scripts/smoke.mjs']) expect(readFileSync(join(root, f), 'utf8')).toContain("FIVEM_DEVCON: 'off'");
  });
  it('index.ts never starts the devcon client', () => {
    expect(readFileSync(join(root, 'src/index.ts'), 'utf8')).not.toMatch(/devcon\.start\(/);
  });
});

describe('luaBytes', () => {
  const decode = (lit: string) => Buffer.from([...lit.slice(1, -1).matchAll(/\\(\d{3})/g)].map((m) => Number(m[1]))).toString('utf8');
  it('encodes every byte as a decimal escape and round-trips', () => {
    const cmd = 'say "hi" \\ \nquit é';
    const lit = luaBytes(cmd);
    expect(lit).toMatch(/^"(\\\d{3})+"$/);
    expect(decode(lit)).toBe(cmd);
  });
});

function ctxFor(over: Record<string, unknown> = {}, bridge: Record<string, unknown> = {}): AppContext {
  return {
    config: loadConfig({ env: {}, projectRoot: 'C:/p', configPath: 'C:/nope/missing.json' }),
    hub: {
      mark: async () => ({ v: 1 }),
      read: async () => ({ events: [{ seq: 0, level: 'info', source: 'client', text: 'printed', via: 'client.log' }], next: 't', cursor: { v: 1 }, hasMore: false, skipped: 0, notes: [], channels: { server: false, client: 'file', bridge: true } }),
    },
    bridge: { ping: async () => ({ players: [{ id: 1, name: 'a' }] }), ...bridge },
    devcon: { status: () => ({ state: 'idle', nextSeq: 0 }) },
    devconGate: { status: () => ({ mode: 'off', state: 'disabled', note: 'off' }), check: async () => ({ ok: false, reason: 'F8 socket off' }) },
    clientLog: { latestFile: async () => null },
    ...over,
  } as unknown as AppContext;
}

async function call(ctx: AppContext, name: string, args: Record<string, unknown>) {
  const server = createServer(ctx);
  const tool = (server as unknown as { _registeredTools: Record<string, { handler: (a: unknown, c: unknown) => Promise<{ content: { type: string; text?: string }[]; isError?: boolean }> }> })._registeredTools[name]!;
  return tool.handler(args, {});
}
const text = (r: { content: { text?: string }[] }) => r.content.map((c) => c.text ?? '').join('\n');

describe('client_command through the bridge', () => {
  it('runs byte-escaped Lua on the client', async () => {
    const seen: { side?: string; code?: string; player?: number }[] = [];
    const ctx = ctxFor({}, { exec: async (r: { side: string; code: string }) => (seen.push(r), { ok: true }) });
    const cmd = 'say "a" \\ b é';
    const r = await call(ctx, 'client_command', { command: cmd, captureMs: 0, player: 3 });
    expect(r.isError).toBeFalsy();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.side).toBe('client');
    expect(seen[0]!.player).toBe(3);
    const m = /^ExecuteCommand\((".*")\) return true$/.exec(seen[0]!.code!)!;
    const decoded = Buffer.from([...m[1]!.matchAll(/\\(\d{3})/g)].map((x) => Number(x[1]))).toString('utf8');
    expect(decoded).toBe(cmd);
    expect(m[1]).not.toMatch(/[a-z ]/);
    expect(text(r)).toContain('printed');
  });

  it('refuses a command with a newline before touching the bridge', async () => {
    let called = false;
    const ctx = ctxFor({}, { exec: async () => ((called = true), {}) });
    const r = await call(ctx, 'client_command', { command: 'echo hi\nquit' });
    expect(r.isError).toBe(true);
    expect(called).toBe(false);
  });

  it('still refuses quit', async () => {
    let called = false;
    const ctx = ctxFor({}, { exec: async () => ((called = true), {}) });
    const r = await call(ctx, 'client_command', { command: 'quit' });
    expect(r.isError).toBe(true);
    expect(called).toBe(false);
  });

  it('without a bridge it reports the gate reason instead of opening the socket', async () => {
    const { BridgeError } = await import('../src/errors.js');
    const ctx = ctxFor({}, { exec: async () => { throw new BridgeError('NOT_CONFIGURED', 'no token'); } });
    const r = await call(ctx, 'client_command', { command: 'echo hi' });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/not used.*lazy.*F8 socket off/s);
  });
});

describe('status with devcon off', () => {
  it('shows disabled, no missing F8 entry, and the client log age', async () => {
    const dir = join(root, 'package.json');
    const ctx = ctxFor({ clientLog: { latestFile: async () => dir }, fetchImpl: (async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as typeof fetch, rcon: { send: async () => '' } });
    const s = await getStatus(ctx);
    expect(s.devcon).toMatchObject({ mode: 'off', state: 'disabled' });
    expect(s.missing.join(' ')).not.toMatch(/F8 console/);
    expect(typeof s.clientLog.ageSec).toBe('number');
  });
  it('says so when the bridge answers with no player', async () => {
    const ctx = ctxFor({ fetchImpl: (async () => ({ ok: true, status: 200, json: async () => ({}) })) as unknown as typeof fetch, rcon: { send: async () => '' } }, { ping: async () => ({ ok: true, version: 2, players: [], features: [] }) });
    ctx.config.bridgeToken = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';
    const s = await getStatus(ctx);
    expect(s.missing.join(' ')).toMatch(/No player in game: client scripts are not covered/);
  });
});
