// Session state of the MCP process: the late-error ledger and the bridge-versus-file self-check that decides whether
// restart_and_verify may use its fast window. Everything lives in a WeakMap keyed by the context, so it survives
// between tool calls and nothing is shared with the foreground EventHub (its twin matcher is destructive).
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AppContext } from './context.js';
import { EventHub } from './events.js';
import type { HubEvent, HubReadOptions, HubReadResult } from './events.js';
import { stitchContinuations } from './logParse.js';
import type { Issue } from './restart.js';
import { concerns } from './concerns.js';
import { canaryId, CANARY_CONFIRM_MS, CANARY_GIVE_UP_MS, CANARY_LINES, newCanaryNonce } from './canary.js';
import { compareParity, endMarkerRe, gapKey, MIN_PARITY_EVIDENCE } from './restartWatch.js';
import type { Cursor, FileCursor } from './types.js';

/** How long after a verdict late errors are still collected. */
export const LATE_WATCH_MS = 5 * 60_000;
/** A parity check needs the file to have flushed (txAdmin writes every ~5 s). */
export const PARITY_WAIT_MS = 8000;
const MAX_WATCHES = 8;
/**
 * How long the missing twin of an already reported error is waited for (file lag about 5 s plus margin). After that an
 * occurrence with the same text is a new error, not the late copy of the old one.
 */
export const TWIN_TTL_MS = 15_000;
const MAX_ENTRIES = 20;
const MAX_PAGES = 10;
const MAX_PARITY_PAGES = 20;

/** Name of the tool call that is running, so a verdict can say which call it belongs to. */
const callStore = new AsyncLocalStorage<{ tool: string }>();
export function runInToolCall<T>(tool: string, fn: () => Promise<T>): Promise<T> {
  return callStore.run({ tool }, fn);
}
export function currentTool(): string | undefined {
  return callStore.getStore()?.tool;
}

/** Tools whose result starts with the ledger, when it holds anything. */
export const LEDGER_TOOLS: ReadonlySet<string> = new Set([
  'restart_and_verify',
  'press_key',
  'nui_click',
  'nui_type',
  'teleport',
  'set_waypoint',
  'look_at',
  'world',
  'target',
  'wait_for_log',
  'run_scenario',
  'run_test',
  'read_server_log',
  'status',
]);

export interface LateEntry {
  resource: string;
  /** Names the earlier call, for example "restart_and_verify myres". */
  label: string;
  verdict: string;
  verdictAt: number;
  errors: Issue[];
  total: number;
  omitted: number;
  /** Bridge events lost to ring overflow while the watch was open. */
  overflow: number;
}

interface Watch {
  resource: string;
  label: string;
  verdict: string;
  verdictAt: number;
  expiresAt: number;
  cursor: Cursor;
  /** Copies of already reported errors that are still expected (the file twin of a bridge line, or the reverse), one expiry time each. */
  expected: Map<string, number[]>;
  /** fxserver.log lines before the new instance's first lifecycle line are older and must not count. */
  needLife: boolean;
  /** End lines of earlier restarts still to come in fxserver.log before the new instance's own lines. */
  skipEnds: number;
}

interface PendingCheck {
  resource: string;
  mark: Cursor;
  endedAt: number;
  label: string;
  /**
   * End of the oldest restart this check covers. A restart that comes before the check could run does not replace it:
   * the check keeps the older mark, so it still covers every restart since (see notePendingCheck).
   */
  firstEndedAt?: number;
  /** End lines of earlier restarts that came after `mark` in fxserver.log and are not part of this comparison. */
  skipEnds?: number;
}

/**
 * A proven session may use the short window although the self-check of the previous restart is not due yet (it ended
 * less than PARITY_WAIT_MS ago). The check is kept and runs at a later restart over all restarts since its mark. After
 * this long without a check, the short window waits for it again, so a chain of quick restarts cannot skip it for good.
 */
export const MAX_DEFERRED_CHECK_MS = 60_000;

