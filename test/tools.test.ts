import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { guardCommand } from '../src/console.js';
import { createContext } from '../src/context.js';
import { BridgeError, DevconError, RconError } from '../src/errors.js';
import { explainError } from '../src/explain.js';
import { createServer } from '../src/server.js';
import { inspectServerCfg } from '../src/status.js';
import { clipOutput, formatEvent } from '../src/tools/common.js';
import { guardClientCommand, metadataApplied } from '../src/tools/gameTools.js';
import { summarizeUnrelated } from '../src/tools/serverTools.js';

const config = loadConfig({ env: {}, projectRoot: 'C:/p', configPath: 'C:/nope/missing.json' });

describe('guardCommand', () => {
  it('blocks protected lifecycle commands unless forced, never the bridge', () => {
    expect(() => guardCommand(config, 'stop qb-core')).toThrow(/protected/);
    expect(() => guardCommand(config, 'stop qb-core', true)).not.toThrow();
    expect(() => guardCommand(config, 'say hi; restart mcp_bridge', true)).toThrow(/bridge itself/);
    expect(() => guardCommand(config, 'quit')).toThrow(/quit/);
    expect(() => guardCommand(config, 'ensure my-res')).not.toThrow();
    expect(() => guardCommand(config, 'start qb-core')).not.toThrow();
  });
});

