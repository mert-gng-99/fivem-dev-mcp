import { describe, expect, it } from 'vitest';
import { checkNear, checkPlayer, checkWorld, countLog, describeMatcher, distance, matchDelta } from '../src/scenario/expect.js';
import type { PlayerAssertion } from '../src/scenario/expect.js';
import type { PlayerState } from '../src/playerState.js';
import { ev } from './scenarioKit.js';

function state(over: Partial<PlayerState> = {}): PlayerState {
  return {
    source: 1,
    framework: 'qb-core',
    inventory: 'qb-inventory',
    loaded: true,
    charId: 'A',
    accounts: { cash: 100, bank: 500 },
    job: { name: 'unemployed', grade: 0, onDuty: false },
    gang: null,
    status: { hunger: 100, thirst: 100 },
    items: [{ name: 'water', count: 1, slot: 1 }],
    itemsKnown: true,
    accountsKnown: true,
    ...over,
  };
}
const pa = (a: Partial<PlayerAssertion>): PlayerAssertion => ({ kind: 'player', ...a }) as PlayerAssertion;

describe('matchDelta', () => {
  it('delta is exact, min and max are bounds, all given bounds must hold', () => {
    expect(matchDelta({ delta: 50 }, 50)).toBe(true);
    expect(matchDelta({ delta: 50 }, 49)).toBe(false);
    expect(matchDelta({ min: 1 }, 1)).toBe(true);
    expect(matchDelta({ min: 1 }, 0)).toBe(false);
    expect(matchDelta({ max: -1 }, -5)).toBe(true);
    expect(matchDelta({ min: -5, max: 5 }, 6)).toBe(false);
    expect(matchDelta({ delta: 0 }, 0)).toBe(true);
  });
  it('describes a matcher in words', () => {
    expect(describeMatcher({ delta: 50 })).toBe('delta +50');
    expect(describeMatcher({ min: 1 })).toBe('delta at least +1');
    expect(describeMatcher({ min: -5, max: 5 })).toBe('delta between -5 and +5');
  });
});

describe('checkPlayer', () => {
  const before = state();
  it('money delta per account, exact', () => {
    const after = state({ accounts: { cash: 150, bank: 500 } });
    expect(checkPlayer(pa({ accounts: { cash: { delta: 50 } } }), before, after)[0]).toMatchObject({ ok: true, what: 'accounts.cash' });
    const wrong = checkPlayer(pa({ accounts: { cash: { delta: 60 } } }), before, after)[0]!;
    expect(wrong.ok).toBe(false);
    expect(wrong.got).toMatch(/delta \+50 \(100 to 150\)/);
    expect(checkPlayer(pa({ accounts: { bank: { delta: 0 } } }), before, after)[0]!.ok).toBe(true);
  });
  it('an account that does not exist never passes, even with delta 0 (typo guard)', () => {
    const c = checkPlayer(pa({ accounts: { cahs: { delta: 0 } } }), before, state())[0]!;
    expect(c.ok).toBe(false);
    expect(c.got).toMatch(/no account "cahs" \(known: cash, bank\)/);
  });
  it('item delta sums all slots of the name', () => {
    const after = state({
      items: [
        { name: 'water', count: 2, slot: 1 },
        { name: 'water', count: 3, slot: 4 },
        { name: 'bread', count: 1, slot: 2 },
      ],
    });
    expect(checkPlayer(pa({ items: { water: { delta: 4 } } }), before, after)[0]!.ok).toBe(true);
    expect(checkPlayer(pa({ items: { bread: { delta: 1 }, water: { min: 5 } } }), before, after).map((c) => c.ok)).toEqual([true, false]);
    expect(checkPlayer(pa({ items: { ghost: { delta: 0 } } }), before, after)[0]!.ok).toBe(true);
  });
  it('job and gang compare the state after, with optional grade and duty', () => {
    const after = state({ job: { name: 'police', grade: 2, onDuty: true }, gang: { name: 'ballas', grade: 1 } });
    expect(checkPlayer(pa({ job: { name: 'police' } }), before, after)[0]!.ok).toBe(true);
    expect(checkPlayer(pa({ job: { name: 'police', grade: 3 } }), before, after)[0]!.ok).toBe(false);
    expect(checkPlayer(pa({ job: { name: 'police', grade: 2, onDuty: false } }), before, after)[0]!.ok).toBe(false);
    expect(checkPlayer(pa({ gang: { name: 'ballas', grade: 1 } }), before, after)[0]!.ok).toBe(true);
    expect(checkPlayer(pa({ gang: { name: 'vagos' } }), before, after)[0]!.ok).toBe(false);
    expect(checkPlayer(pa({ gang: { name: 'x' } }), before, before)[0]!.got).toBe('no gang');
  });
  it('unchanged: nothing changed passes, any change fails and is named, drifting status is ignored', () => {
    expect(checkPlayer(pa({ unchanged: true }), before, state({ status: { hunger: 90, thirst: 80 } }))[0]!.ok).toBe(true);
    const c = checkPlayer(pa({ unchanged: true }), before, state({ accounts: { cash: 90, bank: 500 }, items: [] }))[0]!;
    expect(c.ok).toBe(false);
    expect(c.got).toMatch(/accounts\.cash -10/);
    expect(c.got).toMatch(/items\.water -1/);
  });
  it('a part the bridge could not read never passes on an empty difference', () => {
    const blind = state({ itemsKnown: false, items: [] });
    expect(checkPlayer(pa({ unchanged: true }), before, blind)[0]).toMatchObject({ ok: false });
    expect(checkPlayer(pa({ items: { water: { delta: 0 } } }), before, blind)[0]!.got).toMatch(/cannot compare items/);
    const noChar = state({ loaded: false, accountsKnown: false, accounts: {} });
    expect(checkPlayer(pa({ accounts: { cash: { delta: 0 } } }), before, noChar)[0]!.got).toMatch(/cannot compare accounts/);
    expect(checkPlayer(pa({ job: { name: 'unemployed' } }), before, noChar)[0]!.ok).toBe(false);
    expect(checkPlayer(pa({ unchanged: true }), before, { ...before, truncated: true })[0]!.got).toMatch(/cut at the bridge limit/);
  });
});

