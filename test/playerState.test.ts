import { afterEach, describe, expect, it } from 'vitest';
import { clearSnapshots, diffPlayerState, getSnapshot, parsePlayerState, saveSnapshot } from '../src/playerState.js';
import type { PlayerState } from '../src/playerState.js';

const state = (over: Partial<PlayerState> = {}): PlayerState => ({
  source: 1,
  framework: 'qb',
  inventory: 'qb-inventory',
  loaded: true,
  charId: 'ABC12345',
  accounts: { cash: 500, bank: 2000 },
  job: { name: 'unemployed', grade: 0, onDuty: false },
  gang: { name: 'none', grade: 0 },
  status: { hunger: 80, thirst: 70, stress: 0, armor: 0, isDead: false, inLastStand: false },
  items: [
    { name: 'water', count: 2, slot: 1 },
    { name: 'sandwich', count: 1, slot: 2 },
  ],
  ...over,
});

afterEach(() => clearSnapshots());

describe('diffPlayerState', () => {
  it('reports accounts per type with before, after and delta', () => {
    const d = diffPlayerState(state(), state({ accounts: { cash: 350, bank: 2000, crypto: 3 } }));
    expect(d.accounts).toEqual([
      { type: 'cash', before: 500, after: 350, delta: -150 },
      { type: 'crypto', before: 0, after: 3, delta: 3 },
    ]);
    expect(d.empty).toBe(false);
  });

  it('sums items by name across slots and reports added, removed and changed', () => {
    const before = state({ items: [{ name: 'water', count: 2, slot: 1 }, { name: 'water', count: 3, slot: 4 }, { name: 'sandwich', count: 1, slot: 2 }] });
    const after = state({ items: [{ name: 'water', count: 5, slot: 1 }, { name: 'bandage', count: 2, slot: 3 }, { name: 'bread', count: 1, slot: null }] });
    const d = diffPlayerState(before, after);
    expect(d.items.added).toEqual([{ name: 'bandage', count: 2 }, { name: 'bread', count: 1 }]);
    expect(d.items.removed).toEqual([{ name: 'sandwich', count: 1 }]);
    expect(d.items.changed).toEqual([]);
  });

  it('shows a changed count with its delta', () => {
    const d = diffPlayerState(state(), state({ items: [{ name: 'water', count: 1, slot: 7 }, { name: 'sandwich', count: 1, slot: 2 }] }));
    expect(d.items.changed).toEqual([{ name: 'water', before: 2, after: 1, delta: -1 }]);
  });

  it('reports job, gang and status changes, including onDuty', () => {
    const d = diffPlayerState(state(), state({ job: { name: 'police', grade: 2, onDuty: true }, gang: { name: 'ballas', grade: 1 }, status: { hunger: 60, thirst: 70, stress: 0, armor: 0, isDead: true, inLastStand: false } }));
    expect(d.job?.after?.name).toBe('police');
    expect(d.gang?.after?.name).toBe('ballas');
    expect(d.status).toEqual([
      { key: 'hunger', before: 80, after: 60 },
      { key: 'isDead', before: false, after: true },
    ]);
    const duty = diffPlayerState(state(), state({ job: { name: 'unemployed', grade: 0, onDuty: true } }));
    expect(duty.job).toBeDefined();
  });

  it('handles a null gang and a null job on either side', () => {
    expect(diffPlayerState(state({ gang: null }), state({ gang: null })).empty).toBe(true);
    const d = diffPlayerState(state({ gang: null }), state({ gang: { name: 'ballas', grade: 1 } }));
    expect(d.gang).toEqual({ before: null, after: { name: 'ballas', grade: 1 } });
    const j = diffPlayerState(state({ job: null }), state());
    expect(j.job?.before).toBeNull();
  });

  it('flags a framework change', () => {
    const d = diffPlayerState(state(), state({ framework: 'esx' }));
    expect(d.frameworkChanged).toBe(true);
    expect(d.empty).toBe(false);
    expect(diffPlayerState(state(), state()).frameworkChanged).toBe(false);
  });

  // Review regression: a failed inventory read on one side reported every item as removed or added, and an unloaded
  // character looked like every account dropped to 0.
  it('does not compare items when one side has no item list', () => {
    const d = diffPlayerState(state(), state({ items: [], itemsKnown: false }));
    expect(d.items).toEqual({ added: [], removed: [], changed: [] });
    expect(d.incomparable).toEqual(['items']);
    expect(d.empty).toBe(true);
    const back = diffPlayerState(state({ items: [], itemsKnown: false }), state());
    expect(back.items.added).toEqual([]);
  });

  it('does not compare accounts, job, gang or status when one side has no loaded character', () => {
    const unloaded = state({ loaded: false, accounts: {}, accountsKnown: false, items: [], itemsKnown: false, job: null, gang: null, status: {} });
    const d = diffPlayerState(state(), unloaded);
    expect(d.accounts).toEqual([]);
    expect(d.items.removed).toEqual([]);
    expect(d.job).toBeUndefined();
    expect(d.gang).toBeUndefined();
    expect(d.status).toEqual([]);
    expect(d.incomparable).toEqual(['accounts', 'items', 'job', 'gang', 'status']);
    expect(d.loadedChanged).toBe(true);
    expect(d.empty).toBe(false);
    expect(diffPlayerState(state(), state()).incomparable).toEqual([]);
  });

  it('is empty when nothing changed and flags truncated item lists', () => {
    expect(diffPlayerState(state(), state()).empty).toBe(true);
    expect(diffPlayerState(state(), state({ truncated: true })).truncated).toBe(true);
  });
});

