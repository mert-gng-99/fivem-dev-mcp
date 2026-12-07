// The decision logic of the restart wait loop, kept free of I/O and of the clock so tests can drive it with fake time.
// restartAndVerify feeds it the events of every read and asks it after each read whether to stop.
import type { HubEvent } from './events.js';
import { eventKey } from './events.js';
import { isStderr, stitchContinuations } from './logParse.js';
import { describeCounts, QuietRule } from './quietRule.js';
import type { QuietCounts } from './quietRule.js';
import type { LogEvent } from './types.js';

/**
 * Quiet period of the fast window, counted from the trusted start signal. Live: a 2 s window returned PASS for server
 * and client threads that error after Wait(3000), the most common delayed error, so the window is 4 s.
 */
export const FAST_QUIET_MS = 4000;
/**
 * With a player in game and client scripts in the resource, the quiet stop waits this long after the start signal for
 * the client to report its own start (live: a client that kept a stale copy never started the resource again).
 */
export const CLIENT_START_WAIT_MS = 8000;
/** After the verdict is certainly FAIL: how long to keep reading so the traceback lines of the error can arrive. */
export const EARLY_FAIL_GRACE_MS = 500;
/**
 * A start is reported as hung when the trusted "Starting resource" event is this old and neither "Started", "Couldn't
 * start" nor an error followed, and the bridge still says the resource is "starting". 10 s is far above a normal start
 * (script load takes well under 2 s), and the default start timeout (20 s) stays the fallback when the bridge cannot say.
 */
export const HUNG_START_MS = 10_000;
/** How often the bridge is asked about a possibly hung start. */
const HUNG_RECHECK_MS = 2000;

export type StopReason = 'quiet' | 'cap' | 'timeout' | 'early-fail' | 'flood' | 'no-channel' | 'hung-start';

export interface WatchConfig {
  resource: string;
  t0: number;
  timeoutMs: number;
  settleMs: number;
  /** Fast mode was allowed by the session self-check. It only becomes active with a live bridge and a trusted start. */
  fast: boolean;
  fastQuietMs?: number;
  graceMs?: number;
  hungStartMs?: number;
  /** A player is in game and the resource has client scripts or a NUI page: its client start must be seen. */
  expectClient?: boolean;
  clientWaitMs?: number;
  /**
   * The quiet stop never comes earlier than this after the start signal. Set for resources with server JS: node writes
   * unhandled rejections only to STDERR, which reaches fxserver.log up to 5 s late and never the bridge.
   */
  minWatchMs?: number;
  /** Same test the verdict uses (concerns()). Injected to keep this module free of imports from restart.ts. */
  isMine: (e: HubEvent) => boolean;
  /**
   * Lower case names of the resources that depend on the resource or that it depends on (from the manifests). Their
   * errors keep the quiet window open. Undefined: unknown, the first error of every other resource extends it once.
   */
  related?: ReadonlySet<string>;
  /**
   * fxserver.log lags up to 5 s. When an earlier restart of the same resource ended moments ago, its lines can still
   * arrive after this restart began. This many "Started" or "Couldn't start" lines of the resource in the file belong
   * to earlier restarts and come first: file lines count for this start only after them.
   */
  skipFileEnds?: number;
}

/** "Started resource X" or "Couldn't start resource X": every ensure ends with exactly one of them. */
export function endMarkerRe(resource: string): RegExp {
  const r = esc(resource);
  return new RegExp(`^(?:Started|Couldn't start) resource ${r}(?![\\w-])`, 'i');
}

/**
 * Index of the first fxserver.log line of this restart's own block in `events`: the first lifecycle line of the
 * resource after `skipEnds` end lines of earlier restarts. -1 when the block is not in the file yet. Every file line
 * before it belongs to an earlier start (the file keeps print order).
 */
