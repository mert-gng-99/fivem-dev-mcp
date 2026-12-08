import { describe, expect, it } from 'vitest';
import type { HubEvent } from '../src/events.js';
import { concerns } from '../src/restart.js';
import { compareParity, EARLY_FAIL_GRACE_MS, FAST_QUIET_MS, gapKey, HUNG_START_MS, RestartWatch } from '../src/restartWatch.js';
import type { WatchConfig } from '../src/restartWatch.js';

let seq = 0;
const ev = (text: string, over: Partial<HubEvent> = {}): HubEvent => ({ source: 'server', seq: ++seq, ts: 1, level: 'info', text, via: 'fxserver.log', ...over });
/** Events as the bridge delivers them. */
const life = (text: string): HubEvent => ev(text, { source: 'bridge', via: 'bridge', channel: 'resources', resource: 'myres' });
const bridgeLine = (text: string, over: Partial<HubEvent> = {}): HubEvent => ev(text, { source: 'bridge', via: 'bridge', channel: 'script:myres', resource: 'myres', ...over });
const bridgeErr = (text = 'SCRIPT ERROR: @myres/server/main.lua:3: boom'): HubEvent =>
  bridgeLine(text, { level: 'error', file: '@myres/server/main.lua', line: 3 });
const fileLife = (text: string): HubEvent => ev(text, { channel: 'resources', resource: 'myres' });
const fileErr = (text = 'SCRIPT ERROR: @myres/server/main.lua:3: boom'): HubEvent =>
  ev(text, { level: 'error', channel: 'script:myres', resource: 'myres', file: '@myres/server/main.lua', line: 3 });

const idle = { hasMore: false, bridgeLive: true, anyServerChannel: true, flooded: false };

function watch(over: Partial<WatchConfig> = {}): RestartWatch {
  return new RestartWatch({ resource: 'myres', t0: 0, timeoutMs: 20000, settleMs: 6000, fast: false, isMine: (e) => concerns(e, 'myres'), ...over });
}

describe('RestartWatch early FAIL', () => {
  it('stops after the grace once an error follows the trusted Starting event', () => {
    const w = watch();
    w.feed([life('Starting resource myres'), bridgeErr()], 300);
    expect(w.check(300, idle)).toEqual({});
    expect(w.check(300 + EARLY_FAIL_GRACE_MS - 1, idle)).toEqual({});
    expect(w.check(300 + EARLY_FAIL_GRACE_MS, idle)).toEqual({ stop: 'early-fail' });
    expect(w.earlyError?.text).toMatch(/boom/);
  });

  it('ignores an error of the old instance that comes before the Starting event (stop phase)', () => {
    const w = watch();
    w.feed([bridgeErr('SCRIPT ERROR: @myres/server/main.lua:9: onResourceStop handler failed')], 100);
    w.feed([life('Starting resource myres'), life('Started resource myres')], 400);
    expect(w.firstErrorAt).toBeUndefined();
    expect(w.check(5000, idle)).toEqual({});
    // The normal quiet rule still applies.
    expect(w.check(400 + 6000, idle)).toEqual({ stop: 'quiet' });
  });

  it('an error read in an earlier poll than the Starting event does not count either', () => {
    const w = watch();
    w.feed([bridgeErr()], 100);
    w.feed([life('Starting resource myres')], 900);
    expect(w.check(2000, idle)).toEqual({});
  });

  it('file errors count only after the file\'s own Starting line, never after a Stopping line', () => {
    const w = watch();
    w.feed([fileLife('Stopping resource myres'), fileErr()], 1000);
    expect(w.firstErrorAt).toBeUndefined();
    w.feed([fileLife('Starting resource myres'), fileErr('SCRIPT ERROR: @myres/server/main.lua:4: second')], 2000);
    expect(w.firstErrorAt).toBe(2000);
    expect(w.check(2000 + EARLY_FAIL_GRACE_MS, idle)).toEqual({ stop: 'early-fail' });
  });

  it('a bridge Starting event does not make file errors of the old instance count', () => {
    const w = watch();
    w.feed([life('Starting resource myres')], 100);
    // Flushed late by txAdmin, printed before the restart: the file has no Starting line before it yet.
    w.feed([fileErr()], 5000);
    expect(w.firstErrorAt).toBeUndefined();
  });

  it('never stops early for warnings or for errors of other resources', () => {
    const w = watch();
    w.feed([life('Starting resource myres'), bridgeLine('some warning', { level: 'warn' }), bridgeLine('SCRIPT ERROR: @other/x.lua:1: nope', { level: 'error', resource: 'other', channel: 'script:other', file: '@other/x.lua', line: 1 })], 100);
    expect(w.firstErrorAt).toBeUndefined();
    expect(w.check(2000, idle)).toEqual({});
  });

  it('"Couldn\'t start resource" from the bridge or RCON is certain too', () => {
    const w = watch();
    w.feed([ev("Couldn't start resource myres.", { via: 'rcon', source: 'server', channel: 'resources' })], 50);
    expect(w.check(50 + EARLY_FAIL_GRACE_MS, idle)).toEqual({ stop: 'early-fail' });
  });

  it('a file "Couldn\'t start" line before the file\'s Starting line is not certain', () => {
    const w = watch();
    w.feed([fileLife("Couldn't start resource myres.")], 50);
    expect(w.failedAt).toBe(50);
    // Counts for the verdict (as before) but a file line alone is not trusted for the early exit unless a Starting line came first.
    expect(w.certainFailAt).toBeUndefined();
  });
});