/** The active proof of the bridge channel (canary lines). */
export interface CanaryState {
  /** idle: not sent yet. sent: printed, waiting for the flush. proven / failed: confirmed or not. unsupported: the bridge has no canary route. */
  status: 'idle' | 'sending' | 'sent' | 'proven' | 'failed' | 'unsupported';
  nonce?: string;
  mark?: Cursor;
  sentAt?: number;
  detail?: string;
}

export interface Session {
  restarts: number;
  canary: CanaryState;
  /** The canary lines reached the bridge channel and fxserver.log. Counts as proof only while no gap was seen (bridgeGap). */
  canaryProven: boolean;
  /** The background send of the canary, kept so tests can wait for it. */
  canaryTask: Promise<void> | undefined;
  /** Set once a warning or error reached fxserver.log without reaching the bridge channel. Sticky for the session. */
  bridgeGap: string | undefined;
  /**
   * Warning and error lines that self-checks found in both fxserver.log and the bridge channel, summed over the session.
   * The short window needs MIN_PARITY_EVIDENCE of them: clean restarts compare nothing and prove nothing.
   */
  parityMatched: number;
  /** The distinct lines behind parityMatched. */
  parityKeys: Set<string>;
  /** A self-check passed with enough evidence and no gap was seen since. */
  proven: boolean;
  pending: PendingCheck | undefined;
  /**
   * Per resource (lower case): where the last restart stopped reading fxserver.log and how many of its restarts have
   * not shown their end line there yet. The next restart reads on from that point and skips those blocks.
   */
  fileBlocks: Map<string, { server: FileCursor; pending: number; at: number }>;
  watches: Map<string, Watch>;
  entries: LateEntry[];
  hub: EventHub | undefined;
}

const sessions = new WeakMap<object, Session>();

/**
 * The bridge channel was proven in this session to carry the warnings and errors that reach fxserver.log, and no gap was
 * seen since. Short log windows (restart, scenario drain) are allowed only then.
 */
export function fastProven(ctx: AppContext): boolean {
  const s = sessions.get(ctx);
  return s !== undefined && (s.proven || s.canaryProven) && s.bridgeGap === undefined;
}

export function sessionOf(ctx: AppContext): Session {
  let s = sessions.get(ctx);
  if (!s) {
    s = { restarts: 0, canary: { status: 'idle' }, canaryProven: false, canaryTask: undefined, bridgeGap: undefined, parityMatched: 0, parityKeys: new Set(), proven: false, pending: undefined, fileBlocks: new Map(), watches: new Map(), entries: [], hub: undefined };
    sessions.set(ctx, s);
  }
  return s;
}

/** A hub of its own: reading through ctx.hub would steal twin matches from the foreground tools. */
function ownHub(ctx: AppContext, s: Session): EventHub {
  s.hub ??= new EventHub({
    serverLog: ctx.serverLog,
    clientLog: ctx.clientLog,
    devcon: ctx.devcon,
    // Without a token every bridge call fails and a wrong token locks the bridge, so do not touch it then.
    ...(ctx.config.bridgeToken ? { bridge: ctx.bridge } : {}),
  });
  return s.hub;
}

async function drain(
  hub: EventHub,
  from: Cursor,
  opts: HubReadOptions,
  maxPages: number,
): Promise<{ events: HubEvent[]; cursor: Cursor; dropped: number; channels: HubReadResult['channels'] | undefined; truncated: boolean }> {
  let cursor = from;
  const events: HubEvent[] = [];
  let dropped = 0;
  let channels: HubReadResult['channels'] | undefined;
  let truncated = false;
  for (let page = 0; page < maxPages; page++) {
    const r = await hub.read(cursor, { limit: 1000, ...opts });
    cursor = r.cursor;
    events.push(...r.events);
    dropped += r.bridgeDropped ?? 0;
    channels = r.channels;
    if (!r.hasMore) return { events, cursor, dropped, channels, truncated };
  }
  truncated = true;
  return { events, cursor, dropped, channels, truncated };
}

