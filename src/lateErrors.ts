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
import { BridgeError } from './errors.js';
import { dropProof, gapRecorded, loadProof, recordGap, saveProof } from './proofCache.js';
import type { BridgePingResponse } from './types.js';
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
  /**
   * idle: not sent yet. sent: printed, waiting for the flush. proven / failed: confirmed or not. unsupported: the bridge
   * has no canary route. rate_limited: the bridge refused to print (10 s gap, 30 per hour): terminal until retryAfterAt.
   */
  status: 'idle' | 'sending' | 'sent' | 'proven' | 'failed' | 'unsupported' | 'rate_limited';
  nonce?: string;
  mark?: Cursor;
  sentAt?: number;
  detail?: string;
  /** rate_limited: the earliest time (ms) a new canary may be asked for. */
  retryAfterAt?: number;
  /** The bridge boot id at the time the canary was sent (absent for an old bridge). */
  bootId?: string;
  /** Incremental reading state of the canary comparison. */
  scan?: CanaryScan;
}

/** What the canary comparison has read so far: it continues from these cursors, so a poll tick reads only new lines. */
interface CanaryScan {
  file: Cursor;
  bridge: Cursor;
  onFile: Map<string, HubEvent>;
  onBridge: Map<string, HubEvent>;
  /** When the file first showed each canary line (ms). A gap needs a bridge read at least 1 s after this. */
  fileSeenAt: Map<string, number>;
  /** The bridge lost events while the canary was being read: the proof cannot be completed. */
  bridgeLost: boolean;
}

export interface Session {
  restarts: number;
  canary: CanaryState;
  /** The canary lines reached the bridge channel and fxserver.log. Counts as proof only while no gap was seen (bridgeGap). */
  canaryProven: boolean;
  /** The canary proof came from the proof cache file of another MCP process, not from a canary of this one. */
  proofFromCache: boolean;
  /** The background send of the canary, kept so tests can wait for it. */
  canaryTask: Promise<void> | undefined;
  /** The background poll that confirms the canary, kept so tests can wait for it. */
  canaryPoll: Promise<void> | undefined;
  /** A comparison that is running right now: concurrent callers share it. */
  confirming: Promise<CanaryCheck> | undefined;
  /** Restart watches running right now. The canary poll stands still while one runs (the watch confirms by itself). */
  watching: number;
  /** The bridge boot id and event counter that were current when a proof (canary or parity) was last confirmed. */
  proofBootId: string | undefined;
  proofSeq: number | undefined;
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
    s = { restarts: 0, canary: { status: 'idle' }, canaryProven: false, proofFromCache: false, canaryTask: undefined, canaryPoll: undefined, confirming: undefined, watching: 0, proofBootId: undefined, proofSeq: undefined, bridgeGap: undefined, parityMatched: 0, parityKeys: new Set(), proven: false, pending: undefined, fileBlocks: new Map(), watches: new Map(), entries: [], hub: undefined };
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
  s.proofFromCache = false;
  // A gap record for this bridge boot, not a delete: a process that confirms an older canary later must not write the
  // proof back for the next process.
  recordGap(ctx, s.proofBootId ?? s.canary.bootId);
}

/**
 * Asks the bridge to print its canary lines. Called from the status tool and at the very start of restart_and_verify
 * and run_scenario, never from other tools. Runs in the background and never throws: nothing waits for it. The result
 * is read by confirmCanary(), which the canary poll and the restart watch call. A canary the bridge refused with
 * rate_limited is terminal until its retryAfter time: it is not asked for again before that.
 */