describe('RestartWatch quiet window', () => {
  const startedAt = (w: RestartWatch, t: number): void => w.feed([life('Starting resource myres'), life('Started resource myres')], t);

  it('full mode: file twins of bridge lines extend the wait', () => {
    const w = watch();
    startedAt(w, 500);
    w.feed([bridgeLine('hello')], 700);
    // The file copy arrives 5 s later and restarts the quiet period.
    w.feed([ev('hello', { channel: 'script:myres', resource: 'myres' })], 5700);
    expect(w.check(6500, idle)).toEqual({});
    expect(w.check(5700 + 6000, idle)).toEqual({ stop: 'quiet' });
  });

  it('fast mode: needs a trusted start, a live bridge and the allowance', () => {
    const w = watch({ fast: true });
    expect(w.fastActive(true)).toBe(false);
    startedAt(w, 500);
    expect(w.fastActive(true)).toBe(true);
    expect(w.fastActive(false)).toBe(false);
    expect(watch({ fast: false }).windowParams(true).mode).toBe('full');
  });

  it('fast mode: stops FAST_QUIET_MS after the start and ignores file twins', () => {
    const w = watch({ fast: true });
    startedAt(w, 500);
    w.feed([bridgeLine('hello')], 700);
    w.feed([ev('hello', { channel: 'script:myres', resource: 'myres' })], 1900);
    expect(w.check(2699, idle)).toEqual({});
    expect(w.check(700 + FAST_QUIET_MS, idle)).toEqual({ stop: 'quiet' });
  });

  it('fast mode: a bridge line keeps the window open', () => {
    const w = watch({ fast: true });
    startedAt(w, 500);
    w.feed([bridgeLine('still going')], 2400);
    expect(w.check(4400, idle)).toEqual({});
    expect(w.check(6400, idle)).toEqual({ stop: 'quiet' });
  });

  it('fast mode: a file warning the bridge did not deliver extends the wait', () => {
    const w = watch({ fast: true });
    startedAt(w, 500);
    w.feed([ev('something odd', { level: 'warn', channel: 'script:myres', resource: 'myres' })], 2300);
    expect(w.check(2600, idle)).toEqual({});
  });

  it('fast mode falls back to the full window when the bridge stops answering', () => {
    const w = watch({ fast: true });
    startedAt(w, 500);
    expect(w.check(3000, { ...idle, bridgeLive: false })).toEqual({});
    expect(w.windowParams(false)).toMatchObject({ mode: 'full', quietMs: 6000 });
  });

  it('fast mode never covers less than settleMs asks for when settleMs is smaller', () => {
    const w = watch({ fast: true, settleMs: 300 });
    startedAt(w, 100);
    expect(w.windowParams(true)).toMatchObject({ mode: 'fast', quietMs: 300 });
  });

  it('caps a chatty server', () => {
    const w = watch({ settleMs: 1000 });
    startedAt(w, 100);
    for (let t = 200; t < 3100; t += 200) w.feed([bridgeLine(`tick ${t}`)], t);
    expect(w.check(3100, idle)).toEqual({ stop: 'cap' });
  });

  it('times out without a start signal', () => {
    const w = watch({ timeoutMs: 3000 });
    expect(w.check(2999, idle)).toEqual({});
    expect(w.check(3000, idle)).toEqual({ stop: 'timeout' });
  });

  it('a start seen only in the file is not a trusted start (no fast mode)', () => {
    const w = watch({ fast: true });
    w.feed([fileLife('Started resource myres')], 100);
    expect(w.startedAt).toBeUndefined();
    expect(w.fileStartedAt).toBe(100);
    expect(w.fastActive(true)).toBe(false);
  });
});