export function ownFileStart(events: ReadonlyArray<{ via?: string; text: string }>, resource: string, skipEnds: number): number {
  const r = esc(resource);
  const end = endMarkerRe(resource);
  const life = new RegExp(`^(?:Stopping|Starting|Started|Couldn't start) resource ${r}(?![\\w-])|^Creating script environments for ${r}\\s*$`, 'i');
  let ends = 0;
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.via !== 'fxserver.log') continue;
    if (ends >= skipEnds && life.test(e.text)) return i;
    if (end.test(e.text)) ends++;
  }
  return -1;
}

/** How the quiet timer was driven, for the result. */
export interface QuietSummary {
  counts: QuietCounts;
  /** Milliseconds after the start signal of the last line that extended the window (undefined: none after the start). */
  lastExtendAfterStartMs: number | undefined;
  /** The dependency list was available (otherwise the first error of every other resource extended once). */
  relatedKnown: boolean;
}

export interface WatchInput {
  hasMore: boolean;
  /** The bridge answered the latest read. */
  bridgeLive: boolean;
  /** fxserver.log or the bridge answered at some point. */
  anyServerChannel: boolean;
  /** The collected-events cap was hit. */
  flooded: boolean;
}

export interface WatchStep {
  stop?: StopReason;
  /** The caller should ask the bridge for the resource state and answer with resolveHung(). */
  checkHung?: boolean;
}

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Level-free identity of a console line: the same line seen through the bridge and through fxserver.log gets the same
 * key even when the two derive the level differently (colour codes versus text).
 */
export function gapKey(e: LogEvent): string {
  if (e.file && e.line !== undefined) return eventKey(e);
  return `txt:${e.text.replace(/\s+/g, ' ').trim().toLowerCase()}`;
}

export class RestartWatch {
  startingAt: number | undefined;
  startedAt: number | undefined;
  startSignal: string | undefined;
  fileStartedAt: number | undefined;
  failedAt: number | undefined;
  /** First error of the new instance (after the trusted Starting event, or after the file's own Starting line). */
  firstErrorAt: number | undefined;
  earlyError: HubEvent | undefined;
  /** "Couldn't start resource" of the new instance. */
  certainFailAt: number | undefined;
  /** The client started the new instance: the bridge's "client Started resource" event or the client log's own line. */
  clientStartedAt: number | undefined;
  clientStartSignal: string | undefined;
  lastNewAt: number;
  /** Last line that extends the fast window (a bridge line the rule counts, or a file warning or error the bridge lacked). */
  lastRelevantAt: number;
  /** Last line that extends the full window (any channel, only lines the quiet rule counts). */
  lastExtendAt: number;
  private readonly rule: QuietRule;
  private trustedStarting = false;
  private fileLife = false;
  /** End lines (Started, Couldn't start) of the resource read from fxserver.log so far. */
  fileEnds = 0;
  private readonly skipEnds: number;
  private nextHungCheckAt = 0;
  private readonly liveKeys = new Set<string>();
  private readonly startingRe: RegExp;
  private readonly startedRe: RegExp;
  private readonly failedRe: RegExp;
  private readonly newLifeRe: RegExp;
  private readonly clientStartRe: RegExp;
  private readonly clientEnvRe: RegExp;
  private readonly fastQuietMs: number;
  private readonly graceMs: number;
  private readonly hungMs: number;

  constructor(private readonly cfg: WatchConfig) {
    const r = esc(cfg.resource);
    this.startingRe = new RegExp(`^Starting resource ${r}(?![\\w-])`, 'i');
    this.startedRe = new RegExp(`^Started resource ${r}(?![\\w-])`, 'i');
    this.failedRe = new RegExp(`^Couldn't start resource ${r}(?![\\w-])`, 'i');
    // The new instance only: "Stopping" belongs to the old one.
    this.newLifeRe = new RegExp(`^Starting resource ${r}(?![\\w-])|^Creating script environments for ${r}$`, 'i');
    this.clientStartRe = new RegExp(`^client Started resource ${r}$`, 'i');
    this.clientEnvRe = new RegExp(`^Creating script environments for ${r}\\s*$`, 'i');
    this.fastQuietMs = cfg.fastQuietMs ?? FAST_QUIET_MS;
    this.graceMs = cfg.graceMs ?? EARLY_FAIL_GRACE_MS;
    this.hungMs = cfg.hungStartMs ?? HUNG_START_MS;
    this.skipEnds = cfg.skipFileEnds ?? 0;
    this.lastNewAt = cfg.t0;
    this.lastRelevantAt = cfg.t0;
    this.lastExtendAt = cfg.t0;
    this.rule = new QuietRule(cfg.isMine, cfg.related);
  }