export function startCanary(ctx: AppContext, now = Date.now()): void {
  const s = sessionOf(ctx);
  if (s.bridgeGap || !ctx.config.bridgeToken) return;
  const st = s.canary.status;
  if (st === 'rate_limited') {
    if (Date.now() < (s.canary.retryAfterAt ?? 0)) return;
  } else if (st !== 'idle' && st !== 'unsupported') return;
  const nonce = newCanaryNonce(ctx.config.bridgeResourceName);
  s.canary = { status: 'sending', nonce };
  s.canaryTask = (async () => {
    try {
      const [mark, ping] = await Promise.all([ownHub(ctx, s).mark(), Promise.resolve().then(() => ctx.bridge.ping()).catch(() => undefined)]);
      if (mark.bridge === undefined) {
        s.canary = { status: 'idle', detail: 'the bridge event channel did not answer' };
        return;
      }
      // A proof that another MCP process made for this bridge boot and this log file is reused: no canary is printed
      // (the bridge allows 30 per hour). The deferred self-check of the restarts still runs and a gap deletes the file.
      const cached = loadProof(ctx, ping);
      if (cached.record) {
        const ageS = Math.round((Date.now() - cached.record.provenAt) / 1000);
        s.canary = { status: 'proven', detail: `proof reused from another MCP process (confirmed ${ageS} s ago for this bridge boot, canary lines seen on both channels then)`, bootId: cached.record.bootId };
        s.canaryProven = true;
        s.proofFromCache = true;
        s.proofBootId = cached.record.bootId;
        s.proofSeq = ping?.eventSeq ?? cached.record.eventSeq;
        return;
      }
      const r = await ctx.bridge.canary({ nonce });
      if (r.printed !== CANARY_LINES.length) {
        s.canary = { status: 'failed', nonce, detail: `the bridge printed ${r.printed} canary line(s), expected ${CANARY_LINES.length}` };
        return;
      }
      s.canary = { status: 'sent', nonce, mark, sentAt: Math.max(now, Date.now() - 1), ...(ping?.bootId !== undefined ? { bootId: ping.bootId } : {}) };
      s.canaryPoll = pollCanary(ctx, s);
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      if (e instanceof BridgeError && e.remoteCode === 'rate_limited') {
        const d = e.details as { retryAfterSec?: unknown } | undefined;
        const known = typeof d?.retryAfterSec === 'number' && d.retryAfterSec > 0;
        const sec = known ? (d!.retryAfterSec as number) : 10;
        // Only the canary route sends retryAfterSec. A 429 without it is the general request limit or a lock of the bridge.
        const why = known ? `canary rate limited, retry after ${sec} s` : 'HTTP 429 without a canary limit: the general bridge request limit or a lock after failed requests, rate limited, tried again after 10 s';
        s.canary = { status: 'rate_limited', detail: `the bridge refused to print canary lines (${why})`, retryAfterAt: Date.now() + sec * 1000 };
        return;
      }
      // An older bridge copy has no such route: no proof, the other gates stay as they are.
      s.canary = { status: /not_found|no route/i.test(msg) ? 'unsupported' : 'idle', detail: msg.slice(0, 200) };
    }
  })();
}

const CANARY_POLL_MS = 750;
/** A gap needs a bridge read at least this long after the file first showed the line. */
const GAP_RECHECK_MS = 1000;

function napUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Confirms the canary by itself while no restart watch runs, so the proof lands as soon as the lines are flushed to
 * fxserver.log and not at a fixed 8 s. It shares the session hub, reads only what is new and stops at the first
 * verdict or after CANARY_GIVE_UP_MS.
 */
async function pollCanary(ctx: AppContext, s: Session): Promise<void> {
  try {
    for (;;) {
      await napUnref(CANARY_POLL_MS);
      const c = s.canary;
      if (c.status !== 'sent' || c.sentAt === undefined) return;
      if (s.watching > 0) {
        if (Date.now() - c.sentAt > CANARY_GIVE_UP_MS + 5000) return;
        continue;
      }
      const r = await confirmCanary(ctx);
      if (r.state !== 'waiting') return;
      if (Date.now() - c.sentAt > CANARY_GIVE_UP_MS + 5000) return;
    }
  } catch {
    // Best effort: the next confirmCanary() call looks again.
  }
}

export interface CanaryCheck {
  state: 'proven' | 'waiting' | 'failed' | 'gap' | 'none';
  detail: string;
}

/**
 * Looks for each canary line on the bridge channel and in fxserver.log, both with the same key and level. Proven as soon
 * as all four lines are on both channels. Everything else before CANARY_CONFIRM_MS is waiting. After it, a line the
 * file has but the bridge lacks is a real gap (fast mode stays off), but only after a bridge read at least one second
 * after the file first showed the line. Concurrent callers share one comparison.
 */
export function confirmCanary(ctx: AppContext, now = Date.now()): Promise<CanaryCheck> {
  const s = sessionOf(ctx);
  if (s.confirming) return s.confirming;
  const p = confirmCanaryOnce(ctx, s, now).finally(() => {
    if (s.confirming === p) s.confirming = undefined;
  });
  s.confirming = p;
  return p;
}

