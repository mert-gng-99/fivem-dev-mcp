// Assertion maths of run_scenario. Pure functions over data the engine read (player states, entity rows, log events), so
// every verdict is computed here and never taken from text. Strings in `got` can hold game text: the report puts them in
// an untrusted block.
import { concerns } from '../concerns.js';
import type { HubEvent } from '../events.js';
import { diffPlayerState } from '../playerState.js';
import type { PlayerState } from '../playerState.js';
import { compileLogPattern } from '../tools/logTools.js';
import { levelRank } from '../util.js';
import type { Assertion } from './schema.js';

export type PlayerAssertion = Extract<Assertion, { kind: 'player' }>;
export type NumMatcher = { delta?: number | undefined; min?: number | undefined; max?: number | undefined };

export interface Check {
  /** What the assertion is about, for example "accounts.cash". */
  what: string;
  ok: boolean;
  want: string;
  got: string;
  /** Extra text for the report, for example the errors behind a noErrors check. Untrusted. */
  detail?: string | undefined;
}

const signed = (n: number): string => (n > 0 ? `+${n}` : String(n));

/** Human text of a matcher: "delta +50", "delta at least 1", "delta between -5 and 5". */
export function describeMatcher(m: NumMatcher): string {
  const parts: string[] = [];
  if (m.delta !== undefined) parts.push(`delta ${signed(m.delta)}`);
  if (m.min !== undefined && m.max !== undefined) parts.push(`delta between ${signed(m.min)} and ${signed(m.max)}`);
  else if (m.min !== undefined) parts.push(`delta at least ${signed(m.min)}`);
  else if (m.max !== undefined) parts.push(`delta at most ${signed(m.max)}`);
  return parts.join(' and ');
}

/** True when `delta` satisfies every given bound. delta means "exactly". */
export function matchDelta(m: NumMatcher, delta: number): boolean {
  if (m.delta !== undefined && delta !== m.delta) return false;
  if (m.min !== undefined && delta < m.min) return false;
  if (m.max !== undefined && delta > m.max) return false;
  return true;
}

function totalOf(state: PlayerState, item: string): number {
  let n = 0;
  for (const i of state.items) if (i.name === item) n += i.count;
  return n;
}

/**
 * The player assertion against the snapshot (`before`) and the player now (`after`). Parts the bridge could not read on
 * either side fail the check ("cannot compare") instead of passing on an empty difference. Hunger, thirst and stress are
 * ignored: they drop on their own.
 */
export function checkPlayer(a: PlayerAssertion, before: PlayerState, after: PlayerState): Check[] {
  const diff = diffPlayerState(before, after, { ignoreStatus: true });
  const out: Check[] = [];
  const cannot = (what: string, part: string): Check => ({ what, ok: false, want: 'a comparison', got: `cannot compare ${part}: the bridge could not read it on one side (no loaded character, or no ${part === 'items' ? 'inventory' : part})` });
  if (a.accounts) {
    for (const [type, m] of Object.entries(a.accounts)) {
      const what = `accounts.${type}`;
      if (diff.incomparable.includes('accounts')) {
        out.push(cannot(what, 'accounts'));
        continue;
      }
      if (!(type in before.accounts) && !(type in after.accounts)) {
        out.push({ what, ok: false, want: describeMatcher(m), got: `no account "${type}" (known: ${Object.keys({ ...before.accounts, ...after.accounts }).join(', ') || 'none'})` });
        continue;
      }
      const delta = (after.accounts[type] ?? 0) - (before.accounts[type] ?? 0);
      out.push({ what, ok: matchDelta(m, delta), want: describeMatcher(m), got: `delta ${signed(delta)} (${before.accounts[type] ?? 0} to ${after.accounts[type] ?? 0})` });
    }
  }
  if (a.items) {
    for (const [item, m] of Object.entries(a.items)) {
      const what = `items.${item}`;
      if (diff.incomparable.includes('items')) {
        out.push(cannot(what, 'items'));
        continue;
      }
      if (diff.truncated) {
        out.push({ what, ok: false, want: describeMatcher(m), got: 'the item list was cut at the bridge limit, so the count cannot be trusted' });
        continue;
      }
      const b = totalOf(before, item);
      const n = totalOf(after, item);
      out.push({ what, ok: matchDelta(m, n - b), want: describeMatcher(m), got: `delta ${signed(n - b)} (${b} to ${n})` });
    }
  }
  if (a.job) {
    const j = after.job;
    const ok = j !== null && j.name === a.job.name && (a.job.grade === undefined || j.grade === a.job.grade) && (a.job.onDuty === undefined || j.onDuty === a.job.onDuty);
    out.push({
      what: 'job',
      ok: diff.incomparable.includes('job') ? false : ok,
      want: `${a.job.name}${a.job.grade !== undefined ? ` grade ${a.job.grade}` : ''}${a.job.onDuty !== undefined ? (a.job.onDuty ? ' on duty' : ' off duty') : ''}`,
      got: diff.incomparable.includes('job') ? 'cannot read the job' : j ? `${j.name} grade ${j.grade}${j.onDuty === null ? '' : j.onDuty ? ' on duty' : ' off duty'}` : 'no job',
    });
  }
  if (a.gang) {
    const g = after.gang;
    const ok = g !== null && g.name === a.gang.name && (a.gang.grade === undefined || g.grade === a.gang.grade);
    out.push({
      what: 'gang',
      ok: diff.incomparable.includes('gang') ? false : ok,
      want: `${a.gang.name}${a.gang.grade !== undefined ? ` grade ${a.gang.grade}` : ''}`,
      got: diff.incomparable.includes('gang') ? 'cannot read the gang' : g ? `${g.name} grade ${g.grade}` : 'no gang',
    });
  }
  if (a.unchanged === true) {
    const blind = diff.incomparable.filter((p) => p !== 'status');
    const ok = blind.length === 0 && !diff.truncated && diff.empty;
    const changes: string[] = [];
    for (const c of diff.accounts) changes.push(`accounts.${c.type} ${signed(c.delta)}`);
    for (const i of diff.items.added) changes.push(`items.${i.name} +${i.count}`);
    for (const i of diff.items.removed) changes.push(`items.${i.name} -${i.count}`);
    for (const i of diff.items.changed) changes.push(`items.${i.name} ${signed(i.delta)}`);
    if (diff.job) changes.push('job changed');
    if (diff.gang) changes.push('gang changed');
    if (diff.frameworkChanged) changes.push('framework changed');
    if (diff.loadedChanged) changes.push('character loaded or unloaded');
    out.push({
      what: 'unchanged',
      ok,
      want: 'nothing changed (accounts, items, job, gang)',
      got: blind.length > 0 ? `cannot compare ${blind.join(', ')}` : diff.truncated ? 'the item list was cut at the bridge limit, so "nothing changed" cannot be proven' : changes.length > 0 ? changes.slice(0, 8).join(', ') : 'nothing changed',
    });
  }
  return out;
}