  /** What drove the quiet timer so far. */
  quietSummary(): QuietSummary {
    const from = this.from;
    const last = Math.max(this.lastExtendAt, this.lastRelevantAt);
    return {
      counts: { ...this.rule.counts },
      lastExtendAfterStartMs: from !== undefined && last >= from ? last - from : undefined,
      relatedKnown: this.cfg.related !== undefined,
    };
  }

  /** One sentence for the result. */
  quietSentence(mode: 'full' | 'fast'): string {
    const q = this.quietSummary();
    const c = q.counts;
    const when = q.lastExtendAfterStartMs === undefined ? 'none after the start signal' : `the last one ${(q.lastExtendAfterStartMs / 1000).toFixed(1)} s after the start signal`;
    const rel = q.relatedKnown ? '' : ' (dependencies could not be read, so the first error of each other resource counted once)';
    return `Quiet timer extended by lines of the resource, warnings or errors of no resource and errors of related resources: ${describeCounts(c)}, ${when}${rel}. ${c.ignored} line(s) that only concern other resources did not extend it (${mode} window).`;
  }

  /** First start signal of any kind, the point the quiet period counts from. */
  get from(): number | undefined {
    return this.startedAt ?? this.fileStartedAt ?? this.failedAt;
  }

  /** Set when the bridge ring overflowed during this window: the bridge copy is incomplete, so only the file can cover it. */
  private overflowed = false;

  /** The bridge lost events in this window. Fast mode is off from now on and the full window (file flush) applies. */
  noteOverflow(): void {
    this.overflowed = true;
  }

  /** Fast mode is active only with a trusted start (bridge or RCON output), a bridge that answers right now and no ring overflow. */
  fastActive(bridgeLive: boolean): boolean {
    return this.cfg.fast && bridgeLive && !this.overflowed && this.startedAt !== undefined;
  }

  /** The quiet period and the cap that apply right now. */
  windowParams(bridgeLive: boolean): { mode: 'full' | 'fast'; quietMs: number; capMs: number } {
    const s = this.cfg.settleMs;
    if (this.fastActive(bridgeLive)) return { mode: 'fast', quietMs: Math.min(this.fastQuietMs, s), capMs: s };
    return { mode: 'full', quietMs: s, capMs: s * 3 };
  }