async function confirmCanaryOnce(ctx: AppContext, s: Session, now: number): Promise<CanaryCheck> {
  await s.canaryTask?.catch(() => undefined);
  const c = s.canary;
  if (c.status === 'proven') return { state: 'proven', detail: c.detail ?? 'canary lines were seen on both channels' };
  if (c.status !== 'sent' || !c.mark || !c.nonce || c.sentAt === undefined) return { state: 'none', detail: c.detail ?? `canary ${c.status}` };
  const nonce = c.nonce;
  const sentAt = c.sentAt;
  const elapsed = now - sentAt;
  try {
    const hub = ownHub(ctx, s);
    const scan: CanaryScan = (c.scan ??= { file: c.mark, bridge: c.mark, onFile: new Map(), onBridge: new Map(), fileSeenAt: new Map(), bridgeLost: false });
    const waiting = (detail: string): CanaryCheck => ({ state: 'waiting', detail });
    // The file first, then the bridge: a line the file has is also on the bridge unless the bridge never delivered it.
    const file = await drain(hub, scan.file, { sources: ['server'], bridgeConsole: 'exclude', dedupServer: false, keepCanary: true }, MAX_PARITY_PAGES);
    if (!file.channels?.server || file.truncated) return waiting('the logs could not be compared completely yet');
    // A rotated log file between the mark and now: the lines may sit in another file, so nothing is concluded from it.
    const m = c.mark.server;
    const cur = file.cursor.server;
    if (m && cur && (cur.id !== m.id || cur.path !== m.path)) return waiting('fxserver.log was rotated since the canary was printed, so the comparison waits');
    scan.file = file.cursor;
    const readAt = Date.now();
    for (const e of file.events) {
      if (e.via !== 'fxserver.log') continue;
      const id = canaryId(e, nonce);
      if (id && !scan.onFile.has(id)) {
        scan.onFile.set(id, e);
        scan.fileSeenAt.set(id, readAt);
      }
    }
    const readBridge = async (): Promise<boolean> => {
      const b = await drain(hub, scan.bridge, { sources: ['bridge'], bridgeConsole: 'include', dedupServer: false, keepCanary: true }, MAX_PARITY_PAGES);
      if (!b.channels?.bridge || b.truncated) return false;
      if (b.dropped > 0) scan.bridgeLost = true;
      scan.bridge = b.cursor;
      for (const e of b.events) {
        if (e.via !== 'bridge') continue;
        const id = canaryId(e, nonce);
        if (id && !scan.onBridge.has(id)) scan.onBridge.set(id, e);
      }
      return true;
    };
    if (!(await readBridge())) return waiting('the logs could not be compared completely yet');
    if (scan.bridgeLost) return waiting('the bridge lost events while the canary was read, so the logs cannot be compared completely');
    const evaluate = (): { bad: string[]; gapIds: string[] } => {
      const bad: string[] = [];
      const gapIds: string[] = [];
      for (const want of CANARY_LINES) {
        const b = scan.onBridge.get(want.id);
        const f = scan.onFile.get(want.id);
        const bOk = b !== undefined && b.level === want.level;
        const fOk = f !== undefined && f.level === want.level && gapKey(f) === gapKey(b ?? f);
        if (bOk && fOk) continue;
        if (!bOk && f !== undefined) gapIds.push(want.id);
        bad.push(`${want.id}: bridge ${b ? b.level : 'missing'}, file ${f ? f.level : 'missing'}`);
      }
      return { bad, gapIds };
    };
    let ev = evaluate();
    if (ev.bad.length === 0) return await markProven(ctx, s, c);
    if (elapsed < CANARY_CONFIRM_MS) return waiting(`the canary lines were printed ${(elapsed / 1000).toFixed(1)} s ago, ${CANARY_LINES.length - ev.bad.length} of ${CANARY_LINES.length} are on both channels so far`);
    if (ev.gapIds.length > 0) {
      // The file has a line the bridge lacks. Read the bridge again at least a second after the file showed it.
      const first = Math.min(...ev.gapIds.map((id) => scan.fileSeenAt.get(id) ?? readAt));
      const wait = first + GAP_RECHECK_MS - Date.now();
      if (wait > 0) await napUnref(wait);
      if (!(await readBridge())) return waiting('the logs could not be compared completely yet');
      if (scan.bridgeLost) return waiting('the bridge lost events while the canary was read, so the logs cannot be compared completely');
      ev = evaluate();
      if (ev.bad.length === 0) return await markProven(ctx, s, c);
    }
    const detail = `canary check incomplete: ${ev.bad.join('; ')}`;
    if (ev.gapIds.length > 0) {
      noteGap(ctx, `canary lines reached fxserver.log but not the bridge channel: ${ev.bad.join('; ')}`);
      s.canary = { ...c, status: 'failed', detail };
      return { state: 'gap', detail };
    }
    if (elapsed < CANARY_GIVE_UP_MS) return waiting(detail);
    s.canary = { ...c, status: 'failed', detail };
    return { state: 'failed', detail };
  } catch {
    return { state: 'waiting', detail: 'the canary comparison could not be run' };
  }
}