/**
 * Error counts per key and channel pair, as a watch reads them later: the bridge against fxserver.log for the server,
 * devcon against the client log for the client. RCON command output is never read by a watch, so it is left out.
 */
function errorCounts(events: HubEvent[], keep: (e: HubEvent) => boolean): { server: Map<string, { live: number; file: number }>; client: Map<string, number> } {
  const server = new Map<string, { live: number; file: number }>();
  const client = new Map<string, number>();
  const errs = (list: HubEvent[]): HubEvent[] => stitchContinuations(list).filter((e) => e.level === 'error' && keep(e));
  for (const e of errs(events.filter((x) => x.via === 'bridge' && x.source !== 'client'))) {
    const v = server.get(gapKey(e)) ?? { live: 0, file: 0 };
    v.live++;
    server.set(gapKey(e), v);
  }
  for (const e of errs(events.filter((x) => x.via === 'fxserver.log'))) {
    const v = server.get(gapKey(e)) ?? { live: 0, file: 0 };
    v.file++;
    server.set(gapKey(e), v);
  }
  // The hub of a watch drops the devcon twin of a client log line, so a client error is read once per occurrence.
  const dev = new Map<string, number>();
  const log = new Map<string, number>();
  for (const e of events.filter((x) => x.source === 'client' && x.level === 'error' && keep(x))) {
    const m = e.via === 'devcon' ? dev : log;
    m.set(gapKey(e), (m.get(gapKey(e)) ?? 0) + 1);
  }
  for (const k of new Set([...dev.keys(), ...log.keys()])) client.set(k, Math.max(dev.get(k) ?? 0, log.get(k) ?? 0));
  return { server, client };
}

/** Twin copies still to come per key: the live copy of an error is instant, its fxserver.log copy follows seconds later. */
function pendingTwins(events: HubEvent[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const [k, { live, file }] of errorCounts(events, () => true).server) {
    const d = Math.abs(live - file);
    if (d > 0) out.set(k, d);
  }
  return out;
}

/**
 * Copies of the errors a verdict already showed that an older watch will still read: what the window held plus the
 * twins still to come. An older watch can read a server error in two batches (live first, file later), each batch
 * counting its larger side, so max plus the difference covers both.
 */
function reportedCopies(events: HubEvent[], keep: (e: HubEvent) => boolean): Map<string, number> {
  const c = errorCounts(events, keep);
  const out = new Map<string, number>(c.client);
  for (const [k, { live, file }] of c.server) out.set(k, (out.get(k) ?? 0) + Math.max(live, file) + Math.abs(live - file));
  return out;
}

function addExpected(w: Watch, more: Map<string, number>, now: number): void {
  for (const [k, n] of more) {
    const list = w.expected.get(k) ?? [];
    for (let i = 0; i < n; i++) list.push(now + TWIN_TTL_MS);
    w.expected.set(k, list);
  }
}

/** Drops expected twins that did not arrive in time. */
function pruneExpected(w: Watch, now: number): void {
  for (const [k, list] of w.expected) {
    const live = list.filter((t) => t > now);
    if (live.length === 0) w.expected.delete(k);
    else if (live.length !== list.length) w.expected.set(k, live);
  }
}

export interface RecordArgs {
  /** The resource the verdict was about, or '*' when it covered every resource. */
  resource: string;
  label: string;
  verdict: string;
  /** Cursor at the end of the verdict's window: later lines are "late". */
  cursor: Cursor;
  /** Every event the verdict's window read, so its errors are not reported again. */
  events: HubEvent[];
  /** The window already held a lifecycle line of the new instance in fxserver.log (no boundary needed). */
  fileLifeSeen: boolean;
  /** End lines of earlier restarts of the resource that fxserver.log still has to show before this instance's lines. */
  skipFileEnds?: number;
  /** The result listed the errors of every resource (input tools show other errors too), not only those of `resource`. */
  shownAll?: boolean;
  now?: number;
}

/**
 * Remembers a verdict. Errors that reach the logs after `cursor` are collected by collectLate() and shown at the top of
 * the next verifying tool. Never throws and does no I/O.
 */
