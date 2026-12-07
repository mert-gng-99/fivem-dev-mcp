// Regression tests for what the live run against a real FXServer and game found (see README "Making it faster").
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AppContext } from '../src/context.js';
import type { HubEvent } from '../src/events.js';
import { concerns } from '../src/concerns.js';
import { lateCandidates, recordVerdict, sessionOf } from '../src/lateErrors.js';
import { classifyLine, frameOf, stitchContinuations } from '../src/logParse.js';
import { hasServerJs, splitOldInstance } from '../src/restart.js';
import { compareParity, FAST_QUIET_MS, RestartWatch } from '../src/restartWatch.js';
import { countLog, ofResource } from '../src/scenario/expect.js';
import { parseServerChunk } from '../src/serverLog.js';
import type { ManifestSummary } from '../src/types.js';

let seq = 0;
const ev = (text: string, over: Partial<HubEvent> = {}): HubEvent => ({ source: 'server', seq: ++seq, ts: 1, level: 'info', text, via: 'fxserver.log', ...over });
const S = '║              STDERR║ ';

describe('node STDERR lines in fxserver.log', () => {
  it('an unhandled promise rejection is an error of the resource named in its stack', () => {
    const evs = parseServerChunk(
      [
        `${S}(node:27756) UnhandledPromiseRejectionWarning: Error: TRAP js unhandled rejection after 3 s`,
        `${S}    at @mcp_trapbox/trap.js:14:37`,
        `${S}    at Object.callback (citizen:/scripting/v8/timer.js:145:21)`,
        `${S}(Use \`FXServer --trace-warnings ...\` to show where the warning was created)`,
        `${S}(node:27756) UnhandledPromiseRejectionWarning: Unhandled promise rejection. This error originated either by throwing inside of an async function. (rejection id: 1)`,
        '',
      ].join('\n'),
      0,
      1,
    );
    expect(evs.map((e) => e.level)).toEqual(['error', 'info', 'info']);
    expect(evs[0]!.channel).toBe('STDERR');
    expect(evs[0]!.trace).toHaveLength(2);
    expect(concerns(evs[0]!, 'mcp_trapbox')).toBe(true);
    expect(concerns(evs[0]!, 'other')).toBe(false);
    expect(frameOf(evs[0]!.trace)).toEqual({ file: '@mcp_trapbox/trap.js', line: 14 });
  });

  it('a node deprecation warning is a warning, not an error', () => {
    const evs = parseServerChunk(`${S}(node:1) [DEP0005] DeprecationWarning: Buffer() is deprecated due to security and usability issues.\n${S}(Use \`FXServer --trace-deprecation ...\` to show where the warning was created)\n`, 0, 1);
    expect(evs.map((e) => e.level)).toEqual(['warn', 'info']);
  });

  it('a frame that arrives in a later read is stitched to its STDERR error', () => {
    const a = parseServerChunk(`${S}(node:1) UnhandledPromiseRejectionWarning: TypeError: x is not a function\n`, 0, 1);
    const b = parseServerChunk(`${S}    at @res_a/main.js:7:3\n`, 100, 1);
    const out = stitchContinuations([...a, ...b]);
    expect(out).toHaveLength(1);
    expect(concerns(out[0]!, 'res_a')).toBe(true);
  });

  it('STDERR lines are no bridge gap (the bridge can never see them), and resources with server JS never get the short window', () => {
    const events: HubEvent[] = [
      ev('Started resource myres', { channel: 'resources', resource: 'myres' }),
      { ...parseServerChunk(`${S}(node:1) [DEP0005] DeprecationWarning: Buffer() is deprecated\n`, 0, 1)[0]!, via: 'fxserver.log' },
    ];
    expect(compareParity(events, 'myres').gap).toEqual([]);
    const m = (s: Partial<ManifestSummary>): ManifestSummary => ({ kind: 'fxmanifest', games: [], lua54: false, clientScripts: [], serverScripts: [], sharedScripts: [], files: [], dependencies: [], ...s });
    expect(hasServerJs(m({ serverScripts: ['server.lua', 'trap.js'] }))).toBe(true);
    expect(hasServerJs(m({ serverScripts: ['server/*'] }))).toBe(true);
    expect(hasServerJs(m({ serverScripts: ['server.lua'], clientScripts: ['c.js'] }))).toBe(false);
  });
});