describe('inspectServerCfg', () => {
  it('reports presence only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fdm-cfg-'));
    const p = join(dir, 'server.cfg');
    writeFileSync(p, '# rcon_password "x"\nsv_licenseKey "secret"\nset mcp_bridge_token "abcdefgh"\nensure mcp_bridge\n');
    const r = await inspectServerCfg(p, 'mcp_bridge');
    expect(r).toMatchObject({ path: p, found: true, rconPassword: false, bridgeToken: true, ensuresBridge: true, tokenReplicated: false, bridgeDev: false });
    expect(JSON.stringify(r)).not.toMatch(/secret|abcdefgh/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('explainError', () => {
  it('gives actionable text', () => {
    expect(explainError(new RconError('SERVER_RCON_DISABLED', 'x'), config)).toMatch(/server\.cfg.*restart/);
    expect(explainError(new RconError('NO_PASSWORD', 'x'), config)).toMatch(/FIVEM_RCON_PASSWORD/);
    expect(explainError(new BridgeError('NOT_STARTED', 'x'), config)).toMatch(/ensure mcp_bridge/);
    expect(explainError(new BridgeError('REMOTE', 'x', { remoteCode: 'player_required' }), config)).toMatch(/player/);
    expect(explainError(new BridgeError('REMOTE', 'pass "player" (server id); online players: 0', { remoteCode: 'player_required' }), config)).toMatch(/No player is online/);
    expect(explainError(new BridgeError('REMOTE', 'pass "player" (server id); online players: 3', { remoteCode: 'player_required' }), config)).toMatch(/More than one/);
    expect(explainError(new DevconError('NOT_CONNECTED', 'x'), config)).toMatch(/not used.*bridge.*lazy/s);
    expect(explainError(new DevconError('NOT_CONNECTED', 'no player in game'), config)).toMatch(/Reason: no player in game/);
  });
});

describe('createServer', () => {
  it('registers the 28 tools', () => {
    const server = createServer(createContext(config));
    const names = Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools).sort();
    expect(names).toEqual(
      [
        'status',
        'restart_and_verify',
        'resource_control',
        'server_command',
        'read_server_log',
        'read_client_console',
        'wait_for_log',
        'client_command',
        'exec_lua',
        'run_test',
        'player',
        'screenshot',
        'find_resource',
        'lua_check',
        'search_native',
        'launch_client',
        'press_key',
        'nui_state',
        'nui_click',
        'nui_type',
        'teleport',
        'set_waypoint',
        'look_at',
        'world',
        'target',
        'run_scenario',
        'save_scenario',
        'list_scenarios',
      ].sort(),
    );
  });
});

describe('client_command guard', () => {
  const g = (c: string) => () => guardClientCommand({}, c);
  it('refuses dangerous F8 commands in every ; or newline separated segment', () => {
    for (const c of ['quit', 'echo x; quit', 'echo x\ndisconnect', 'connect 203.0.113.9:30120', 'bind keyboard f1 quit', '"quit"', 'exec http://x/y.cfg', 'say hi; disconnect', 'net_foo 1', 'cl_bar 1', 'cfx_x', 'setr a b', 'nui_devtools mpMenu', 'loadlevel x', 'unbindall']) {
      expect(g(c), c).toThrow(/Refusing/);
    }
  });
  it('lets ordinary commands through', () => {
    for (const c of ['echo quitting soon', 'mycmd disconnect', 'mycommand arg', 'say hi']) expect(g(c), c).not.toThrow();
  });
  it('nui_devtools says when it is needed and who runs it', () => {
    expect(g('nui_devtools')).toThrow(/only needed when status shows nuiDevtools not ok.*Ask the user to type it once/);
  });
  it('opens with allowDangerousConsole', () => {
    expect(() => guardClientCommand({ allowDangerousConsole: true }, 'quit')).not.toThrow();
  });
});

describe('output caps', () => {
  it('clips long tool output and keeps the tail (cursor, notes)', () => {
    const text = `${'x'.repeat(200_000)}\nnext_cursor: abc`;
    const out = clipOutput(text);
    expect(out.length).toBeLessThan(62_000);
    expect(out).toMatch(/characters omitted/);
    expect(out.endsWith('next_cursor: abc')).toBe(true);
    expect(clipOutput('short')).toBe('short');
  });

  it('caps traceback lines per event', () => {
    const trace = Array.from({ length: 40 }, (_, i) => `> fn${i} ${'y'.repeat(1000)}`);
    const s = formatEvent({ source: 'server', seq: 0, ts: 0, level: 'error', text: 'SCRIPT ERROR: x', trace });
    const lines = s.split('\n');
    expect(lines).toHaveLength(1 + 15 + 1);
    expect(lines.at(-1)).toMatch(/25 more trace line/);
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThan(320);
  });
});

describe('restart_and_verify unrelated summary', () => {
  it('is a count and the first 3 lines, errors first (live: 13 warnings on every call)', () => {
    const w = (i: number) => ({ source: 'server', level: 'warn', text: `Found a duplicate resource folder ${i}`, resource: `r${i}` });
    const list = [...Array.from({ length: 12 }, (_, i) => w(i)), { source: 'server', level: 'error', text: 'Server list query returned an error' }];
    const s = summarizeUnrelated(list);
    expect(s).toMatchObject({ total: 13, errors: 1, warnings: 12 });
    const first = (s as { first: string[] }).first;
    expect(first).toHaveLength(3);
    expect(first[0]).toMatch(/^error: Server list query/);
    expect(JSON.stringify(s).length).toBeLessThan(800);
    expect(summarizeUnrelated([])).toEqual([]);
  });
});

describe('metadataApplied', () => {
  it('compares the given keys in any key order and reports unknown when the metadata was dropped', () => {
    const want = { info: { b: 2, a: 1 }, note: 'x' };
    expect(metadataApplied([{ name: 'id_card', metadata: { note: 'x', info: { a: 1, b: 2 }, extra: true } }], 'ID_CARD', want)).toBe(true);
    expect(metadataApplied([{ name: 'id_card', metadata: { note: 'y' } }], 'id_card', want)).toBe(false);
    expect(metadataApplied([], 'id_card', want)).toBe(false);
    expect(metadataApplied([{ name: 'id_card', metadataDropped: true }], 'id_card', want)).toBeUndefined();
    expect(metadataApplied(null, 'id_card', want)).toBeUndefined();
  });
});