describe('RestartWatch hung start', () => {
  it('asks for the bridge state once the Starting event is older than the threshold', () => {
    const w = watch();
    w.feed([life('Starting resource myres')], 200);
    expect(w.check(200 + HUNG_START_MS - 1, idle)).toEqual({});
    expect(w.check(200 + HUNG_START_MS, idle)).toEqual({ checkHung: true });
  });

  it('confirmed "starting" stops with hung-start', () => {
    const w = watch({ hungStartMs: 1000 });
    w.feed([life('Starting resource myres')], 0);
    expect(w.check(1000, idle)).toEqual({ checkHung: true });
    expect(w.resolveHung('starting', 1000)).toBe('hung-start');
  });

  it('an unanswered question keeps waiting, asks again only every 2 s, and the normal timeout stays the fallback', () => {
    const w = watch({ hungStartMs: 1000, timeoutMs: 6000 });
    w.feed([life('Starting resource myres')], 0);
    expect(w.check(1000, idle)).toEqual({ checkHung: true });
    expect(w.resolveHung(undefined, 1000)).toBeUndefined();
    expect(w.check(2500, idle)).toEqual({});
    expect(w.check(3000, idle)).toEqual({ checkHung: true });
    w.resolveHung(undefined, 3000);
    expect(w.check(6000, idle)).toEqual({ stop: 'timeout' });
  });

  it('bridge state "started" counts as a trusted start signal instead of a hang', () => {
    const w = watch({ hungStartMs: 1000 });
    w.feed([life('Starting resource myres')], 0);
    expect(w.resolveHung('started', 1200)).toBeUndefined();
    expect(w.startedAt).toBe(1200);
    expect(w.startSignal).toMatch(/bridge/);
  });

  it('no Starting event, no hang report', () => {
    const w = watch({ hungStartMs: 1000 });
    expect(w.check(5000, idle)).toEqual({});
  });

  it('an error after Starting ends the wait as FAIL, it is not reported as a hang', () => {
    const w = watch({ hungStartMs: 1000 });
    w.feed([life('Starting resource myres'), bridgeErr()], 100);
    expect(w.check(100 + EARLY_FAIL_GRACE_MS, idle)).toEqual({ stop: 'early-fail' });
  });
});

describe('compareParity', () => {
  const rcon = (text: string): HubEvent => ev(text, { via: 'rcon', channel: 'resources' });

  it('no gap when every file warning and error was delivered by the bridge, level notwithstanding', () => {
    const file = [fileLife('Stopping resource myres'), fileErr(), ev('careful', { level: 'warn', channel: 'script:myres' })];
    const bridge = [bridgeErr(), bridgeLine('careful', { level: 'info' })];
    const r = compareParity([...file, ...bridge], 'myres');
    expect(r.gap).toEqual([]);
    expect(r.fileLifeSeen).toBe(true);
  });

  it('a file error the bridge never delivered is a gap', () => {
    const file = [fileLife('Started resource myres'), fileErr('SCRIPT ERROR: @myres/server/late.lua:7: only in the file')];
    const r = compareParity([...file, bridgeLine('hello')], 'myres');
    expect(r.gap).toHaveLength(1);
    expect(r.gap[0]!.text).toMatch(/only in the file/);
  });

  it('a file warning without file:line the bridge missed is a gap too', () => {
    const file = [fileLife('Started resource myres'), ev('No such export foo in resource bar', { level: 'warn' })];
    expect(compareParity(file, 'myres').gap).toHaveLength(1);
  });

  it('file lines before the resource\'s first lifecycle line belong to the previous run', () => {
    const file = [fileErr('SCRIPT ERROR: @myres/server/main.lua:1: stale'), fileLife('Stopping resource myres')];
    expect(compareParity(file, 'myres').gap).toEqual([]);
  });

  it('without a lifecycle line in the file nothing is comparable', () => {
    const r = compareParity([fileErr()], 'myres');
    expect(r.fileLifeSeen).toBe(false);
    expect(r.gap).toEqual([]);
  });

  it('regression: RCON output does not count as bridge coverage', () => {
    const file = [fileLife('Started resource myres'), ev('hey', { level: 'warn' })];
    expect(compareParity([...file, rcon('hey')], 'myres').gap).toHaveLength(1);
  });

  it('regression: counts are compared as a multiset and matched lines are counted', () => {
    const file = [fileLife('Started resource myres'), ...Array.from({ length: 5 }, () => fileErr())];
    const r = compareParity([...file, bridgeErr()], 'myres');
    expect(r.gap).toHaveLength(4);
    expect(r.matched).toBe(1);
    const clean = compareParity([fileLife('Started resource myres'), fileErr(), fileErr(), bridgeErr(), bridgeErr()], 'myres');
    expect(clean).toMatchObject({ matched: 2, gap: [] });
  });

  it('regression: a clean restart matches nothing', () => {
    expect(compareParity([fileLife('Started resource myres'), life('Started resource myres')], 'myres').matched).toBe(0);
  });

  it('regression: a bridge ring overflow turns fast mode off for the rest of the window', () => {
    const w = watch({ fast: true, settleMs: 6000 });
    w.feed([life('Starting resource myres'), life('Started resource myres')], 100);
    expect(w.windowParams(true).mode).toBe('fast');
    w.noteOverflow();
    expect(w.windowParams(true)).toMatchObject({ mode: 'full', quietMs: 6000 });
  });

  it('gapKey ignores the level but keeps file:line for errors', () => {
    expect(gapKey(ev('Hello  World', { level: 'warn' }))).toBe(gapKey(ev('hello world', { level: 'info' })));
    expect(gapKey(fileErr())).toBe(gapKey(bridgeErr()));
  });
});

