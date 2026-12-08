// R2: small answers. A fast window PASS at most 1.6k chars, a FAIL that leads with file:line and stays near 2.5k, the status block at most 1.2k.
import { describe, expect, it } from 'vitest';
import type { RestartResult } from '../src/restart.js';
import { renderRestart } from '../src/tools/restartRender.js';
import { renderStatus, type StatusReport } from '../src/status.js';
import { decodeCursor, encodeCursor } from '../src/util.js';

const LOG = 'C:\\srv\\txData\\default\\logs\\fxserver.log';
const CLIENT = 'C:\\Users\\dev\\AppData\\Local\\FiveM\\FiveM.app\\logs\\CitizenFX_log_2026-01-01T000000.log';
const cursor = (): string => encodeCursor({ v: 1, server: { path: LOG, offset: 4936139, id: '3704210693512703346' }, client: { path: CLIENT, offset: 306917, id: '4785074605690596' }, devcon: 0, bridge: 6393 });

const reason = 'the bridge channel was proven in this session (canary lines on both channels), so the short window applies';
const longCoverage =
  'Server and client (client log file, player in game) were watched. Log window: SHORT, 4.0 s quiet after the bridge start signal and file copies of bridge lines ignored, watched 4.6 s after the start. ' +
  `Errors that come later (Wait threads, database or framework init) were not watched by this verdict, pass thorough true for the full window. Mode reason: ${reason}. ` +
  'Errors that arrive after this result are listed at the top of the next verifying tool result. Quiet timer extended by lines of the resource, warnings or errors of no resource and errors of related resources: 13 of the resource, the last one 3.2 s after the start signal. 13 line(s) that only concern other resources did not extend it (fast window). Window ended quiet: 4.0 s without an extending line (last extending line 3.2 s after the start signal).';

const base = (over: Record<string, unknown> = {}): RestartResult =>
  ({
    status: 'PASS',
    resource: 'demo',
    resourceDir: 'C:/x/resources/demo',
    started: true,
    startSignal: 'bridge',
    restartVia: 'rcon',
    precheck: { files: 12, errors: [], warnings: 0 },
    errors: [],
    warnings: [],
    unrelated: [],
    channels: { server: true, client: true, clientVia: 'file', bridge: true, playerInGame: true },
    clientStart: 'bridge (client event)',
    coverage: longCoverage,
    phaseMs: { precheck: 50, refresh: 100, ensure: 100, startSignal: 800, quiet: 4600, analyse: 3 },
    window: { mode: 'fast', quietMs: 4000, capMs: 6000, watchedAfterStartMs: 4600, endedBy: 'quiet', reason, quiet: { extendedBy: { own: 13, unattributed: 0, related: 0, otherFirst: 0 }, ignoredLines: 13, relatedKnown: true, ended: 'quiet for 4 s' } },
    notes: [],
    cursor: cursor(),
    elapsedMs: 5600,
    serverOnly: false,
    ...over,
  }) as unknown as RestartResult;