describe('parsePlayerState', () => {
  it('keeps numbers, booleans and short strings only', () => {
    const s = parsePlayerState({
      source: 3,
      framework: 'qbx',
      inventory: 'ox_inventory',
      loaded: true,
      ids: { charId: 'X'.repeat(100) },
      accounts: { cash: 10, bank: 'lots', evil: { a: 1 } },
      job: { name: 'police', grade: 3, onDuty: true },
      gang: { name: 'none', grade: 0 },
      status: { hunger: 50, isDead: false, secret: 'x', stress: 'high' },
      items: [{ name: 'water', count: 2, slot: 5, metadata: { a: 1 } }, { name: 5, count: 1 }, { name: 'ok', count: 'x' }],
    });
    expect(s.charId).toHaveLength(80);
    expect(s.accounts).toEqual({ cash: 10 });
    expect(s.job).toEqual({ name: 'police', grade: 3, onDuty: true });
    expect(s.status).toEqual({ hunger: 50, isDead: false });
    expect(s.items).toEqual([{ name: 'water', count: 2, slot: 5 }]);
    expect(s.inventory).toBe('ox_inventory');
    expect(s.framework).toBe('qbx');
  });

  it('turns missing job and gang into null and null items into an empty list with inventory null', () => {
    const s = parsePlayerState({ source: 2, framework: 'none', loaded: true, job: null, gang: null, items: null, accounts: null, status: null });
    expect(s.job).toBeNull();
    expect(s.gang).toBeNull();
    expect(s.items).toEqual([]);
    expect(s.inventory).toBeNull();
    expect(s.accounts).toEqual({});
  });

  it('marks items unknown when the bridge sent none, and an empty {} or [] as known', () => {
    expect(parsePlayerState({ source: 1, loaded: true, accounts: {}, warnings: ['inventory unavailable'] }).itemsKnown).toBe(false);
    expect(parsePlayerState({ source: 1, loaded: true, items: {} }).itemsKnown).toBe(true);
    expect(parsePlayerState({ source: 1, loaded: true, items: [] }).itemsKnown).toBe(true);
    expect(parsePlayerState({ source: 1, loaded: true, items: { a: 1 } }).itemsKnown).toBe(false);
    expect(parsePlayerState({ source: 1, loaded: true, accounts: { cash: 1 } }).accountsKnown).toBe(true);
    expect(parsePlayerState({ source: 1, loaded: true }).accountsKnown).toBe(false);
    expect(parsePlayerState({ source: 1, loaded: false, accounts: {} }).accountsKnown).toBe(false);
  });

  it('reads loaded false and itemsTruncated', () => {
    expect(parsePlayerState({ source: 1, loaded: false }).loaded).toBe(false);
    expect(parsePlayerState({ source: 1, items: [], itemsTruncated: true }).truncated).toBe(true);
  });

  it('caps items at 300 and marks the list truncated', () => {
    const items = Array.from({ length: 450 }, (_, i) => ({ name: `i${i}`, count: 1, slot: i }));
    const s = parsePlayerState({ source: 1, items });
    expect(s.items).toHaveLength(300);
    expect(s.truncated).toBe(true);
  });

  it('refuses data without a source', () => {
    expect(() => parsePlayerState({})).toThrow(/no player state/);
    expect(() => parsePlayerState(null)).toThrow();
  });
});

describe('snapshots', () => {
  it('stores and returns a snapshot by random id', () => {
    const id = saveSnapshot(state());
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    expect(getSnapshot(id).state.charId).toBe('ABC12345');
    expect(getSnapshot(id).player).toBe(1);
    expect(() => getSnapshot('nope')).toThrow(/no snapshot/);
  });

  it('keeps at most 20 and forgets them after an hour', () => {
    const t0 = 1_000_000;
    const ids = Array.from({ length: 25 }, (_, i) => saveSnapshot(state({ source: i + 1 }), t0 + i));
    expect(() => getSnapshot(ids[0]!, t0 + 100)).toThrow();
    expect(getSnapshot(ids[24]!, t0 + 100).player).toBe(25);
    expect(() => getSnapshot(ids[24]!, t0 + 61 * 60 * 1000)).toThrow(/expired/);
  });
});