describe('RestartWatch tentative fast window (canary proof not confirmed yet)', () => {
  const fastEnd = 1000 + FAST_QUIET_MS;
  const started = (over: Partial<WatchConfig> = {}): RestartWatch => {
    const w = watch({ fast: true, tentative: true, ...over });
    w.feed([life('Starting resource myres'), life('Started resource myres')], 1000);
    return w;
  };

  it('asks for the proof where the fast rule would stop, and a proof exactly then gives the fast stop', () => {
    const w = started();
    expect(w.check(fastEnd - 1, idle)).toEqual({});
    expect(w.check(fastEnd, idle)).toEqual({ checkProof: true });
    w.confirmFast();
    expect(w.check(fastEnd, idle)).toEqual({ stop: 'quiet' });
    expect(w.windowParams(true).mode).toBe('fast');
    expect(w.downgraded).toBe(false);
  });

  it('no proof at the fast end downgrades to the full window, counted from the start signal, nothing cut short', () => {
    const w = started();
    expect(w.check(fastEnd, idle)).toEqual({ checkProof: true });
    w.downgrade();
    expect(w.downgraded).toBe(true);
    expect(w.windowParams(true).mode).toBe('full');
    expect(w.check(fastEnd, idle)).toEqual({});
    expect(w.check(1000 + 6000 - 1, idle)).toEqual({});
    expect(w.check(1000 + 6000, idle)).toEqual({ stop: 'quiet' });
  });

  it('after the downgrade a line that came earlier in the window moves the full deadline (lastExtendAt is tracked in fast mode)', () => {
    const w = started();
    w.feed([bridgeLine('loaded config')], 1000 + 3500);
    expect(w.check(fastEnd, idle)).toEqual({});
    expect(w.check(1000 + 3500 + FAST_QUIET_MS, idle)).toEqual({ checkProof: true });
    w.downgrade();
    expect(w.check(1000 + 6000, idle)).toEqual({});
    expect(w.check(1000 + 3500 + 6000, idle)).toEqual({ stop: 'quiet' });
  });

  it('a tentative window that has no live bridge is a full window and never asks for the proof', () => {
    const w = started();
    expect(w.check(fastEnd, { ...idle, bridgeLive: false })).toEqual({});
  });

  it('the cap of the fast window asks for the proof too', () => {
    const w = started();
    w.feed([bridgeLine('chatter')], 1000 + 3900);
    w.feed([bridgeLine('chatter')], 1000 + 5900);
    expect(w.check(1000 + 6000, idle)).toEqual({ checkProof: true });
  });

  it('nextDeadline gives the nearest moment a stop could turn true', () => {
    const w = started();
    expect(w.nextDeadline(1000, true)).toBe(fastEnd);
    w.feed([bridgeLine('x')], 3000);
    expect(w.nextDeadline(3000, true)).toBe(3000 + FAST_QUIET_MS);
    expect(w.nextDeadline(5000, true)).toBe(1000 + 6000);
    // A line fed in the last interval before the old deadline extends the window.
    const w2 = started();
    w2.feed([bridgeLine('late line')], fastEnd - 10);
    w2.confirmFast();
    expect(w2.check(fastEnd, idle)).toEqual({});
    expect(w2.check(fastEnd - 10 + FAST_QUIET_MS, idle)).toEqual({ stop: 'quiet' });
  });
});
