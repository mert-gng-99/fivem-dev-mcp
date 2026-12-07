// Player state snapshots (accounts, items, job, status) and the difference between two of them.
import { randomBytes } from 'node:crypto';
import { FivemMcpError } from './errors.js';

export interface PlayerItem {
  name: string;
  count: number;
  slot: number | null;
}

export interface PlayerJob {
  name: string;
  grade: number;
  onDuty: boolean | null;
}

export interface PlayerState {
  source: number;
  framework: string;
  /** Inventory adapter name, or null when the bridge has none. */
  inventory: string | null;
  loaded: boolean;
  charId: string;
  accounts: Record<string, number>;
  job: PlayerJob | null;
  gang: { name: string; grade: number } | null;
  status: Record<string, number | boolean>;
  items: PlayerItem[];
  truncated?: boolean;
  /** False when the bridge sent no item list (no inventory, or the inventory read failed). Undefined counts as true. */
  itemsKnown?: boolean;
  /** False when the bridge sent no accounts (no character, or the account read failed). Undefined counts as true. */
  accountsKnown?: boolean;
}

const MAX_ITEMS = 300;
const STATUS_KEYS = ['hunger', 'thirst', 'stress', 'armor', 'isDead', 'inLastStand'] as const;

function rec(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function gradeOf(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Reads the bridge's PlayerView (action get) defensively: only numbers, booleans and short strings survive. */
export function parsePlayerState(data: unknown): PlayerState {
  const d = rec(data);
  if (typeof d.source !== 'number') throw new FivemMcpError('BAD_ARGS', 'the bridge returned no player state (is a player in game?)');
  const accounts: Record<string, number> = {};
  for (const [k, v] of Object.entries(rec(d.accounts)).slice(0, 20)) if (typeof v === 'number' && Number.isFinite(v)) accounts[k.slice(0, 32)] = v;
  const status: Record<string, number | boolean> = {};
  const st = rec(d.status);
  for (const k of STATUS_KEYS) {
    const v = st[k];
    if (typeof v === 'number' || typeof v === 'boolean') status[k] = v;
  }
  const jobRaw = rec(d.job);
  const gangRaw = rec(d.gang);
  const job: PlayerState['job'] =
    typeof jobRaw.name === 'string'
      ? { name: str(jobRaw.name, 64), grade: gradeOf(jobRaw.grade), onDuty: typeof jobRaw.onDuty === 'boolean' ? jobRaw.onDuty : null }
      : null;
  const gang: PlayerState['gang'] = typeof gangRaw.name === 'string' ? { name: str(gangRaw.name, 64), grade: gradeOf(gangRaw.grade) } : null;
  const items: PlayerItem[] = [];
  // An empty Lua table can arrive as [] or {}. Both mean "read, and empty". A missing key means the read failed.
  const itemsKnown = Array.isArray(d.items) || (typeof d.items === 'object' && d.items !== null && Object.keys(d.items).length === 0);
  const loaded = d.loaded !== false;
  const accountsKnown = loaded && typeof d.accounts === 'object' && d.accounts !== null && !Array.isArray(d.accounts);
  if (Array.isArray(d.items)) {
    for (const raw of d.items.slice(0, MAX_ITEMS)) {
      const it = rec(raw);
      if (typeof it.name !== 'string' || typeof it.count !== 'number') continue;
      items.push({ name: it.name.slice(0, 64), count: it.count, slot: typeof it.slot === 'number' ? it.slot : null });
    }
  }
  const state: PlayerState = {
    source: d.source,
    framework: str(d.framework, 16) || 'unknown',
    inventory: itemsKnown ? str(d.inventory, 32) || null : null,
    loaded,
    charId: str(rec(d.ids).charId, 80),
    accounts,
    job,
    gang,
    status,
    items,
    itemsKnown,
    accountsKnown,
  };
  if (d.itemsTruncated === true || (Array.isArray(d.items) && d.items.length > MAX_ITEMS)) state.truncated = true;
  return state;
}

export interface PlayerDiff {
  accounts: { type: string; before: number; after: number; delta: number }[];
  items: {
    added: { name: string; count: number }[];
    removed: { name: string; count: number }[];
    changed: { name: string; before: number; after: number; delta: number }[];
  };
  job?: { before: PlayerState['job']; after: PlayerState['job'] };
  gang?: { before: PlayerState['gang']; after: PlayerState['gang'] };
  status: { key: string; before: number | boolean | undefined; after: number | boolean | undefined }[];
  /** True when either side had more items than the bridge sends: item changes may be incomplete. */
  truncated: boolean;
  /** True when nothing changed. */
  empty: boolean;
  /** True when the two snapshots come from different frameworks. */
  frameworkChanged: boolean;
  /** True when a character was loaded on one side only. */
  loadedChanged: boolean;
  /**
   * Parts that were not compared because one side could not be read: items (no inventory or a failed read),
   * accounts (no accounts), and job, gang and status too when one side had no loaded character.
   */
  incomparable: ('accounts' | 'items' | 'job' | 'gang' | 'status')[];
}

function totals(items: PlayerItem[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const i of items) m.set(i.name, (m.get(i.name) ?? 0) + i.count);
  return m;
}

/** Status values that change on their own over time (hunger and thirst drop, stress decays). */
export const DRIFTING_STATUS = new Set<string>(['hunger', 'thirst', 'stress']);

/** after minus before. Items are summed by name over all slots. ignoreStatus leaves out hunger, thirst and stress. */
export function diffPlayerState(before: PlayerState, after: PlayerState, opts: { ignoreStatus?: boolean } = {}): PlayerDiff {
  const bothLoaded = before.loaded && after.loaded;
  const accountsOk = bothLoaded && before.accountsKnown !== false && after.accountsKnown !== false;
  const itemsOk = bothLoaded && before.itemsKnown !== false && after.itemsKnown !== false;
  const incomparable: PlayerDiff['incomparable'] = [];
  if (!accountsOk) incomparable.push('accounts');
  if (!itemsOk) incomparable.push('items');
  if (!bothLoaded) incomparable.push('job', 'gang', 'status');
  const accounts: PlayerDiff['accounts'] = [];
  const accountKeys = accountsOk ? [...new Set([...Object.keys(before.accounts), ...Object.keys(after.accounts)])] : [];
  for (const type of accountKeys.sort()) {
    const b = before.accounts[type] ?? 0;
    const a = after.accounts[type] ?? 0;
    if (a !== b) accounts.push({ type, before: b, after: a, delta: a - b });
  }
  const tb = totals(itemsOk ? before.items : []);
  const ta = totals(itemsOk ? after.items : []);
  const added: PlayerDiff['items']['added'] = [];
  const removed: PlayerDiff['items']['removed'] = [];
  const changed: PlayerDiff['items']['changed'] = [];
  for (const name of [...new Set([...tb.keys(), ...ta.keys()])].sort()) {
    const b = tb.get(name);
    const a = ta.get(name);
    if (b === undefined && a !== undefined) added.push({ name, count: a });
    else if (a === undefined && b !== undefined) removed.push({ name, count: b });
    else if (a !== undefined && b !== undefined && a !== b) changed.push({ name, before: b, after: a, delta: a - b });
  }
  const status: PlayerDiff['status'] = [];
  for (const key of bothLoaded ? STATUS_KEYS : []) {
    if (opts.ignoreStatus === true && DRIFTING_STATUS.has(key)) continue;
    if (before.status[key] !== after.status[key]) status.push({ key, before: before.status[key], after: after.status[key] });
  }
  const out: PlayerDiff = {
    accounts,
    items: { added, removed, changed },
    status,
    truncated: before.truncated === true || after.truncated === true,
    empty: false,
    frameworkChanged: before.framework !== after.framework,
    loadedChanged: before.loaded !== after.loaded,
    incomparable,
  };
  const bj = before.job;
  const aj = after.job;
  if (bothLoaded && (bj?.name !== aj?.name || bj?.grade !== aj?.grade || bj?.onDuty !== aj?.onDuty)) out.job = { before: bj, after: aj };
  const bg = before.gang;
  const ag = after.gang;
  if (bothLoaded && (bg?.name !== ag?.name || bg?.grade !== ag?.grade)) out.gang = { before: bg, after: ag };
  out.empty = accounts.length === 0 && added.length + removed.length + changed.length === 0 && status.length === 0 && !out.job && !out.gang && !out.frameworkChanged && !out.loadedChanged;
  return out;
}

const MAX_SNAPSHOTS = 20;
const SNAPSHOT_TTL_MS = 60 * 60 * 1000;

interface Stored {
  id: string;
  player: number;
  at: number;
  state: PlayerState;
}

const snapshots: Stored[] = [];

function prune(now: number): void {
  for (let i = snapshots.length - 1; i >= 0; i--) if (now - snapshots[i]!.at > SNAPSHOT_TTL_MS) snapshots.splice(i, 1);
  while (snapshots.length > MAX_SNAPSHOTS) snapshots.shift();
}

/** Keeps at most 20 snapshots for one hour in memory. Returns a random id. */
export function saveSnapshot(state: PlayerState, now = Date.now()): string {
  prune(now);
  const id = randomBytes(6).toString('hex');
  snapshots.push({ id, player: state.source, at: now, state });
  prune(now);
  return id;
}

export function getSnapshot(id: string, now = Date.now()): { player: number; state: PlayerState } {
  prune(now);
  const s = snapshots.find((x) => x.id === id);
  if (!s) throw new FivemMcpError('BAD_ARGS', `no snapshot "${id.slice(0, 40)}": it expired (kept 1 hour, newest 20) or never existed. Take one with player snapshot`);
  return { player: s.player, state: s.state };
}

export function clearSnapshots(): void {
  snapshots.length = 0;
}
