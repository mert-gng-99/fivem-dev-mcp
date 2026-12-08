// S4 and S6: the rendered PASS_SERVER_ONLY word, compact PASS answers that keep every weak marker, the compact status block.
import { describe, expect, it } from 'vitest';
import type { RestartResult } from '../src/restart.js';
import { renderRestart, statusWord } from '../src/tools/restartRender.js';
import { compactStatus, type StatusReport } from '../src/status.js';
import { renderReport } from '../src/scenario/report.js';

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
    coverage: 'Log window: full, 6000 ms quiet, after the start.',
    phaseMs: { precheck: 50, refresh: 100, ensure: 100, startSignal: 800, quiet: 6000, analyse: 3 },
    window: { mode: 'full', quietMs: 6000, capMs: 18000, watchedAfterStartMs: 6100, endedBy: 'quiet', reason: 'a long reason sentence that only matters for a non plain pass', quiet: { extendedBy: { own: 1, unattributed: 0, related: 0, otherFirst: 0 }, ignoredLines: 0, relatedKnown: true, ended: 'quiet for 6 s' } },
    notes: [],
    cursor: 'CURSOR-TOKEN',
    elapsedMs: 7100,
    serverOnly: false,
    ...over,
  }) as unknown as RestartResult;

describe('PASS_SERVER_ONLY', () => {
  it('is the rendered word only: the status value stays PASS', () => {
    const r = base({ serverOnly: true, channels: { server: true, client: false, clientVia: 'none', bridge: true, playerInGame: false } });
    expect(r.status).toBe('PASS');
    expect(statusWord(r)).toBe('PASS_SERVER_ONLY');
    const t = renderRestart(r, false);
    expect(t).toMatch(/^PASS_SERVER_ONLY: demo started/);
    expect(t).toContain('only the server side ran');
    // The body is not compacted for it.
    expect(t).toContain('"channels"');
    expect(t).toContain('"serverOnly":true');
  });

  it('a server only manifest or a seen client start renders PASS', () => {
    expect(renderRestart(base({ serverOnly: false }), false)).toMatch(/^PASS: demo/);
    expect(renderRestart(base({ serverOnly: undefined }), false)).toMatch(/^PASS: demo/);
  });

  it('other statuses are unchanged', () => {
    expect(renderRestart(base({ status: 'FAIL', serverOnly: true }), false)).toMatch(/^FAIL: demo/);
  });
});