  feed(events: HubEvent[], now: number): void {
    if (events.length === 0) return;
    this.lastNewAt = now;
    for (const e of events) {
      const via = e.via;
      const resourcesChannel = (e.channel ?? '').trim().toLowerCase() === 'resources';
      // Trusted lifecycle signals: our own RCON output and the bridge's own events. fxserver.log is plain text that a
      // script can forge, so it never counts as a start on its own.
      const trusted = via === 'rcon' || (via === 'bridge' && e.source === 'bridge' && resourcesChannel);
      const fromFile = via === 'fxserver.log' && resourcesChannel;

      // Only the bridge console counts as the live copy of a file line: RCON output says nothing about the listener.
      if (via === 'bridge') this.liveKeys.add(gapKey(e));
      // The quiet timer is extended only by lines that concern the resource under test (see quietRule.ts).
      const extends_ = this.rule.judge(e) !== undefined;
      if (extends_) this.lastExtendAt = now;
      // Fast mode: a file line only extends the wait when it is a warning or error the bridge did not deliver. Such a
      // line extends whatever resource it names: it is a possible bridge gap.
      const fileGap = via === 'fxserver.log' && (e.level === 'error' || e.level === 'warn') && !this.liveKeys.has(gapKey(e));
      if (fileGap) this.lastExtendAt = now;
      if ((via !== 'fxserver.log' && extends_) || fileGap) this.lastRelevantAt = now;

      if (trusted) {
        if (this.startingRe.test(e.text) && !this.trustedStarting) {
          this.trustedStarting = true;
          this.startingAt = now;
        }
        if (this.startedRe.test(e.text) && this.startedAt === undefined) {
          this.startedAt = now;
          this.startSignal = via;
        }
        if (this.failedRe.test(e.text)) {
          this.failedAt ??= now;
          this.certainFailAt ??= now;
        }
      } else if (fromFile && this.fileEnds >= this.skipEnds) {
        // Only lines of this restart's own block: earlier blocks that flushed late come first.
        if (this.startedRe.test(e.text) && this.fileStartedAt === undefined) this.fileStartedAt = now;
        if (this.failedRe.test(e.text)) this.failedAt ??= now;
      }
      if (this.clientStartedAt === undefined) {
        // The bridge builds the "client Started resource" text itself from the client's onClientResourceStart.
        const bridgeClient = via === 'bridge' && e.source === 'bridge' && (e.channel ?? '').startsWith('client:') && this.clientStartRe.test(e.text);
        const logClient = e.source === 'client' && this.clientEnvRe.test(e.text);
        if (bridgeClient || logClient) {
          this.clientStartedAt = now;
          this.clientStartSignal = bridgeClient ? 'bridge (client event)' : 'client log';
        }
      }
      if (via === 'fxserver.log') {
        const ours = this.fileEnds >= this.skipEnds;
        if (ours && this.newLifeRe.test(e.text)) this.fileLife = true;
        // A file failure counts for the early exit only after the file's own Starting line (it could be an old one).
        if (fromFile && this.failedRe.test(e.text) && this.fileLife && ours) this.certainFailAt ??= now;
        if (this.startedRe.test(e.text) || this.failedRe.test(e.text)) this.fileEnds++;
      }

      if (e.level === 'error' && this.cfg.isMine(e)) {
        // Errors of the old instance while it stops come before the new Starting event and never count here.
        const afterStart = via === 'fxserver.log' ? this.fileLife : this.trustedStarting;
        if (afterStart && this.firstErrorAt === undefined) {
          this.firstErrorAt = now;
          this.earlyError = e;
        }
      }
    }
  }

  private certainFailTime(): number | undefined {
    const a = this.certainFailAt;
    const b = this.firstErrorAt;
    if (a === undefined) return b;
    if (b === undefined) return a;
    return Math.min(a, b);
  }

  check(now: number, o: WatchInput): WatchStep {
    const certain = this.certainFailTime();
    if (certain !== undefined && now - certain >= this.graceMs) return { stop: 'early-fail' };

    const from = this.from;
    const s = this.cfg.settleMs;
    const hardLimit = from !== undefined ? from + s * 3 : this.cfg.t0 + this.cfg.timeoutMs;
    if (o.flooded || (o.hasMore && now >= hardLimit)) return { stop: 'flood' };
    if (o.hasMore) return {};

    if (from !== undefined) {
      const p = this.windowParams(o.bridgeLive);
      const last = p.mode === 'fast' ? this.lastRelevantAt : this.lastExtendAt;
      const clientPending = this.cfg.expectClient === true && this.clientStartedAt === undefined && now - from < (this.cfg.clientWaitMs ?? CLIENT_START_WAIT_MS);
      const tooEarly = this.cfg.minWatchMs !== undefined && now - from < this.cfg.minWatchMs;
      if (now - Math.max(from, last) >= p.quietMs && !clientPending && !tooEarly) return { stop: 'quiet' };
      // The cap never cuts the minimum watch of server JS short (a small settleMs makes 3 x settleMs shorter than it).
      if (now - from >= Math.max(p.capMs, this.cfg.minWatchMs ?? 0)) return { stop: 'cap' };
    } else {
      if (now - this.cfg.t0 >= this.cfg.timeoutMs) return { stop: 'timeout' };
      if (this.startingAt !== undefined && now - this.startingAt >= this.hungMs && now >= this.nextHungCheckAt) return { checkHung: true };
    }
    if (!o.anyServerChannel && this.startedAt === undefined && now - this.cfg.t0 >= Math.min(this.cfg.timeoutMs, s)) return { stop: 'no-channel' };
    return {};
  }