describe('coordinates and entities', () => {
  it('distance is 3D by default and flat on request', () => {
    expect(distance({ x: 0, y: 0, z: 0 }, { x: 3, y: 4, z: 12 }, false)).toBe(13);
    expect(distance({ x: 0, y: 0, z: 0 }, { x: 3, y: 4, z: 12 }, true)).toBe(5);
  });
  it('checkNear: inside, outside, flat, and an unknown position never passes', () => {
    const goal = { x: 10, y: 10, z: 10 };
    expect(checkNear({ x: 11, y: 10, z: 10 }, goal, 2, false).ok).toBe(true);
    expect(checkNear({ x: 20, y: 10, z: 10 }, goal, 2, false)).toMatchObject({ ok: false, got: '10 m away' });
    expect(checkNear({ x: 10, y: 10, z: 40 }, goal, 2, false).ok).toBe(false);
    expect(checkNear({ x: 10, y: 10, z: 40 }, goal, 2, true).ok).toBe(true);
    expect(checkNear(undefined, goal, 2, false)).toMatchObject({ ok: false });
    expect(checkNear({ x: 12, y: 10, z: 10 }, goal, 2, false).ok).toBe(true);
  });
  it('checkWorld counts rows within the radius and honours min and max', () => {
    const rows = [{ distance: 1 }, { distance: 4 }, { distance: 9 }];
    expect(checkWorld(rows, 3, { model: 'bench', radius: 5, min: 1 })).toMatchObject({ ok: true, got: '2 found' });
    expect(checkWorld(rows, 3, { model: 'bench', radius: 5, min: 3 }).ok).toBe(false);
    expect(checkWorld(rows, 3, { model: 'bench', radius: 5, min: 1, max: 1 }).ok).toBe(false);
    expect(checkWorld([], 0, { model: 'bench', radius: 5, min: 1 })).toMatchObject({ ok: false, got: '0 found' });
    expect(checkWorld([], 0, { model: 'bench', radius: 5, min: 0, max: 0 }).ok).toBe(true);
    // The list was cut at its limit: the bridge's total counts.
    expect(checkWorld(rows.slice(0, 1), 7, { model: 'bench', radius: 5, min: 7 }).ok).toBe(true);
  });
});

describe('countLog', () => {
  const lines = [
    ev('[mcp_selftest] MARK rewarded 1', { via: 'bridge', source: 'bridge', resource: 'mcp_selftest' }),
    ev('[mcp_selftest] MARK rewarded 1', { via: 'fxserver.log', channel: 'script:mcp_selftest', resource: 'mcp_selftest' }),
    ev('other noise', { level: 'warn' }),
  ];
  it('one print that came through two channels counts once', () => {
    expect(countLog(lines, { pattern: 'rewarded' })).toBe(1);
    expect(countLog([...lines, ...lines], { pattern: 'rewarded' })).toBe(2);
  });
  it('filters by source, resource, level and regex', () => {
    expect(countLog(lines, { pattern: 'rewarded', sources: ['client'] })).toBe(0);
    expect(countLog(lines, { pattern: 'rewarded', resource: 'other' })).toBe(0);
    expect(countLog(lines, { pattern: 'rewarded', resource: 'mcp_selftest' })).toBe(1);
    expect(countLog(lines, { pattern: 'noise', minLevel: 'error' })).toBe(0);
    expect(countLog(lines, { pattern: 'noise', minLevel: 'warn' })).toBe(1);
    expect(countLog(lines, { pattern: 'rewarded \\d', regex: true })).toBe(1);
  });
});
