import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import luaparse from 'luaparse';
import { loadConfig, redactConfig } from '../src/config.js';
import { linesToEvents, parseTaggedLine, stitchContinuations } from '../src/logParse.js';
import { decodeCursor, encodeCursor, hashString, isLoopbackAddress, stripColorCodes } from '../src/util.js';

describe('util', () => {
  it('hashString matches Cfx vectors', () => {
    expect(hashString('rcon')).toBe(2313349815);
    expect(hashString('RCON')).toBe(2313349815);
    expect(hashString('getinfo', false)).toBe(2403156743);
  });
  it('cursor roundtrip', () => {
    const c = { v: 1 as const, server: { path: 'x', offset: 10 }, devcon: 5 };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
    expect(decodeCursor(undefined)).toEqual({ v: 1 });
    expect(() => decodeCursor('garbage!!')).toThrow();
  });
  it('loopback', () => {
    for (const a of ['127.0.0.1', '127.0.0.1:5000', '::1', '[::1]:80', '::ffff:127.0.0.1', '::ffff:127.0.0.1:9'])
      expect(isLoopbackAddress(a)).toBe(true);
    for (const a of ['10.0.0.1', '10.0.0.1:1', '::ffff:10.0.0.1']) expect(isLoopbackAddress(a)).toBe(false);
  });
  it('strips colors', () => expect(stripColorCodes('^1err^7 x\r\n')).toBe('err x'));
});

describe('logParse', () => {
  it('takes file and line from a real "Error parsing script" load failure', () => {
    const [e] = linesToEvents(
      [{ seq: 0, ...parseTaggedLine("[rcon/script:mcp_self] Error parsing script @mcp_selftest/server.lua in resource mcp_selftest: @mcp_selftest/server.lua:7: unexpected symbol near '='") }],
      'server',
      1,
    );
    expect(e).toMatchObject({ level: 'error', resource: 'mcp_selftest', file: '@mcp_selftest/server.lua', line: 7 });
  });

  it('stitchContinuations also rejoins traceback lines the bridge saw as warn (yellow color code)', () => {
    const [err] = linesToEvents([{ seq: 0, ...parseTaggedLine('[script:mcp_selftest] SCRIPT ERROR: @mcp_selftest/server.lua:10: boom') }], 'bridge', 1);
    const [tb] = linesToEvents([{ seq: 1, ...parseTaggedLine('[script:mcp_selftest] > fn (@mcp_selftest/server.lua:10)') }], 'bridge', 1);
    const out = stitchContinuations([err!, { ...tb!, level: 'warn' as const }]);
    expect(out).toHaveLength(1);
    expect(out[0]?.trace).toEqual(['> fn (@mcp_selftest/server.lua:10)']);
  });

  it('stitchContinuations rejoins a traceback parsed in a later chunk', () => {
    const first = linesToEvents([{ seq: 0, ...parseTaggedLine('[ script:ox_inventory] SCRIPT ERROR: @ox_inventory/server.lua:339: x') }], 'server', 1);
    const second = linesToEvents(
      [
        { seq: 1, ...parseTaggedLine('[ script:ox_inventory] > fn (@demo_pawn_shop/server/main.lua:22)') },
        { seq: 2, ...parseTaggedLine('[           resources] Started resource y') },
        { seq: 3, ...parseTaggedLine('[ script:ox_inventory] > not a trace now') },
      ],
      'server',
      1,
    );
    const out = stitchContinuations([...first, ...second]);
    expect(out.map((e) => e.seq)).toEqual([0, 2, 3]);
    expect(out[0]!.trace).toEqual(['> fn (@demo_pawn_shop/server/main.lua:22)']);
  });

  it('parses real fxserver.log lines', () => {
    const lines = [
      '[           resources] Started resource demo_dead_track (1 warning)',
      "[script:demo_pawn_sho] SCRIPT ERROR: @demo_pawn_shop/server/main.lua:22: ",
      '[script:demo_pawn_sho]  An error occurred while calling export `registerHook`:',
      '[script:demo_pawn_sho]   nil',
      '[script:demo_pawn_sho]  ---',
      '[ script:ox_inventory] SCRIPT ERROR: @ox_inventory/server.lua:339: No such export',
      '[ script:ox_inventory] > fn (@demo_pawn_shop/server/main.lua:22)',
      "[ citizen-server-impl] Couldn't start resource demo_prison.",
      '[resources:demo_dead_] Warning: could not find server_script `server/modules/*.lua`',
    ].map((t, i) => ({ seq: i, ...parseTaggedLine(t) }));
    const ev = linesToEvents(lines, 'server', 1);
    expect(ev).toHaveLength(5);
    // "(1 warning)" makes the start line a warning, so restart_and_verify reports it.
    expect(ev[0]).toMatchObject({ channel: 'resources', resource: 'demo_dead_track', level: 'warn' });
    expect(ev[1]).toMatchObject({ level: 'error', resource: 'demo_pawn_shop', file: '@demo_pawn_shop/server/main.lua', line: 22 });
    expect(ev[1]!.trace).toHaveLength(3);
    expect(ev[2]).toMatchObject({ channel: 'script:ox_inventory', resource: 'ox_inventory', line: 339 });
    expect(ev[2]!.trace).toEqual(['> fn (@demo_pawn_shop/server/main.lua:22)']);
    expect(ev[3]).toMatchObject({ level: 'error', resource: 'demo_prison' });
    expect(ev[4]).toMatchObject({ level: 'warn', resource: 'demo_dead_' });
  });
});

describe('config', () => {
  it('defaults + env overrides + redaction', () => {
    const c = loadConfig({ env: { LOCALAPPDATA: 'C:/L', FIVEM_RCON_PASSWORD: 'f3a9c1d27b6e4058a1', FIVEM_DEVCON_PORTS: '29300', MCP_BRIDGE_RESOURCE: 'br' }, projectRoot: 'C:/p', configPath: 'C:/nope/missing.json' });
    expect(c.port).toBe(30120);
    expect(c.devconPorts).toEqual([29300]);
    expect(c.protectedResources).toContain('br');
    expect(c.clientLogDir).toBe(join('C:/L', 'FiveM', 'FiveM.app', 'logs'));
    expect(c.nativesCacheDir).toBe(join('C:/p', '.cache', 'natives'));
    expect(redactConfig(c).rconPassword).toBe('set');
  });
  it('rejects password with spaces', () => {
    expect(() => loadConfig({ env: { FIVEM_RCON_PASSWORD: 'a b c d e f g h i j k l' }, configPath: 'C:/nope/missing.json' })).toThrow(/whitespace/);
  });
});

describe('deps', () => {
  it('luaparse default import works', () => {
    expect(() => luaparse.parse('local x = 1', { luaVersion: '5.3' })).not.toThrow();
  });
});
