import { describe, expect, it } from 'vitest';
import type { HubEvent } from '../src/events.js';
import { QuietRule } from '../src/quietRule.js';
import { concerns } from '../src/restart.js';
import { RestartWatch } from '../src/restartWatch.js';
import type { WatchConfig } from '../src/restartWatch.js';

let seq = 0;
const ev = (text: string, over: Partial<HubEvent> = {}): HubEvent => ({ source: 'bridge', via: 'bridge', seq: ++seq, ts: 1, level: 'info', text, ...over });
const other = (text: string, resource = 'otherres', level: HubEvent['level'] = 'info'): HubEvent => ev(text, { channel: `script:${resource}`, resource, level });
const mine = (text: string, level: HubEvent['level'] = 'info'): HubEvent => ev(text, { channel: 'script:myres', resource: 'myres', level });
const life = (text: string): HubEvent => ev(text, { channel: 'resources', resource: 'myres' });
const isMine = (e: HubEvent): boolean => concerns(e, 'myres');
const idle = { hasMore: false, bridgeLive: true, anyServerChannel: true, flooded: false };

describe('QuietRule', () => {
  it('plain lines of other resources never extend, lines of the resource do', () => {
    const r = new QuietRule(isMine, new Set());
    expect(r.judge(other('tick'))).toBeUndefined();
    expect(r.judge(other('Warning: x', 'otherres', 'warn'))).toBeUndefined();
    expect(r.judge(mine('hello'))).toBe('own');
    expect(r.counts).toMatchObject({ own: 1, ignored: 2 });
  });

  it('warnings and errors that no resource owns extend, plain unowned lines do not', () => {
    const r = new QuietRule(isMine, new Set());
    expect(r.judge(ev('server tick'))).toBeUndefined();
    expect(r.judge(ev('Warning: core', { level: 'warn' }))).toBe('unattributed');
    expect(r.judge(ev('Error: core', { level: 'error' }))).toBe('unattributed');
  });

  it('errors of resources it depends on or that depend on it extend, errors of strangers do not', () => {
    const r = new QuietRule(isMine, new Set(['qb-core']));
    expect(r.judge(other('SCRIPT ERROR: x', 'qb-core', 'error'))).toBe('related');
    expect(r.judge(other('SCRIPT ERROR: x', 'stranger', 'error'))).toBeUndefined();
  });

  it('without a dependency list the first error of each other resource extends once', () => {
    const r = new QuietRule(isMine, undefined);
    expect(r.judge(other('SCRIPT ERROR: a', 'a', 'error'))).toBe('other-first');
    expect(r.judge(other('SCRIPT ERROR: a again', 'a', 'error'))).toBeUndefined();
    expect(r.judge(other('SCRIPT ERROR: b', 'b', 'error'))).toBe('other-first');
  });

  it('traceback lines of an error of the resource extend too, a traceback of a stranger does not', () => {
    const r = new QuietRule(isMine, new Set());
    r.judge(mine('SCRIPT ERROR: @myres/a.lua:1: boom', 'error'));
    expect(r.judge(ev('stack traceback:', { channel: 'script:myres' }))).toBe('own');
    const s = new QuietRule(isMine, new Set());
    s.judge(other('SCRIPT ERROR: @otherres/a.lua:1: boom', 'otherres', 'error'));
    expect(s.judge(ev('stack traceback:', { channel: 'script:otherres', resource: 'otherres' }))).toBeUndefined();
  });
});

function watch(over: Partial<WatchConfig> = {}): RestartWatch {
  return new RestartWatch({ resource: 'myres', t0: 0, timeoutMs: 20000, settleMs: 6000, fast: false, isMine, related: new Set(), ...over });
}

describe('RestartWatch quiet timer', () => {
  it('chatter of another resource every second does not stretch the full window', () => {
    const w = watch();
    w.feed([life('Starting resource myres'), life('Started resource myres')], 500);
    for (let t = 1500; t <= 12000; t += 1000) w.feed([other('tick')], t);
    expect(w.check(6499, idle)).toEqual({});
    expect(w.check(6500, idle)).toEqual({ stop: 'quiet' });
    expect(w.quietSummary().counts.ignored).toBe(11);
    expect(w.quietSentence('full')).toMatch(/11 line\(s\) that only concern other resources did not extend it/);
  });

  it('a line of the resource restarts the timer, as before', () => {
    const w = watch();
    w.feed([life('Started resource myres')], 500);
    w.feed([mine('late print')], 3000);
    expect(w.check(8999, idle)).toEqual({});
    expect(w.check(9000, idle)).toEqual({ stop: 'quiet' });
    expect(w.quietSummary().lastExtendAfterStartMs).toBe(2500);
  });

  it('the same holds in the fast window, and a file-only warning of any resource still extends it', () => {
    const w = watch({ fast: true });
    w.feed([life('Started resource myres')], 500);
    w.feed([other('tick')], 2000);
    expect(w.check(4500, idle)).toEqual({ stop: 'quiet' });
    const g = watch({ fast: true });
    g.feed([life('Started resource myres')], 500);
    g.feed([ev('Warning: only in the file', { via: 'fxserver.log', source: 'server', channel: 'script:otherres', resource: 'otherres', level: 'warn' })], 3000);
    expect(g.check(4500, idle)).toEqual({});
    expect(g.check(7000, idle)).toEqual({ stop: 'quiet' });
  });

  it('an unrelated error is collected by the caller but does not extend the timer', () => {
    const w = watch();
    w.feed([life('Started resource myres')], 500);
    w.feed([other('SCRIPT ERROR: @otherres/x.lua:1: boom', 'otherres', 'error')], 3000);
    expect(w.check(6500, idle)).toEqual({ stop: 'quiet' });
  });
});