export interface Point {
  x: number;
  y: number;
  z: number;
}

export function distance(a: Point, b: Point, flat: boolean): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return flat ? Math.hypot(dx, dy) : Math.hypot(dx, dy, a.z - b.z);
}

export const round1 = (n: number): number => Math.round(n * 10) / 10;

/** The player is within `radius` of the goal. An unknown position never passes. */
export function checkNear(actual: Point | undefined, goal: Point, radius: number, flat: boolean): Check {
  const want = `within ${radius} m of ${goal.x}, ${goal.y}, ${goal.z}${flat ? ' (ignoring height)' : ''}`;
  if (!actual) return { what: 'coords', ok: false, want, got: 'the player position is unknown (the server could not read the ped: is OneSync on and the player spawned?)' };
  const d = distance(actual, goal, flat);
  return { what: 'coords', ok: d <= radius, want, got: `${round1(d)} m away` };
}

/**
 * Entities of a model near a point. `rows` and `total` come from the world list request, which already filtered by model
 * and radius. A row that reports a distance beyond the radius is not counted, so a bridge that ignores the radius cannot
 * make a far object pass.
 */
export function checkWorld(rows: unknown[], total: number, a: { model: string | number; radius: number; min: number; max?: number | undefined }): Check {
  const within = rows.filter((r) => {
    const d = typeof r === 'object' && r !== null ? (r as Record<string, unknown>)['distance'] : undefined;
    return typeof d !== 'number' || d <= a.radius + 0.01;
  }).length;
  const count = total > rows.length ? total - (rows.length - within) : within;
  const ok = count >= a.min && (a.max === undefined || count <= a.max);
  const want = `${a.max === undefined ? `at least ${a.min}` : a.min === a.max ? `exactly ${a.min}` : `${a.min} to ${a.max}`} of model ${a.model} within ${a.radius} m`;
  return { what: 'world', ok, want, got: `${count} found` };
}

// ---------------------------------------------------------------------------
// Log lines
// ---------------------------------------------------------------------------

export interface LogSpec {
  pattern: string;
  regex?: boolean | undefined;
  sources?: ('server' | 'client' | 'bridge')[] | undefined;
  resource?: string | undefined;
  minLevel?: 'info' | 'warn' | 'error' | undefined;
}

/**
 * Does a log line belong to the resource? Server lines carry it in their channel (FXServer cuts "script:<name>" and
 * "rcon/script:<name>" tags to 20 characters). The client log names no resource for a plain print, so a client line
 * counts when it starts with "[<resource>]", the prefix scripts put on their own prints, or names the resource the way
 * an error does.
 */
export function ofResource(e: HubEvent, resource: string): boolean {
  const r = resource.toLowerCase();
  const ch = (e.channel ?? '').toLowerCase();
  if ((e.resource ?? '').toLowerCase() === r || ch === `script:${r}`.slice(0, 20) || ch === `rcon/script:${r}`.slice(0, 20)) return true;
  if (e.source !== 'client') return false;
  return e.text.toLowerCase().startsWith(`[${r}]`) || concerns(e, resource);
}

/**
 * How many times a line matching the spec appears. The same print that arrives through two channels (bridge console and
 * the fxserver.log copy) counts once: the count is the highest per-channel count.
 */
export function countLog(events: HubEvent[], spec: LogSpec): number {
  const re = compileLogPattern(spec.pattern, spec.regex ?? false);
  const per = new Map<string, number>();
  for (const e of events) {
    if (spec.sources && !spec.sources.includes(e.source)) continue;
    if (spec.resource !== undefined && !ofResource(e, spec.resource)) continue;
    if (spec.minLevel !== undefined && levelRank(e.level) < levelRank(spec.minLevel)) continue;
    if (re.test(e.text.slice(0, 2000)) || (e.trace ?? []).some((t) => re.test(t.slice(0, 2000)))) per.set(e.via, (per.get(e.via) ?? 0) + 1);
  }
  return Math.max(0, ...per.values());
}