describe('compact PASS answer', () => {
  it('a plain PASS is short and keeps the identifying fields', () => {
    const t = renderRestart(base(), false);
    expect(t.length).toBeLessThan(1600);
    expect(t).toMatch(/^PASS: demo started \(signal via bridge\), 0 error\(s\), 0 warning\(s\), 0 unrelated\. Log window: full/);
    for (const k of ['"status":"PASS"', '"resource":"demo"', '"window":{"mode":"full"', '"phaseMs"', '"cursor":"CURSOR-TOKEN"']) expect(t).toContain(k);
    expect(t).not.toContain('a long reason sentence');
    expect(t).not.toContain('"resourceDir"');
    expect(t).not.toContain('"errors":[]');
  });

  it('verbose prints everything', () => {
    const t = renderRestart(base(), true);
    expect(t).toContain('a long reason sentence');
    expect(t).toContain('"resourceDir"');
  });

  const full = (t: string): void => {
    expect(t).toContain('"channels"');
    // The coverage text is in the head line once, the body does not repeat it.
    expect(t.split('\n')[0]).toContain('Log window: full, 6000 ms quiet');
    expect(t).not.toContain('"coverage"');
    // A reason that the coverage text does not hold stays in the body.
    expect(t).toContain('a long reason sentence');
  };

  it('every weak marker keeps the full body and its own words', () => {
    const fast = renderRestart(base({ window: { mode: 'fast', quietMs: 4000, capMs: 8000, watchedAfterStartMs: 4600, endedBy: 'quiet', reason: 'a long reason sentence' } }), false);
    expect(fast).toMatch(/^PASS \(short window: errors later than 4\.6 s/);
    expect(fast).toContain('a long reason sentence');
    full(renderRestart(base({ status: 'INCOMPLETE', clientStart: 'not seen' }), false));
    expect(renderRestart(base({ status: 'INCOMPLETE' }), false)).toMatch(/^INCOMPLETE: demo/);
    full(renderRestart(base({ hungStart: true }), false));
    full(renderRestart(base({ bridgeGap: 'GAP' }), false));
    full(renderRestart(base({ bridgeRingOverflow: 3 }), false));
    full(renderRestart(base({ window: { mode: 'full', quietMs: 6000, capMs: 18000, watchedAfterStartMs: 18000, endedBy: 'cap', reason: 'a long reason sentence' } }), false));
    full(renderRestart(base({ window: { mode: 'full', quietMs: 6000, capMs: 18000, watchedAfterStartMs: 9000, endedBy: 'flood', reason: 'a long reason sentence' }, notes: ['log flooded (20000 events read): stopped reading early'] }), false));
    full(renderRestart(base({ omitted: { errors: 2, warnings: 0 } }), false));
    full(renderRestart(base({ channels: { server: true, client: false, clientVia: 'none', bridge: false } }), false));
    full(renderRestart(base({ oldInstanceErrors: [{ source: 'rcon', level: 'error', text: 'x' }] }), false));
    full(renderRestart(base({ tests: { status: 'FAIL', passed: 0, failed: 1 } }), false));
  });

  it('notes always print, also in a plain PASS', () => {
    const t = renderRestart(base({ notes: ['start seen in fxserver.log only and the bridge could not confirm it'] }), false);
    expect(t).toContain('start seen in fxserver.log only');
  });

  it('an error of another resource is named in the head and its line is printed', () => {
    const t = renderRestart(base({ unrelated: [{ source: 'bridge', level: 'error', text: 'SCRIPT ERROR: @other/x.lua:1: boom', resource: 'other' }] }), false);
    expect(t).toMatch(/1 of them ERROR\(S\) OF OTHER RESOURCES/);
    expect(t).toContain('SCRIPT ERROR: @other/x.lua:1: boom');
    full(t);
  });

  it('errors of the resource always print', () => {
    const t = renderRestart(base({ status: 'FAIL', errors: [{ source: 'bridge', level: 'error', text: 'SCRIPT ERROR: @demo/a.lua:3: x', file: '@demo/a.lua', line: 3 }] }), false);
    expect(t).toContain('SCRIPT ERROR: @demo/a.lua:3: x');
  });
});

describe('compact scenario report', () => {
  const rep = (over: Record<string, unknown> = {}) =>
    renderReport({
      status: 'PASS',
      name: 'n',
      resource: 'demo',
      source: 'inline',
      sha256: 'a'.repeat(64),
      totalMs: 5000,
      steps: [{ index: 1, status: 'PASS', kind: 'press_key', ms: 100, brief: 'ok' }],
      failedSteps: 0,
      proof: ['player'],
      gameTouched: true,
      drain: { watchedMs: 2000, errors: 0, warnings: 0 },
      notes: [],
      ...over,
    } as never).text;

  it('a PASS drops the covered line and the drain boilerplate', () => {
    const t = rep();
    expect(t).not.toContain('Covered:');
    expect(t).not.toContain('fxserver.log lags');
    expect(t).toContain('Proof: positive checks of game data (player)');
    expect(t).toContain('Final drain: watched the logs 2000 ms');
  });

  it('PASS_WEAK, a drain error and a game free run keep their text', () => {
    expect(rep({ status: 'PASS_WEAK', proof: [] })).toContain('Weak pass');
    expect(rep({ status: 'PASS_WEAK', proof: [] })).toContain('Covered: game side');
    expect(rep({ drain: { watchedMs: 2000, errors: 1, warnings: 0 } })).toContain('fxserver.log lags');
    expect(rep({ status: 'SERVER_ONLY', gameTouched: false })).toContain('Covered: server side and the logs only');
  });
});

describe('compact status block', () => {
  const st = (): StatusReport =>
    ({
      server: { up: true, url: 'http://127.0.0.1:30120/info.json', version: 'v1' },
      players: { count: 1, list: [{ id: 1, name: 'a', trusted: true }] },
      rcon: { configured: true, ok: true },
      bridge: { configured: true, ok: true, version: 2 },
      devcon: { mode: 'off', state: 'off' },
      serverLog: { path: 'C:/x/fxserver.log', exists: true, ageSec: 1 },
      clientLog: { latest: 'C:/x/logs/CitizenFX_log.log', ageSec: 2 },
      serverCfg: { path: 'C:/x/server.cfg', found: true, rconPassword: true, bridgeToken: true, ensuresBridge: true },
      input: { mode: 'background only', bridgeInput: true, nuiDevtools: { port: 13172, ok: true }, osInput: { enabled: false, note: 'off (default): long note' }, notes: ['background input works with the game behind other windows (tested live). more'] },
      warnings: ['a warning'],
      missing: [],
    }) as unknown as StatusReport;

  it('keeps field names, drops paths and fixed notes, is far shorter', () => {
    const c = compactStatus(st());
    const t = JSON.stringify(c);
    expect(Object.keys(c)).toEqual(['server', 'players', 'rcon', 'bridge', 'devcon', 'serverLog', 'clientLog', 'serverCfg', 'input']);
    expect(t).not.toContain('server.cfg');
    expect(t).not.toContain('background input works');
    expect(t).not.toContain('long note');
    expect(t).toContain('"ageSec":1');
    expect(t).toContain('"nuiDevtools":{"port":13172,"ok":true}');
    expect(t.length).toBeLessThan(900);
  });

  it('a server that is down keeps its url and error', () => {
    const s = st();
    s.server = { up: false, url: 'http://127.0.0.1:30120/info.json', error: 'refused' };
    expect(JSON.stringify(compactStatus(s))).toContain('refused');
  });
});

describe('round 3 review: a non plain PASS does not print its coverage and reason twice', () => {
  it('the reason held by the coverage text is printed once, in the head line', () => {
    const reason = 'first restart in this session: the canary proof was confirmed before the fast window ended';
    const r = base({ coverage: `Log window: SHORT, 4.0 s quiet. Mode reason: ${reason}.`, window: { mode: 'fast', quietMs: 4000, capMs: 6000, watchedAfterStartMs: 4600, endedBy: 'quiet', reason } as never });
    const t = renderRestart(r, false);
    expect(t.split('\n')[0]).toMatch(/^PASS \(short window/);
    expect(t.split(reason).length - 1).toBe(1);
    expect(renderRestart(r, true).split(reason).length - 1).toBeGreaterThanOrEqual(2);
  });
});

describe('review round 4: a compact PASS keeps lua_check warnings, the flush barrier state and an unwatched client', () => {
  it('lua_check warnings are counted in the head line and kept in the body', () => {
    const t = renderRestart(base({ precheck: { files: 3, errors: [], warnings: 2 } }), false);
    expect(t.split('\n')[0]).toMatch(/0 unrelated, 2 lua_check warning\(s\) \(see precheck\)\./);
    expect(t).toContain('"precheck":{"files":3,"warnings":2}');
    expect(renderRestart(base(), false)).not.toContain('lua_check');
  });

  it('the flush barrier state of a server JS window stays in the compact body', () => {
    const t = renderRestart(base({ window: { mode: 'full', quietMs: 6000, capMs: 18000, watchedAfterStartMs: 11000, endedBy: 'quiet', reason: 'r', flushBarrier: { state: 'off', detail: 'validation failed: fixed 11 s rule' } } }), false);
    expect(t).toContain('"flushBarrier":{"state":"off","detail":"validation failed: fixed 11 s rule"}');
  });

  it('a client channel that was not watched keeps the channels field', () => {
    const t = renderRestart(base({ channels: { server: true, client: false, clientVia: 'none', bridge: true, playerInGame: null } }), false);
    expect(t).toContain('"channels":{"server":true,"client":false');
  });
});