async function markProven(ctx: AppContext, s: Session, c: CanaryState): Promise<CanaryCheck> {
  // The proof belongs to this run of the bridge: remember its boot id and event counter.
  let ping: BridgePingResponse | undefined;
  try {
    ping = await ctx.bridge.ping();
  } catch {
    ping = undefined;
  }
  if (c.bootId !== undefined && ping?.bootId !== undefined && ping.bootId !== c.bootId) {
    s.canary = { status: 'idle', detail: 'the bridge restarted after the canary was printed, so it proves nothing' };
    return { state: 'none', detail: s.canary.detail! };
  }
  const bootId = ping?.bootId ?? c.bootId;
  const seq = ping?.eventSeq ?? c.scan?.bridge.bridge;
  // A gap of this session, or one another process recorded for this bridge boot, outranks a canary that came through.
  if (s.bridgeGap || !saveProof(ctx, { bootId, eventSeq: seq })) {
    const detail = s.bridgeGap ? 'a gap was found in this session, so the canary proves nothing' : 'another MCP process recorded a gap for this bridge boot, so the canary proves nothing';
    if (!s.bridgeGap) s.bridgeGap = detail;
    s.canary = { ...c, status: 'failed', detail };
    s.canaryProven = false;
    s.proofFromCache = false;
    return { state: 'gap', detail };
  }
  const detail = `${CANARY_LINES.length} canary lines (warnings and errors) arrived on the bridge channel and in fxserver.log with matching keys`;
  s.canary = { ...c, status: 'proven', detail };
  s.canaryProven = true;
  s.proofFromCache = false;
  s.proofBootId = bootId;
  s.proofSeq = seq;
  return { state: 'proven', detail };
}

/**
 * Checks that a held proof still belongs to the running bridge, with the ping of the precheck. A different boot id, or
 * an event counter that went back (old bridges without a boot id), means the bridge restarted: every proof is dropped
 * and a new canary is asked for. Returns the reason when a proof was dropped.
 */
export async function checkProofIdentity(ctx: AppContext, ping: BridgePingResponse | undefined): Promise<string | undefined> {
  const s = sessionOf(ctx);
  if (!s.canaryProven && !s.proven) return undefined;
  let reason: string | undefined;
  let seq = ping?.eventSeq;
  if (ping?.bootId !== undefined && s.proofBootId !== undefined && ping.bootId !== s.proofBootId) {
    reason = 'the bridge restarted since the proof (its boot id changed)';
  } else {
    if (seq === undefined) {
      try {
        seq = (await ctx.bridge.events(undefined, 1)).next;
      } catch {
        seq = undefined;
      }
    }
    if (seq !== undefined && s.proofSeq !== undefined && seq < s.proofSeq) reason = 'the bridge event counter went back since the proof, so the bridge restarted';
  }
  if (reason) {
    s.canaryProven = false;
    s.proofFromCache = false;
    dropProof(ctx);
    s.proven = false;
    s.parityMatched = 0;
    s.parityKeys.clear();
    s.proofBootId = undefined;
    s.proofSeq = undefined;
    s.canary = { status: 'idle', detail: reason };
    s.pending = undefined;
    startCanary(ctx);
    return reason;
  }
  // First time this proof is checked (for example a proof from compared lines): take the current ids as the baseline.
  s.proofBootId ??= ping?.bootId;
  if (seq !== undefined) s.proofSeq = Math.max(s.proofSeq ?? 0, seq);
  return undefined;
}

/**
 * fastProven, with the identity of the proof checked by a fresh ping right now. Every short window (fast restart stop,
 * short scenario drain) uses this at its stop moment: a proof from an earlier run of the bridge (server or mcp_bridge
 * restarted since) must not shorten a window. A ping that fails, or a bridge that answers with neither a boot id nor an
 * event counter, gives false: the identity cannot be checked, so the long window is used.
 */
export async function fastProvenFresh(ctx: AppContext): Promise<boolean> {
  if (!fastProven(ctx)) return false;
  let ping: BridgePingResponse;
  try {
    ping = await ctx.bridge.ping();
  } catch {
    return false;
  }
  if (ping.bootId === undefined && ping.eventSeq === undefined) {
    // An old bridge: fall back to the ring counter, which checkProofIdentity reads itself.
    try {
      await ctx.bridge.events(undefined, 1);
    } catch {
      return false;
    }
  }
  await checkProofIdentity(ctx, ping);
  if (gapRecorded(ctx, ping.bootId ?? sessionOf(ctx).proofBootId)) {
    // Another process saw the bridge channel miss lines for this bridge boot: no proof holds, ours included.
    const s = sessionOf(ctx);
    s.bridgeGap ??= 'another MCP process recorded a gap for this bridge boot';
    s.proven = false;
    s.canaryProven = false;
    s.proofFromCache = false;
    return false;
  }
  if (sessionOf(ctx).proofFromCache && loadProof(ctx, ping).record === undefined) {
    // The shared proof file is gone (another process found a gap, or it expired): this process holds no proof of its own.
    const s = sessionOf(ctx);
    s.proofFromCache = false;
    s.canaryProven = false;
    s.canary = { status: 'idle', detail: 'the cached proof is gone' };
    startCanary(ctx);
  }
  return fastProven(ctx);
}