describe('the bridge proof counts distinct lines', () => {
  it('the same error over and over is one line of proof', () => {
    const line = (via: 'fxserver.log' | 'bridge'): HubEvent =>
      ev('SCRIPT ERROR: @myres/a.lua:3: TRAP thread error after 3 s', { via, source: via === 'bridge' ? 'bridge' : 'server', level: 'error', channel: 'script:myres', resource: 'myres', file: '@myres/a.lua', line: 3 });
    const events = [ev('Started resource myres', { channel: 'resources', resource: 'myres' }), line('fxserver.log'), line('fxserver.log'), line('fxserver.log'), line('bridge'), line('bridge'), line('bridge')];
    const p = compareParity(events, 'myres');
    expect(p.matched).toBe(3);
    expect(p.matchedKeys).toHaveLength(1);
  });
});

describe('fast window length', () => {
  it('covers an error 3 s after the start (Wait(3000) threads, the most common late error)', () => {
    expect(FAST_QUIET_MS).toBeGreaterThan(3000);
  });
});

describe('the client start of the new instance', () => {
  const base = { resource: 'myres', t0: 0, timeoutMs: 20000, settleMs: 6000, fast: true, isMine: (e: HubEvent) => concerns(e, 'myres') };
  const started = (w: RestartWatch, at: number): void =>
    w.feed([ev('Starting resource myres', { source: 'bridge', via: 'bridge', channel: 'resources' }), ev('Started resource myres', { source: 'bridge', via: 'bridge', channel: 'resources' })], at);
  const idle = { hasMore: false, bridgeLive: true, anyServerChannel: true, flooded: false };

  it('the quiet stop waits for the client to report its start', () => {
    const w = new RestartWatch({ ...base, expectClient: true });
    started(w, 100);
    expect(w.check(100 + FAST_QUIET_MS + 10, idle)).toEqual({});
    w.feed([ev('client Started resource myres', { source: 'bridge', via: 'bridge', channel: 'client:1', resource: 'myres' })], 4500);
    expect(w.clientStartSignal).toBe('bridge (client event)');
    expect(w.check(4500 + FAST_QUIET_MS, idle)).toEqual({ stop: 'quiet' });
  });

  it('server JS: the quiet stop waits for the STDERR copy to reach fxserver.log', () => {
    const w = new RestartWatch({ ...base, fast: false, minWatchMs: 11000 });
    started(w, 100);
    expect(w.check(100 + 6000, idle)).toEqual({});
    expect(w.check(100 + 11000, idle)).toEqual({ stop: 'quiet' });
  });

  it('a forged client line in fxserver.log is not a client start, the client log line is', () => {
    const w = new RestartWatch({ ...base, expectClient: true });
    started(w, 100);
    w.feed([ev('client Started resource myres', { channel: 'script:evil' })], 200);
    expect(w.clientStartedAt).toBeUndefined();
    w.feed([ev('Creating script environments for myres', { source: 'client', via: 'client.log', channel: 'b3258_GTAProce' })], 300);
    expect(w.clientStartSignal).toBe('client log');
  });
});

describe('the old instance', () => {
  it('splits errors per channel at the stop line, and keeps everything when a channel has none', () => {
    const rcon = (text: string, level: HubEvent['level'] = 'info'): HubEvent => ev(text, { via: 'rcon', level, ...(level === 'error' ? { file: '@myres/a.lua', line: 9 } : {}) });
    const cl = (text: string, level: HubEvent['level'] = 'info'): HubEvent => ev(text, { via: 'client.log', source: 'client', level });
    const events = [
      rcon('SCRIPT ERROR: @myres/a.lua:9: stop handler', 'error'),
      rcon('Stopping resource myres'),
      rcon('Creating script environments for myres'),
      rcon('SCRIPT ERROR: @myres/a.lua:2: new', 'error'),
      cl('SCRIPT ERROR: @myres/client.lua:5: old client thread', 'error'),
      cl('Creating script environments for myres'),
      cl('SCRIPT ERROR: @myres/client.lua:1: new client', 'error'),
      ev('SCRIPT ERROR: @myres/a.lua:9: file copy', { level: 'error' }),
    ];
    const s = splitOldInstance(events, 'myres');
    expect(s.old.map((e) => e.text)).toEqual(['SCRIPT ERROR: @myres/a.lua:9: stop handler', 'SCRIPT ERROR: @myres/client.lua:5: old client thread']);
    expect(s.current.map((e) => e.text)).toContain('SCRIPT ERROR: @myres/a.lua:2: new');
    expect(s.current.map((e) => e.text)).toContain('SCRIPT ERROR: @myres/client.lua:1: new client');
    expect(s.current.map((e) => e.text)).toContain('SCRIPT ERROR: @myres/a.lua:9: file copy');
    // No stop line: nothing is hidden.
    expect(splitOldInstance([rcon('SCRIPT ERROR: @myres/a.lua:9: x', 'error'), rcon('Started resource myres')], 'myres').old).toEqual([]);
  });
});