describe('R2 fast window PASS', () => {
  it('is at most 1.6k chars and keeps the short window token, sentence, counts, times and cursor', () => {
    const t = renderRestart(base(), false);
    expect(t.length).toBeLessThanOrEqual(1600);
    expect(t).toMatch(/^PASS \(short window: errors later than 4\.6 s/);
    expect(t).toContain('0 error(s), 0 warning(s), 0 unrelated');
    expect(t).toContain('Log window: SHORT');
    expect(t).toContain('Pass thorough true for the full window');
    expect(t.split('Log window: SHORT').length - 1).toBe(1);
    expect(t).toContain('"phaseMs"');
    expect(t).toContain('"elapsedMs":5600');
    expect(t).toContain('"cursor"');
    expect(t).toContain('"clientStart":"bridge (client event)"');
    // The reason of the short window stays in the body, once.
    expect(t.split(reason).length - 1).toBe(1);
  });

  it('every weak marker still prints the long form', () => {
    for (const over of [
      { serverOnly: true },
      { status: 'INCOMPLETE' },
      { bridgeGap: 'GAP' },
      { bridgeRingOverflow: 2 },
      { hungStart: true },
      { warnings: [{ source: 'bridge', level: 'warn', text: 'w' }] },
      { unrelated: [{ source: 'bridge', level: 'error', text: 'SCRIPT ERROR: @o/x.lua:1: b', resource: 'o' }] },
      { channels: { server: true, client: false, clientVia: 'none', bridge: false } },
      { window: { mode: 'fast', quietMs: 4000, capMs: 6000, watchedAfterStartMs: 8000, endedBy: 'cap', reason } },
    ]) {
      const t = renderRestart(base(over), false);
      expect(t).toContain('"channels"');
    }
  });

  it('the cursor token is short and still decodes to the same paths', () => {
    const c = cursor();
    expect(c.length).toBeLessThan(330);
    const d = decodeCursor(c);
    expect(d.server?.path).toBe(LOG);
    expect(d.client?.path).toBe(CLIENT);
    expect(d.bridge).toBe(6393);
    // A token that points to a path this process never issued is refused.
    const payload = Buffer.from(JSON.stringify({ v: 1, server: { path: '#999', offset: 0 } })).toString('base64url');
    expect(() => decodeCursor(`${payload}.AAAA`)).toThrow();
  });
});

describe('R2 FAIL answer', () => {
  const failing = (n = 1): RestartResult =>
    base({
      status: 'FAIL',
      started: true,
      window: { mode: 'full', quietMs: 6000, capMs: 18000, watchedAfterStartMs: 1400, endedBy: 'early-fail', reason: 'x' },
      errors: Array.from({ length: n }, (_, i) => ({
        source: 'bridge',
        level: 'error',
        text: `SCRIPT ERROR: @demo/server/main.lua:${12 + i}: attempt to index a nil value (local 'player') ${'x'.repeat(200)}`,
        resource: 'demo',
        file: '@demo/server/main.lua',
        line: 12 + i,
        trace: Array.from({ length: 10 }, (_, k) => `@demo/server/main.lua:${12 + i + k} in function 'f${k}'  ${'y'.repeat(150)}`),
        location: { absPath: 'C:/x/resources/demo/server/main.lua', line: 12 + i, context: Array.from({ length: 9 }, (_, k) => `${10 + k}: local line ${k} ${'z'.repeat(150)}`) },
      })),
    });

  it('leads with file and line, stays under about 2.5k and says how many more there are', () => {
    const t = renderRestart(failing(6), false);
    expect(t.length).toBeLessThanOrEqual(2600);
    expect(t).toMatch(/^FAIL: demo started \(signal via bridge\), first error @demo\/server\/main\.lua:12 /);
    expect(t).toContain('"moreErrors"');
    expect(t).toContain('"line":12');
    expect(t).toContain('"code"');
    expect(t).toContain('"cursor"');
  });

  it('a Lua syntax FAIL from the precheck leads with the place and does not print its errors twice', () => {
    const issue = { source: 'lua_check', level: 'error', text: "<expression> expected near '='", resource: 'demo', file: '@demo/main.lua', line: 1, location: { absPath: 'C:/x/demo/main.lua', line: 1, context: ['>    1| local x = = 1'] } };
    const r = failing(0);
    r.errors = [issue as never];
    (r as unknown as { precheck: unknown }).precheck = { files: 2, errors: [issue], warnings: 0 };
    r.started = false;
    r.coverage = 'Not restarted: Lua syntax errors found by lua_check. Fix them and call restart_and_verify again.';
    r.window = { mode: 'full', quietMs: 0, capMs: 0, watchedAfterStartMs: 0, endedBy: 'precheck', reason: 'nothing was restarted' };
    const t = renderRestart(r, false);
    expect(t).toMatch(/^FAIL: demo not started, first error @demo\/main\.lua:1 /);
    expect(t).toContain('Not restarted: Lua syntax errors');
    expect(t.split("expected near").length - 1).toBe(2);
    expect(t.length).toBeLessThan(1500);
  });

  it('verbose keeps the long form', () => {
    const t = renderRestart(failing(3), true);
    expect(t.length).toBeGreaterThan(renderRestart(failing(3), false).length);
    expect(t).toContain('"resourceDir"');
  });

  it('a FAIL with an error of another resource names it', () => {
    const r = failing(1);
    r.unrelated = [{ source: 'bridge', level: 'error', text: 'SCRIPT ERROR: @o/x.lua:1: b', resource: 'o' }];
    const t = renderRestart(r, false);
    expect(t).toContain('ERROR(S) OF OTHER RESOURCES');
    expect(t).toContain('@o/x.lua:1');
  });
});

describe('R2 status answer', () => {
  const st = (over: Record<string, unknown> = {}): StatusReport =>
    ({
      server: { up: true, url: 'http://127.0.0.1:30120/info.json', version: 'FXServer-master SERVER v1.0.0.17000 win32' },
      players: { count: 1, list: [{ id: 1, name: 'SoggyAnt0211', trusted: true }] },
      rcon: { configured: true, ok: true },
      bridge: { configured: true, ok: true, version: 2, framework: { name: 'qb', version: '1.3.0', inventory: 'qb-inventory', ready: true, forced: false } },
      devcon: { mode: 'off', state: 'disabled', note: 'F8 socket off by default because attaching to devcon.dll can crash the game, client lines come from the client log file' },
      serverLog: { path: LOG, exists: true, ageSec: 30 },
      clientLog: { latest: CLIENT, ageSec: 234 },
      serverCfg: { path: 'c:\\x\\server.cfg', found: true, rconPassword: true, bridgeToken: true, ensuresBridge: true, tokenReplicated: false, bridgeDev: true, listensOnAllInterfaces: true, maxClients: 10, publicListing: false },
      input: { mode: 'background only', bridgeInput: true, nuiDevtools: { port: 13172, ok: true, browser: 'Chrome/144.0.7559.264' }, osInput: { enabled: false, note: 'off (default): the input tools never touch window focus.' }, notes: ['background input works with the game behind other windows (tested live). more'] },
      security: {
        execLimits: true, osAccess: false, localAddrsKnown: true, devMode: true, allowRemotePlayers: false, trustLinkLocal: false, maxPlayers: 2, players: 1, untrustedPlayers: 0, devLock: false,
        inputLimits: { maxHoldMs: 2000, maxControls: 4, perSecond: 5, commandMaxLen: 64, maxControlId: 360 },
        worldLimits: { maxTargetHoldMs: 10000, maxRadius: 100, perSecond: 5, zMax: 3000, maxSpawnsPerStart: 50, maxModels: 10, zMin: -500, maxList: 50, maxAlive: 10, coordAbs: 16000, maxWaitMs: 3000, maxSpawnDistance: 200 },
      },
      warnings: [
        'mcp_bridge_dev is "true": the bridge runs Lua for anyone holding the token. Keep that for a private dev server only.',
        'server.cfg listens on 0.0.0.0 and sets rcon_password: firewall UDP 30120 RCON from the internet, or bind the endpoint to a private address.',
        'sv_maxclients is 10: this looks like a public server. Do not install the bridge there.',
      ],
      missing: [],
      ...over,
    }) as unknown as StatusReport;

  it('is at most 1.2k chars when everything is fine and names the standing dev setup notes', () => {
    const t = renderStatus(st(), false);
    expect(t.length).toBeLessThanOrEqual(1200);
    expect(t).toMatch(/^All channels ready\./);
    expect(t).toContain('Standing dev setup notes');
    expect(t).not.toContain('Security warnings:');
    expect(t).toContain('Framework: qb 1.3.0');
    expect(t).toContain('"nuiDevtools"');
    expect(t).not.toContain('maxHoldMs');
  });

  it('verbose keeps the long form with every warning verbatim', () => {
    const t = renderStatus(st(), true);
    expect(t).toContain('Security warnings:');
    expect(t).toContain('firewall UDP 30120 RCON from the internet');
    expect(t).toContain('maxHoldMs');
    expect(t.length).toBeGreaterThan(3000);
  });

  it('a warning that is not the standing setup prints verbatim, and missing items lead', () => {
    const crit = 'CRITICAL: server.cfg defines mcp_bridge_token with setr/sets, which sends it to every connecting client. Use plain `set`, then rotate the token.';
    const t = renderStatus(st({ warnings: [crit], missing: ['No player in game'] }), false);
    expect(t).toMatch(/^Missing prerequisites:\n- No player in game/);
    expect(t).toContain('Security warnings:');
    expect(t).toContain(crit);
    expect(t).not.toContain('Standing dev setup notes');
  });
});