export function recordVerdict(ctx: AppContext, a: RecordArgs): void {
  try {
    const s = sessionOf(ctx);
    const now = a.now ?? Date.now();
    const twins = pendingTwins(a.events);
    // Older watches read through this window too: they must not report again what this result already showed, under
    // the name of the older call.
    const keep = a.shownAll === true || a.resource === '*' ? (): boolean => true : (e: HubEvent): boolean => concerns(e, a.resource);
    const shown = reportedCopies(a.events, keep);
    for (const w of s.watches.values()) if (w.resource !== a.resource) addExpected(w, shown, now);
    const w: Watch = {
      resource: a.resource,
      label: a.label,
      verdict: a.verdict,
      verdictAt: now,
      expiresAt: now + LATE_WATCH_MS,
      cursor: { ...a.cursor },
      expected: new Map(),
      needLife: !a.fileLifeSeen,
      skipEnds: a.fileLifeSeen ? 0 : (a.skipFileEnds ?? 0),
    };
    addExpected(w, twins, now);
    s.watches.set(a.resource, w);
    while (s.watches.size > MAX_WATCHES) {
      const oldest = [...s.watches.entries()].sort((x, y) => x[1].verdictAt - y[1].verdictAt)[0];
      if (oldest) s.watches.delete(oldest[0]);
    }
  } catch {
    // The ledger is an extra: it must never break a verdict.
  }
}