describe('lines a resource printed while the ensure ran', () => {
  it('belong to the resource, also with the channel tag cut to 20 characters', () => {
    expect(classifyLine('rcon/script:myres', '^1 boom').resource).toBe('myres');
    const cut = ev('^1 boom', { channel: 'rcon/script:mcp_trap', level: 'error' });
    expect(concerns(cut, 'mcp_trapbox')).toBe(true);
    expect(concerns(cut, 'other')).toBe(false);
  });
});

describe('log assertions with a resource filter', () => {
  it('match client prints by their [resource] prefix (the client log names no resource)', () => {
    const line = ev('[mcp_trapbox] MARK reward received: water_bottle x1 +$50', { source: 'client', via: 'client.log', channel: 'b3258_GTAProce' });
    expect(ofResource(line, 'mcp_trapbox')).toBe(true);
    expect(ofResource(line, 'other')).toBe(false);
    expect(countLog([line], { pattern: 'MARK client got reply|MARK reward received', regex: true, resource: 'mcp_trapbox' })).toBe(1);
    // A server line with the same prefix but another resource's channel does not count.
    expect(ofResource(ev('[mcp_trapbox] x', { channel: 'script:other', resource: 'other' }), 'mcp_trapbox')).toBe(false);
    expect(ofResource(ev('x', { channel: 'rcon/script:mcp_trap' }), 'mcp_trapbox')).toBe(true);
  });
});

describe('bridge Lua (static)', () => {
  const lua = (p: string): string => readFileSync(fileURLToPath(new URL(`../resource/mcp_bridge/${p}`, import.meta.url)), 'utf8');
  it('the event ring holds at least 5000 events (live: a 2600-line flood lost 629 of 2000)', () => {
    const m = /local RING_SIZE = (\d+)/.exec(lua('server/main.lua'));
    expect(Number(m?.[1])).toBeGreaterThanOrEqual(5000);
  });
  it('a teleport that falls through the map is not "arrived" and puts the player back', () => {
    const w = lua('client/world.lua');
    expect(w).toMatch(/arrived = not falling and/);
    expect(w).toMatch(/if falling then[\s\S]{0,200}SetEntityCoords\(ent2, from\.x, from\.y, from\.z/);
    // The server keeps only known fields of a client reply: falling must be one of them (live, it was dropped).
    expect(lua('shared/util.lua')).toMatch(/TELEPORT_SPEC = \{[^}]*falling = 'bool'/);
  });
});

describe('LATE ERRORS never repeat what a later result already showed', () => {
  it('an older watch does not report an error that a later verdict listed', () => {
    const ctx = {} as AppContext;
    recordVerdict(ctx, { resource: '*', label: 'nui_click', verdict: 'OK', cursor: { v: 1 }, events: [], fileLifeSeen: true, shownAll: true, now: 0 });
    const clientErr = (): HubEvent => ev('SCRIPT ERROR: @mcp_selftest/client_trap.lua:18: TRAP client top-level script error', { source: 'client', via: 'client.log', level: 'error', file: '@mcp_selftest/client_trap.lua', line: 18 });
    const bridgeErr = (): HubEvent => ev('SCRIPT ERROR: @mcp_selftest/trap.lua:3: x', { source: 'bridge', via: 'bridge', level: 'error', channel: 'script:mcp_selftest', file: '@mcp_selftest/trap.lua', line: 3 });
    const fileErr = (): HubEvent => ev('SCRIPT ERROR: @mcp_selftest/trap.lua:3: x', { level: 'error', channel: 'script:mcp_selftest', file: '@mcp_selftest/trap.lua', line: 3 });
    // The restart showed both errors (the file copy of the server one is still to come).
    recordVerdict(ctx, { resource: 'mcp_selftest', label: 'restart_and_verify', verdict: 'FAIL', cursor: { v: 1 }, events: [clientErr(), bridgeErr()], fileLifeSeen: true, now: 10 });
    const old = sessionOf(ctx).watches.get('*')!;
    // The older watch reads the same window: live copies first, the file copy later.
    expect(lateCandidates(old, [clientErr(), bridgeErr()], 20)).toEqual([]);
    expect(lateCandidates(old, [fileErr()], 30)).toEqual([]);
    // A new error the restart never showed is still reported.
    const fresh = ev('SCRIPT ERROR: @other/x.lua:1: new', { source: 'bridge', via: 'bridge', level: 'error', file: '@other/x.lua', line: 1 });
    expect(lateCandidates(old, [fresh], 40)).toHaveLength(1);
  });
});