  /**
   * Answer to checkHung. 'starting' confirms the hang. 'started' means the bridge says the resource is up, which is a
   * start signal from the bridge itself. Anything else (bridge silent) keeps waiting until the normal timeout.
   */
  resolveHung(state: string | undefined, now: number): StopReason | undefined {
    if (state === 'starting') return 'hung-start';
    if (state === 'started' && this.startedAt === undefined) {
      this.startedAt = now;
      this.startSignal = 'bridge (resource state)';
    }
    this.nextHungCheckAt = now + HUNG_RECHECK_MS;
    return undefined;
  }
}

/**
 * How many distinct warning or error lines of fxserver.log the bridge must also have delivered before the self-check
 * counts as proof. A clean restart has none, and comparing nothing proves nothing about the bridge channel. The same
 * error over three restarts counts once (live, three identical thread errors had been enough to turn the short window on).
 */
export const MIN_PARITY_EVIDENCE = 3;

export interface ParityResult {
  /** Warnings and errors that fxserver.log has more often than the bridge channel delivered them. */
  gap: HubEvent[];
  /** Warning and error lines of fxserver.log that the bridge channel also delivered (counted per occurrence). */
  matched: number;
  /** The distinct lines behind `matched`. The proof counts distinct lines: one error repeated over restarts is one. */
  matchedKeys: string[];
  /** fxserver.log had a lifecycle line of the resource, so its lines from the restart on were comparable. */
  fileLifeSeen: boolean;
  liveEvents: number;
  fileEvents: number;
}

/**
 * Compares what the bridge channel delivered for a restart with what fxserver.log has. The bridge is instant and the
 * file lags up to 5 s, so call this with events read from the file first and from the bridge after it.
 * Only file lines from the resource's first lifecycle line on count, older lines belong to the previous run.
 * Counts are compared per line (a multiset): a line the file has 5 times and the bridge once is a gap of 4. RCON output
 * never counts as bridge coverage, because the question is whether the bridge console listener sees every line.
 */
export function compareParity(events: HubEvent[], resource: string, skipEnds = 0): ParityResult {
  const file = stitchContinuations(events.filter((e) => e.via === 'fxserver.log'));
  const live = stitchContinuations(events.filter((e) => e.via === 'bridge' && e.source === 'bridge'));
  const liveCount = new Map<string, number>();
  for (const e of live) liveCount.set(gapKey(e), (liveCount.get(gapKey(e)) ?? 0) + 1);
  // Blocks of earlier restarts that flushed after the mark have their bridge copies before it: they are skipped.
  const first = ownFileStart(file, resource, skipEnds);
  const comparable = first < 0 ? [] : file.slice(first);
  const gap: HubEvent[] = [];
  let matched = 0;
  const matchedKeys = new Set<string>();
  for (const e of comparable) {
    if (e.level !== 'error' && e.level !== 'warn') continue;
    // STDERR lines of the FXServer process (node) never pass the bridge's console listener. That is known, so it is no
    // gap: restarts of resources with server JS never use the short window instead (see restart.ts).
    if (isStderr(e)) continue;
    const k = gapKey(e);
    const n = liveCount.get(k) ?? 0;
    if (n > 0) {
      liveCount.set(k, n - 1);
      matched++;
      matchedKeys.add(k);
    } else gap.push(e);
  }
  return { gap, matched, matchedKeys: [...matchedKeys], fileLifeSeen: first >= 0, liveEvents: live.length, fileEvents: file.length };
}