/** Filters one batch of events through the watch: boundary, resource, and the errors already reported. */
export function lateCandidates(w: Watch, events: HubEvent[], now = Date.now()): HubEvent[] {
  pruneExpected(w, now);
  let file = events.filter((e) => e.via === 'fxserver.log');
  const live = events.filter((e) => e.via !== 'fxserver.log');
  if (w.needLife) {
    const r = w.resource.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^Starting resource ${r}(?![\\w-])|^Creating script environments for ${r}$`, 'i');
    const end = endMarkerRe(w.resource);
    // End lines of earlier restarts that flush late come first: the new instance starts after them.
    let i = -1;
    for (let k = 0; k < file.length; k++) {
      const t = file[k]!.text;
      if (w.skipEnds <= 0 && re.test(t)) {
        i = k;
        break;
      }
      if (end.test(t)) w.skipEnds--;
    }
    if (i >= 0) {
      file = file.slice(i);
      w.needLife = false;
    } else file = [];
  }
  const mine = (e: HubEvent): boolean => e.level === 'error' && (w.resource === '*' || concerns(e, w.resource));
  const fileErr = stitchContinuations(file).filter(mine);
  const liveErr = stitchContinuations(live.filter((e) => e.source !== 'client')).filter(mine);
  const clientErr = live.filter((e) => e.source === 'client' && mine(e));
  const byKey = new Map<string, { live: HubEvent[]; file: HubEvent[] }>();
  const slot = (k: string): { live: HubEvent[]; file: HubEvent[] } => {
    let v = byKey.get(k);
    if (!v) byKey.set(k, (v = { live: [], file: [] }));
    return v;
  };
  for (const e of [...liveErr, ...clientErr]) slot(gapKey(e)).live.push(e);
  for (const e of fileErr) slot(gapKey(e)).file.push(e);
  const out: HubEvent[] = [];
  for (const [k, v] of byKey) {
    const n = Math.max(v.live.length, v.file.length);
    const list = w.expected.get(k) ?? [];
    const cancelled = Math.min(n, list.length);
    const fresh = n - cancelled;
    if (list.length > 0) {
      // The oldest expectations are used up first.
      const rest = list.sort((x, y) => x - y).slice(cancelled);
      if (rest.length > 0) w.expected.set(k, rest);
      else w.expected.delete(k);
    }
    if (fresh > 0) {
      // The other copy of a fresh error may still be on its way.
      const twin = Math.max(0, fresh - Math.min(v.live.length, v.file.length));
      if (twin > 0) addExpected(w, new Map([[k, twin]]), now);
      out.push(...v.live, ...v.file);
    }
  }
  return out;
}

/**
 * Reads what arrived after each open verdict and keeps the new errors. Does nothing (no I/O) when nothing is open.
 * Failures are swallowed: the ledger must never break the tool that called it.
 */
export async function collectLate(ctx: AppContext, now = Date.now()): Promise<void> {
  const s = sessionOf(ctx);
  if (s.watches.size === 0) return;
  const hub = ownHub(ctx, s);
  for (const [key, w] of [...s.watches]) {
    let readOk = false;
    try {
      const d = await drain(hub, w.cursor, { bridgeConsole: 'include', dedupServer: false }, MAX_PAGES);
      w.cursor = d.cursor;
      readOk = true;
      const fresh = lateCandidates(w, d.events, now);
      if (fresh.length > 0 || d.dropped > 0) {
        const a = fresh.length > 0 ? await (await import('./restart.js')).analyzeWindow(ctx, fresh, w.resource === '*' ? {} : { resource: w.resource }) : undefined;
        const errors = a?.errors ?? [];
        if (errors.length > 0 || d.dropped > 0) {
          s.entries.push({
            resource: w.resource,
            label: w.label,
            verdict: w.verdict,
            verdictAt: w.verdictAt,
            errors,
            total: a?.totals.errors ?? 0,
            omitted: a?.omitted.errors ?? 0,
            overflow: d.dropped,
          });
        }
      }
    } catch {
      // Bridge or file not readable right now: try again at the next call.
    }
    // A watch whose last read failed is kept until a read works, so its window is never silently dropped.
    if (now >= w.expiresAt && readOk) s.watches.delete(key);
  }
  if (s.entries.length > MAX_ENTRIES) s.entries.splice(0, s.entries.length - MAX_ENTRIES);
}

/** Entries waiting to be shown. Reading them empties the ledger, so every late error is shown once. */
export function takeLate(ctx: AppContext): LateEntry[] {
  const s = sessions.get(ctx);
  if (!s || s.entries.length === 0) return [];
  const out = s.entries;
  s.entries = [];
  return out;
}

export interface SelfCheck {
  state: 'pass' | 'gap' | 'inconclusive';
  detail: string;
  /** Keep the pending record: the check can be repeated later (it was only too early). */
  keep?: boolean;
}

/**
 * Compares what the bridge channel delivered for the previous restart with what arrived in fxserver.log afterwards.
 * Reads the file first and the bridge second: the bridge is faster, so a line in the file is also in the bridge unless
 * the bridge never delivered it.
 */
export async function runSelfCheck(ctx: AppContext, p: PendingCheck, now = Date.now()): Promise<SelfCheck> {
  const waited = now - p.endedAt;
  if (waited < PARITY_WAIT_MS) {
    return {
      state: 'inconclusive',
      keep: true,
      detail: `the earlier restart of ${p.resource} ended only ${(waited / 1000).toFixed(1)} s ago and fxserver.log may not have flushed yet`,
    };
  }
  const s = sessionOf(ctx);
  try {
    const hub = ownHub(ctx, s);
    if (p.mark.bridge === undefined) return { state: 'inconclusive', detail: `the bridge was not answering when the earlier restart of ${p.resource} began` };
    const file = await drain(hub, p.mark, { sources: ['server'], bridgeConsole: 'exclude', dedupServer: false }, MAX_PARITY_PAGES);
    if (!file.channels?.server) return { state: 'inconclusive', detail: 'fxserver.log could not be read' };
    const bridge = await drain(hub, p.mark, { sources: ['bridge'], bridgeConsole: 'include', dedupServer: false }, MAX_PARITY_PAGES);
    if (!bridge.channels?.bridge) return { state: 'inconclusive', detail: 'the bridge event channel did not answer' };
    if (file.truncated || bridge.truncated) return { state: 'inconclusive', detail: 'too many log lines since the earlier restart to compare them all' };
    if (bridge.dropped > 0) {
      return { state: 'inconclusive', detail: `the bridge event buffer overflowed (${bridge.dropped} event(s) lost since the earlier restart), so the two channels cannot be compared` };
    }
    const r = compareParity([...file.events, ...bridge.events], p.resource, p.skipEnds ?? 0);
    if (r.gap.length > 0) {
      s.proven = false;
      s.canaryProven = false;
      return { state: 'gap', detail: describeGap(r.gap) };
    }
    if (!r.fileLifeSeen) return { state: 'inconclusive', detail: `fxserver.log has no lifecycle line of ${p.resource} since the earlier restart, so there was nothing to compare` };
    for (const k of r.matchedKeys) s.parityKeys.add(k);
    s.parityMatched = s.parityKeys.size;
    const seen = `${r.matched} warning or error line(s) of fxserver.log were also delivered by the bridge since the earlier restart of ${p.resource}, none was missing`;
    if (s.parityMatched < MIN_PARITY_EVIDENCE && !(s.canaryProven && s.bridgeGap === undefined)) {
      return {
        state: 'inconclusive',
        detail: `${seen}, but only ${s.parityMatched} distinct such line(s) were compared in this session and ${MIN_PARITY_EVIDENCE} are needed before the bridge channel counts as proven`,
      };
    }
    if (s.parityMatched >= MIN_PARITY_EVIDENCE) s.proven = true;
    const how = s.parityMatched >= MIN_PARITY_EVIDENCE ? `${s.parityMatched} compared in this session` : `canary lines proved the bridge channel, ${s.parityMatched} real line(s) compared`;
    return { state: 'pass', detail: `${seen} (${how})` };
  } catch {
    return { state: 'inconclusive', detail: 'the comparison could not be run' };
  }
}

export function describeGap(gap: HubEvent[]): string {
  const first = gap
    .slice(0, 3)
    .map((e) => `${e.level} "${e.text.replace(/\s+/g, ' ').slice(0, 120)}"`)
    .join(', ');
  return `${gap.length} warning or error line(s) reached fxserver.log but never the bridge channel: ${first}`;
}

/** Remembers a finished restart so the next restart can run the self-check against it. */
export function notePendingCheck(ctx: AppContext, p: PendingCheck): void {
  const s = sessionOf(ctx);
  const old = s.pending;
  // A check that is still waiting keeps its older mark: the comparison then covers the earlier restart too. The file
  // part only counts from the first lifecycle line of the older resource on, which is before both restarts.
  if (old && old.mark.bridge !== undefined) {
    s.pending = { ...old, endedAt: p.endedAt, label: p.label, firstEndedAt: old.firstEndedAt ?? old.endedAt };
    return;
  }
  s.pending = p;
}

/** A real gap turns every proof off for the rest of the session. */
export function noteGap(ctx: AppContext, detail: string): void {
  const s = sessionOf(ctx);
  s.bridgeGap = detail;
  s.proven = false;
  s.canaryProven = false;
}

/**
 * First restart of a session: ask the bridge to print its canary lines. Runs in the background and never throws, the
 * verdict does not wait for it. The result is read by confirmCanary() at least CANARY_CONFIRM_MS later.
 */
export function startCanary(ctx: AppContext, now = Date.now()): void {
  const s = sessionOf(ctx);
  if (s.bridgeGap || !ctx.config.bridgeToken) return;
  if (s.canary.status !== 'idle' && s.canary.status !== 'unsupported') return;
  const nonce = newCanaryNonce(ctx.config.bridgeResourceName);
  s.canary = { status: 'sending', nonce };
  s.canaryTask = (async () => {
    try {
      const mark = await ownHub(ctx, s).mark();
      if (mark.bridge === undefined) {
        s.canary = { status: 'idle', detail: 'the bridge event channel did not answer' };
        return;
      }
      const r = await ctx.bridge.canary({ nonce });
      if (r.printed !== CANARY_LINES.length) {
        s.canary = { status: 'failed', nonce, detail: `the bridge printed ${r.printed} canary line(s), expected ${CANARY_LINES.length}` };
        return;
      }
      s.canary = { status: 'sent', nonce, mark, sentAt: Math.max(now, Date.now() - 1) };
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      // An older bridge copy has no such route: no proof, the other gates stay as they are.
      s.canary = { status: /not_found|no route/i.test(msg) ? 'unsupported' : 'idle', detail: msg.slice(0, 200) };
    }
  })();
}

export interface CanaryCheck {
  state: 'proven' | 'waiting' | 'failed' | 'gap' | 'none';
  detail: string;
}

/**
 * Looks for each canary line on the bridge channel and in fxserver.log, both with the same key and level. Waits for the
 * file flush (CANARY_CONFIRM_MS). A canary the file has but the bridge never delivered is a real gap: fast mode stays off.
 */
export async function confirmCanary(ctx: AppContext, now = Date.now()): Promise<CanaryCheck> {
  const s = sessionOf(ctx);
  await s.canaryTask?.catch(() => undefined);
  const c = s.canary;
  if (c.status === 'proven') return { state: 'proven', detail: c.detail ?? 'canary lines were seen on both channels' };
  if (c.status !== 'sent' || !c.mark || !c.nonce || c.sentAt === undefined) return { state: 'none', detail: c.detail ?? `canary ${c.status}` };
  if (now - c.sentAt < CANARY_CONFIRM_MS) return { state: 'waiting', detail: `the canary lines were printed ${((now - c.sentAt) / 1000).toFixed(1)} s ago, the file flush is not due yet` };
  try {
    const hub = ownHub(ctx, s);
    const file = await drain(hub, c.mark, { sources: ['server'], bridgeConsole: 'exclude', dedupServer: false, keepCanary: true }, MAX_PARITY_PAGES);
    const bridge = await drain(hub, c.mark, { sources: ['bridge'], bridgeConsole: 'include', dedupServer: false, keepCanary: true }, MAX_PARITY_PAGES);
    if (!file.channels?.server || !bridge.channels?.bridge || file.truncated || bridge.truncated || bridge.dropped > 0) {
      return { state: 'waiting', detail: 'the logs could not be compared completely yet' };
    }
    const mine = (list: HubEvent[], via: string): Map<string, HubEvent> => {
      const m = new Map<string, HubEvent>();
      for (const e of list) {
        if (e.via !== via) continue;
        const id = canaryId(e, c.nonce!);
        if (id) m.set(id, e);
      }
      return m;
    };
    const onBridge = mine(bridge.events, 'bridge');
    const onFile = mine(file.events, 'fxserver.log');
    const bad: string[] = [];
    let gapOnly = false;
    for (const want of CANARY_LINES) {
      const b = onBridge.get(want.id);
      const f = onFile.get(want.id);
      const bOk = b !== undefined && b.level === want.level;
      const fOk = f !== undefined && f.level === want.level && gapKey(f) === gapKey(b ?? f);
      if (bOk && fOk) continue;
      if (!bOk && f !== undefined) gapOnly = true;
      bad.push(`${want.id}: bridge ${b ? b.level : 'missing'}, file ${f ? f.level : 'missing'}`);
    }
    if (bad.length === 0) {
      const detail = `${CANARY_LINES.length} canary lines (warnings and errors) arrived on the bridge channel and in fxserver.log with matching keys`;
      s.canary = { ...c, status: 'proven', detail };
      s.canaryProven = true;
      return { state: 'proven', detail };
    }
    const detail = `canary check incomplete: ${bad.join('; ')}`;
    if (gapOnly) {
      noteGap(ctx, `canary lines reached fxserver.log but not the bridge channel: ${bad.join('; ')}`);
      s.canary = { ...c, status: 'failed', detail };
      return { state: 'gap', detail };
    }
    if (now - c.sentAt < CANARY_GIVE_UP_MS) return { state: 'waiting', detail };
    s.canary = { ...c, status: 'failed', detail };
    return { state: 'failed', detail };
  } catch {
    return { state: 'waiting', detail: 'the canary comparison could not be run' };
  }
}
