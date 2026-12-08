// restart_and_verify: pre-check Lua, restart through RCON/bridge, watch every log channel, report PASS/FAIL/TIMEOUT.
import { readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { AppContext } from './context.js';
import { guardCommandCtx, runConsole } from './console.js';
import { FivemMcpError } from './errors.js';
import { explainError } from './explain.js';
import type { ChannelState, HubEvent } from './events.js';
import { eventKey, EventHub } from './events.js';
import { concerns } from './concerns.js';
import { compareParity, EARLY_FAIL_GRACE_MS, endMarkerRe, ownFileStart, RestartWatch } from './restartWatch.js';
import type { StopReason } from './restartWatch.js';
import { continuesTrace, frameOf, isStderr, linesToEvents, parseTaggedLine, stitchContinuations } from './logParse.js';
import { checkLuaFiles } from './luaCheck.js';
import { dropProof } from './proofCache.js';
import { currentManifest } from './resources.js';
import { flushBarrierState, newFlushNonce } from './flushMark.js';
import { checkProofIdentity, confirmCanary, currentTool, describeGap, fastProven, fastProvenFresh, MAX_DEFERRED_CHECK_MS, noteGap, notePendingCheck, recordVerdict, runSelfCheck, sessionOf, startCanary } from './lateErrors.js';
import type { BridgePingResponse, BridgeTestResponse, Cursor, CursorToken, LogEvent, LuaDiagnostic, ManifestSummary } from './types.js';
import { encodeCursor, sleep } from './util.js';

export interface RestartArgs {
  resource: string;
  /** Max wait for the start signal. Default 20000. */
  timeoutMs?: number;
  /** Quiet period after the start signal; covers txAdmin's 5 s flush. Default config.settleMs (6000). */
  settleMs?: number;
  runTests?: boolean;
  /** Allow restarting a protected resource (never the bridge). */
  force?: boolean;
  /** Poll interval. Default 500. */
  pollMs?: number;
  /** Force the full quiet window (settleMs) even when the session self-check would allow the fast window. */
  thorough?: boolean;
  /** Test hook: how long after the trusted Starting event a start counts as possibly hung. Default HUNG_START_MS. */
  hungStartMs?: number;
  /**
   * The caller runs more steps after the restart (a scenario). The restart may then return as soon as the start is
   * confirmed (trusted Started line, client start seen when expected, no error through the early-fail grace) and the
   * rest of its log window keeps running in the background. The result carries a PendingWindow (see pendingWindowOf)
   * that the caller must await before it gives its final verdict. Ignored with runTests.
   */
  deferWindow?: boolean;
}

/**
 * The rest of a restart's log window, still running after restartAndVerify returned early (deferWindow). Awaiting done
 * gives the same final result a blocking restart would have given: any error of the resource in the window makes it FAIL.
 */
export interface PendingWindow {
  resource: string;
  /** Resolves with the final result when the window ended. Rejects only on an unexpected failure. */
  done: Promise<RestartResult>;
  /** Set once done resolved. */
  result?: RestartResult;
  /** Set when the window could not be completed. */
  error?: unknown;
  /** End lines of earlier restarts of this resource that fxserver.log still had to show when this restart began. */
  skipFileEnds: number;
  /** fxserver.log already showed this restart's own first lifecycle line when the early result was built. */
  fileBlockStarted: boolean;
}

const pendingWindows = new WeakMap<RestartResult, PendingWindow>();

/** Ties a still running log window to the early result it belongs to. */
export function attachPendingWindow(r: RestartResult, p: PendingWindow): void {
  pendingWindows.set(r, p);
}

/** The still running log window behind a result that came back early, or undefined for a complete result. */
export function pendingWindowOf(r: RestartResult): PendingWindow | undefined {
  return pendingWindows.get(r);
}

/** Where the time of one restart went, in milliseconds. */
export interface PhaseMs {
  /** Lua check, resource lookup and the session self-check, before anything is sent. */
  precheck: number;
  /** The RCON (or bridge) "refresh" command. */
  refresh: number;
  /** The "ensure" command up to its reply. */
  ensure: number;
  /** After the ensure reply until the start signal (the whole wait when none came). */
  startSignal: number;
  /** After the start signal until the watching ended. */
  quiet: number;
  /** Error analysis, bridge state check, tests and the parity check after the watching ended. */
  analyse: number;
  /** Only with runTests. Included in analyse as well. */
  tests?: number;
}

/** The log window this verdict covers. Always present, also for FAIL and TIMEOUT. */
export interface WindowInfo {
  mode: 'full' | 'fast';
  /** Quiet period that was required after the start signal. */
  quietMs: number;
  /** Longest wait after the start signal. */
  capMs: number;
  /** Time watched between the start signal and the end of watching (0 without a start signal). */
  watchedAfterStartMs: number;
  endedBy: StopReason | 'precheck' | 'deferred';
  /**
   * Only for a resource with server JS: how the wait for node's STDERR lines ended. 'confirmed': a flush mark had both copies
   * in fxserver.log (the validated barrier). 'fixed-rule': the fixed minimum watch ended the window. 'off': the barrier was
   * not used (no validation record or an older bridge), the fixed rule applied.
   */
  flushBarrier?: { state: 'confirmed' | 'fixed-rule' | 'off'; detail: string };
  /** Why this mode was used. */
  reason: string;
  /**
   * How the quiet timer was driven: only lines of the resource, warnings or errors of no resource and errors of related
   * resources extend it. Lines of other resources are still collected and counted as unrelated.
   */
  quiet?: {
    extendedBy: { own: number; unattributed: number; related: number; otherFirst: number };
    ignoredLines: number;
    /** Milliseconds after the start signal of the last extending line (absent: none). */
    lastExtendAfterStartMs?: number;
    relatedKnown: boolean;
    /** Plain sentence of how the window ended. */
    ended: string;
  };
}

export interface Issue {
  source: string;
  level: string;
  text: string;
  resource?: string;
  file?: string;
  line?: number;
  trace?: string[];
  location?: { absPath: string; line: number; context: string[] };
}

export interface RestartResult {
  /**
   * INCOMPLETE: the resource started and no error was seen, but the absence of errors is not proven: the bridge lost
   * events (ring overflow) and fxserver.log could not be watched long enough to cover them, or a player is in game and
   * the client never reported starting the resource.
   */
  status: 'PASS' | 'FAIL' | 'TIMEOUT' | 'INCOMPLETE';
  resource: string;
  resourceDir?: string;
  started: boolean;
  startSignal?: string;
  restartVia?: 'rcon' | 'bridge';
  commandOutput?: string;
  precheck: {
    files: number;
    errors: Issue[];
    warnings: number;
    /** Script files the manifest names literally that do not exist (FXServer starts the resource without them). */
    missingScripts?: string[];
    missingTotal?: number;
  };
  errors: Issue[];
  warnings: Issue[];
  unrelated: Issue[];
  tests?: BridgeTestResponse | { error: string };
  /** playerInGame: null when it could not be checked (bridge unavailable). */
  channels: { server: boolean; client: boolean; clientVia: ChannelState['client']; bridge: boolean; playerInGame?: boolean | null };
  coverage: string;
  phaseMs: PhaseMs;
  window: WindowInfo;
  /** The trusted Starting event came, then nothing: neither Started nor an error. */
  hungStart?: boolean;
  /**
   * Only when a player is in game and the resource has client parts: where the client's own start of the new instance
   * was seen, or 'not seen' (then a PASS becomes INCOMPLETE).
   */
  clientStart?: string;
  /** Errors the old instance raised while it was stopped. They do not count for the verdict. */
  oldInstanceErrors?: Issue[];
  /**
   * True when the resource has code that runs on the client (client or shared scripts, a NUI page) and the client's own
   * start was not seen (no player in game, or no client start line). The status stays PASS, the headline says PASS_SERVER_ONLY.
   */
  serverOnly?: boolean;
  /** Set once a warning or error reached fxserver.log without reaching the bridge. Fast mode stays off for the session. */
  bridgeGap?: string;
  /** Bridge events lost because its 5000-event buffer was overwritten before they were read. */
  bridgeRingOverflow?: number;
  notes: string[];
  /** Issues left out of errors/warnings to keep the tool output small. */
  omitted?: { errors: number; warnings: number };
  cursor: CursorToken;
  elapsedMs: number;
}

/** Output caps (Claude Code truncates tool results around 25k tokens). */
const MAX_ISSUES = 20;
const MAX_TRACE_LINES = 15;
const MAX_TRACE_CHARS = 300;
const MAX_ISSUE_TEXT = 2000;
/** Stop collecting when a flooding resource produces more events than this. */
const MAX_COLLECTED = 20000;
/** txAdmin flushes fxserver.log about every 5 s: a window this long after the start has the file copy of its lines. */
const FILE_FLUSH_MS = 6000;
/** How late a STDERR line of node can reach fxserver.log (txAdmin flush, live 3.3 to 4.6 s). */
const JS_STDERR_LAG_MS = 5000;

/** How long the file position of the last restart of a resource is kept for the next one (blocks flush within ~5 s). */
const FILE_TRACK_MS = 30_000;

const SKIP = new Set(['node_modules', '.git', 'stream', '.vscode']);

/** All .lua files under `dir` (max 2000). */
export async function listLuaFiles(dir: string, max = 2000): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    let ents: import('node:fs').Dirent[];
    try {
      ents = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (out.length >= max) return;
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) await walk(p);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.lua')) out.push(p);
    }
  };
  await walk(dir);
  return out;
}

function globToRe(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
      if (glob[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

/**
 * Tells whether a resource-relative path (forward slashes) is loaded as a script by the manifest.
 * Returns null when the manifest could not be parsed (then every file counts).
 */
/**
 * Script files the manifest names literally (no glob, not in another resource) that do not exist. FXServer only warns
 * ("Could not find client_script") and starts the resource without them, so a restart would PASS while that code never
 * loads.
 */
export async function missingManifestScripts(dir: string, m: ManifestSummary): Promise<{ kind: string; path: string }[]> {
  if (m.parseError) return [];
  const out: { kind: string; path: string }[] = [];
  const lists: [string, string[]][] = [['client_script', m.clientScripts], ['server_script', m.serverScripts], ['shared_script', m.sharedScripts]];
  for (const [kind, list] of lists) {
    for (const raw of list) {
      const p = raw.replace(/\\/g, '/').replace(/^\.?\//, '');
      if (p === '' || p.startsWith('@') || /[*?[\]{}]/.test(p) || /^[a-z]+:\/\//i.test(p) || p.split('/').includes('..')) continue;
      try {
        const st = await stat(join(dir, p));
        if (!st.isFile()) out.push({ kind, path: p });
      } catch {
        out.push({ kind, path: p });
      }
    }
  }
  return out;
}

export function manifestScriptMatcher(m: ManifestSummary): ((rel: string) => boolean) | null {
  if (m.parseError) return null;
  const res = [...m.clientScripts, ...m.serverScripts, ...m.sharedScripts]
    .filter((s) => !s.startsWith('@'))
    .map((s) => globToRe(s.replace(/\\/g, '/').replace(/^\.?\//, '')));
  return (rel) => res.some((r) => r.test(rel));
}

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export { concerns };

function toIssue(e: LogEvent & { via?: string }): Issue {
  const i: Issue = { source: e.via ?? e.source, level: e.level, text: e.text };
  if (e.resource) i.resource = e.resource;
  if (e.file) i.file = e.file;
  if (e.line !== undefined) i.line = e.line;
  if (!i.file) {
    // JS load errors and node STDERR errors name the file only in their stack ("    at @res/file.js:4:9").
    const f = frameOf(e.trace);
    if (f) {
      i.file = f.file;
      i.line = f.line;
    }
  }
  if (i.text.length > MAX_ISSUE_TEXT) i.text = `${i.text.slice(0, MAX_ISSUE_TEXT)}...`;
  if (e.trace?.length) {
    const t = e.trace.slice(0, MAX_TRACE_LINES).map((l) => (l.length > MAX_TRACE_CHARS ? `${l.slice(0, MAX_TRACE_CHARS)}...` : l));
    if (e.trace.length > MAX_TRACE_LINES) t.push(`... ${e.trace.length - MAX_TRACE_LINES} more trace line(s)`);
    i.trace = t;
  }
  return i;
}

/** Same error seen on several channels (bridge console, RCON output, fxserver.log) is reported once. */
function uniqueIssues(events: HubEvent[]): HubEvent[] {
  const best = new Map<string, HubEvent>();
  for (const e of events) {
    const k = `${e.source === 'client' ? 'c' : 's'}|${eventKey(e)}`;
    const prev = best.get(k);
    if (!prev || (e.trace?.length ?? 0) > (prev.trace?.length ?? 0)) best.set(k, e);
  }
  return [...best.values()];
}

export interface WindowAnalysis {
  errors: Issue[];
  warnings: Issue[];
  /** Issues of other resources. Always empty when no resource was given. */
  unrelated: Issue[];
  /** Issues left out of the lists above by the caps. */
  omitted: { errors: number; warnings: number };
  /** Full counts before the caps. */
  totals: { errors: number; warnings: number; unrelated: number; unrelatedErrors: number; claimedStderr?: number };
}

/**
 * Turns the events of a window into issues: rejoins SCRIPT ERROR and traceback lines that landed in different reads,
 * drops repeats seen on several channels, splits by resource (without `resource` everything counts as "mine"), caps the
 * lists and resolves file:line to code context.
 */
/**
 * A node STDERR warning or error that names no resource: no "@res/" in its text or stack. DeprecationWarnings and
 * rejections with a value that is not an Error look like that.
 */
export function unownedStderr(e: LogEvent): boolean {
  if (!isStderr(e) || e.resource) return false;
  return ![e.text, ...(e.trace ?? [])].some((t) => /@[\w.-]+\//.test(t));
}

export async function analyzeWindow(ctx: AppContext, events: HubEvent[], opts: { resource?: string; claimStderr?: boolean } = {}): Promise<WindowAnalysis> {
  // A SCRIPT ERROR and its traceback can land in different reads (txAdmin flush or poll boundary): rejoin them.
  const fileEvents = stitchContinuations(events.filter((e) => e.via === 'fxserver.log'));
  const bridgeEvents = stitchContinuations(events.filter((e) => e.via === 'bridge' && e.source === 'bridge'));
  const window = [...fileEvents, ...bridgeEvents, ...events.filter((e) => e.via !== 'fxserver.log' && !(e.via === 'bridge' && e.source === 'bridge'))];
  const issues = uniqueIssues(window.filter((e) => e.level !== 'info'));
  const res = opts.resource;
  // With claimStderr (a restart of a resource with server JS), node lines that name no resource count as the resource's:
  // in its window it is the likely source, and a wrong PASS is worse than a warning that may belong to another script.
  const isMine = (e: HubEvent): boolean => concerns(e, res!) || (opts.claimStderr === true && unownedStderr(e));
  const mine = res === undefined ? issues : issues.filter(isMine);
  const other = res === undefined ? [] : issues.filter((e) => !isMine(e));
  const allErrors = mine.filter((e) => e.level === 'error');
  const allWarnings = mine.filter((e) => e.level === 'warn');
  const errors = allErrors.slice(0, MAX_ISSUES).map(toIssue);
  const warnings = allWarnings.slice(0, MAX_ISSUES).map(toIssue);
  const unrelated = other.slice(0, MAX_ISSUES).map(toIssue);
  await locate(ctx, errors);
  await locate(ctx, warnings);
  return {
    errors,
    warnings,
    unrelated,
    omitted: { errors: allErrors.length - errors.length, warnings: allWarnings.length - warnings.length },
    totals: {
      errors: allErrors.length,
      warnings: allWarnings.length,
      unrelated: other.length,
      unrelatedErrors: other.filter((e) => e.level === 'error').length,
      ...(opts.claimStderr === true ? { claimedStderr: mine.filter((e) => unownedStderr(e) && !concerns(e, res!)).length } : {}),
    },
  };
}

async function locate(ctx: AppContext, issues: Issue[]): Promise<void> {
  for (const i of issues) {
    if (!i.file || i.line === undefined) continue;
    try {
      const loc = await ctx.resources.resolveLocation(i.file, i.line);
      if (loc.exists) i.location = { absPath: loc.absPath, line: loc.line, context: loc.context };
    } catch {
      // Unknown resource or odd ref: leave the issue unresolved.
    }
  }
}

function consoleEvents(output: string, via: 'rcon' | 'bridge'): HubEvent[] {
  const raws = output
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '')
    .map((l, i) => ({ seq: i, ...parseTaggedLine(l) }));
  return linesToEvents(raws, 'server', Date.now()).map((e) => ({ ...e, via }));
}

/** Resource state as the bridge sees it ('started', 'stopped', 'missing', ...), or undefined when the bridge cannot say. */
async function bridgeResourceState(ctx: AppContext, res: string): Promise<string | undefined> {
  try {
    const r = await ctx.bridge.resources();
    if (!Array.isArray(r.resources)) return undefined;
    const hit = r.resources.find((x) => typeof x?.name === 'string' && x.name.toLowerCase() === res.toLowerCase());
    if (!hit) return 'missing';
    return typeof hit.state === 'string' ? hit.state : undefined;
  } catch {
    return undefined;
  }
}

const shapesOf = new WeakMap<AppContext, Map<string, string>>();
function refreshedShapes(ctx: AppContext): Map<string, string> {
  let m = shapesOf.get(ctx);
  if (!m) shapesOf.set(ctx, (m = new Map()));
  return m;
}

/**
 * What a refresh would see of a resource: its manifest (time and size) and the paths of its files. Undefined when the
 * folder cannot be read or is too big to list (then refresh always runs).
 */
export async function folderShape(dir: string, max = 3000): Promise<string | undefined> {
  const paths: string[] = [];
  const walk = async (d: string): Promise<boolean> => {
    let ents: import('node:fs').Dirent[];
    try {
      ents = await readdir(d, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of ents) {
      if (paths.length >= max) return false;
      const p = join(d, e.name);
      if (e.isDirectory()) {
        paths.push(`${relative(dir, p)}/`);
        if (!(await walk(p))) return false;
      } else paths.push(relative(dir, p));
    }
    return true;
  };
  if (!(await walk(dir))) return undefined;
  const parts: string[] = [];
  for (const m of ['fxmanifest.lua', '__resource.lua']) {
    try {
      const st = await stat(join(dir, m));
      parts.push(`${m}:${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push(`${m}:none`);
    }
  }
  return `${parts.join('|')}|${paths.sort().join('|')}`;
}

/** Server scripts written in JS (globs too, a parse error counts as maybe). */
export function hasServerJs(m: ManifestSummary): boolean {
  if (m.parseError) return true;
  return [...m.serverScripts, ...m.sharedScripts].some((s) => /\.js$|\*$/i.test(s.trim()));
}

/** The resource has code that runs on the client: client or shared scripts, or a NUI page. */
export function hasClientCode(m: ManifestSummary): boolean {
  return m.clientScripts.length > 0 || m.sharedScripts.length > 0 || !!m.uiPage;
}

/** A player is in game and the resource has something that runs on the client. False when the bridge cannot say. */
function clientStartExpected(m: ManifestSummary, ping: BridgePingResponse | undefined): boolean {
  if (!hasClientCode(m)) return false;
  return (ping?.players.length ?? 0) > 0;
}

/**
 * Errors of the old instance: its onResourceStop handlers run while the ensure stops it, before FXServer prints
 * "Stopping resource". Per channel, every error of the resource up to that channel's last "Stopping resource" line (or
 * the bridge's own "Stopped resource" event) belongs to the old instance. fxserver.log lines before the lifecycle line
 * are dropped earlier. Client log errors before the client's "Creating script environments" line are the old client
 * instance's. A channel without such a line keeps every error (nothing is hidden on a guess).
 */
export function splitOldInstance(events: HubEvent[], res: string): { current: HubEvent[]; old: HubEvent[] } {
  const r = esc(res);
  const stopRe = new RegExp(`^(?:Stopping|Stopped) resource ${r}(?![\\w-])`, 'i');
  const newRe = new RegExp(`^(?:Starting|Started|Couldn't start) resource ${r}(?![\\w-])|^Creating script environments for ${r}\\s*$`, 'i');
  const clientNewRe = new RegExp(`^Creating script environments for ${r}\\s*$|Required resources:.*(?:^|[\\s,])${r}(?:[\\s,]|$)`, 'i');
  const isClient = (g: string): boolean => g === 'client.log' || g === 'devcon';
  const group = (e: HubEvent): string | undefined => {
    if (e.via === 'rcon') return 'rcon';
    if (e.via === 'bridge' && e.source === 'bridge' && !(e.channel ?? '').startsWith('client:')) return 'bridge';
    if (e.via === 'client.log' || e.via === 'devcon') return e.via;
    return undefined;
  };
  // Server channels: the last stop line before the first line of the new instance. Client: its first new-instance line.
  const firstNew = new Map<string, number>();
  const boundary = new Map<string, number>();
  events.forEach((e, i) => {
    const g = group(e);
    if (!g) return;
    if (isClient(g)) {
      if (!boundary.has(g) && clientNewRe.test(e.text)) boundary.set(g, i);
      return;
    }
    if (!firstNew.has(g) && newRe.test(e.text)) firstNew.set(g, i);
    if (!firstNew.has(g) && stopRe.test(e.text)) boundary.set(g, i);
  });
  const old = new Set<number>();
  const open = new Map<string, HubEvent>();
  events.forEach((e, i) => {
    const g = group(e);
    if (!g) return;
    const b = boundary.get(g);
    if (b === undefined || (isClient(g) ? i >= b : i > b)) return;
    // Traceback lines that arrive as their own events go with the old error they belong to.
    const o = open.get(g);
    if (o && e.level !== 'error' && e.channel === o.channel && continuesTrace(o, e.text, o.trace?.at(-1))) {
      old.add(i);
      return;
    }
    open.delete(g);
    if (e.level === 'error' && concerns(e, res)) {
      old.add(i);
      open.set(g, e);
    }
  });
  return { current: events.filter((_, i) => !old.has(i)), old: events.filter((_, i) => old.has(i)) };
}

/** The window a restart starts with. A tentative fast window needs its canary proof confirmed at the fast end. */
interface WindowChoice {
  fast: boolean;
  tentative: boolean;
  reason: string;
}

const fullWindow = (reason: string): WindowChoice => ({ fast: false, tentative: false, reason });

/**
 * Chooses the quiet window of this restart. Fast needs a proof of the bridge channel: the canary lines (which can come
 * early now, from the first restart of a session on) or compared real lines. While the canary is only sent and not yet
 * confirmed, the window starts fast but tentative: at the point where the fast rule would stop, the watch checks the
 * proof once more and falls back to the full window when it is still missing.
 */
async function chooseWindow(ctx: AppContext, args: RestartArgs, pingP: Promise<BridgePingResponse | undefined>): Promise<WindowChoice> {
  const s = sessionOf(ctx);
  if (args.thorough) return fullWindow('thorough true was passed');
  if (s.bridgeGap) return fullWindow('a bridge gap was flagged earlier in this session, so fast mode stays off');
  // A proof belongs to the run of the bridge that gave it: a restarted bridge drops it.
  const dropped = await checkProofIdentity(ctx, await pingP);
  const dropNote = dropped ? ` (an earlier proof was dropped: ${dropped})` : '';
  // The canary lines of this session prove the bridge channel without any real warning or error to compare.
  const canary = await confirmCanary(ctx);
  if (s.bridgeGap) return fullWindow(`a canary line reached fxserver.log without reaching the bridge channel (${canary.detail}), so fast mode is off for the rest of the session`);
  const waiting = canary.state === 'waiting';
  const tentative = (why: string): WindowChoice => ({
    fast: true,
    tentative: true,
    reason: `${why}. The canary proof is not confirmed yet (${canary.detail}), so the fast window is tentative: when it would end, the proof is checked once more and the full window is used if it is still missing${dropNote}`,
  });
  const noProof = (why: string): WindowChoice => (waiting ? tentative(why) : fullWindow(`${why}. Canary: ${canary.detail}${dropNote}`));
  const p = s.pending;
  if (!p) {
    if (s.canaryProven) return { fast: true, tentative: false, reason: `the canary lines proved the bridge channel in this session (${canary.detail}) and no gap was seen since${dropNote}` };
    return noProof(s.restarts === 0 ? 'first restart in this session: the bridge channel is not proven yet' : 'the previous restart left nothing to compare (the bridge channel was not answering)');
  }
  const c = await runSelfCheck(ctx, p);
  if (!c.keep) s.pending = undefined;
  // The previous restart ended too recently for its own check (file flush). In a session that is already proven and
  // has seen no gap, that check is kept and runs later over both restarts, instead of forcing the full window now.
  if (c.state === 'inconclusive' && c.keep && fastProven(ctx)) {
    const age = Date.now() - (p.firstEndedAt ?? p.endedAt);
    if (age < MAX_DEFERRED_CHECK_MS) {
      const how = s.proven ? 'compared warning and error lines' : 'canary lines';
      return {
        fast: true,
        tentative: false,
        reason: `the bridge channel was proven earlier in this session (${how}) and no gap was seen since. The self-check of the previous restart is not due yet (${c.detail}), so it is kept and runs at a later restart over both restarts`,
      };
    }
  }
  if (c.state === 'gap') {
    noteGap(ctx, c.detail);
    return fullWindow('the self-check of the earlier restart found a bridge gap, so fast mode is off for the rest of the session');
  }
  if (c.state === 'pass') return { fast: true, tentative: false, reason: `the self-check of the earlier restart passed: ${c.detail}${s.canaryProven ? `. Canary proof: ${canary.detail}` : ''}` };
  return noProof(`the self-check of the earlier restart was not conclusive: ${c.detail}`);
}

/** Resources that depend on `res` or that it depends on, lower case. Undefined when the index cannot say. */
export async function relatedResources(ctx: AppContext, res: string, m: ManifestSummary): Promise<Set<string> | undefined> {
  try {
    const out = new Set<string>();
    const me = res.toLowerCase();
    for (const d of m.dependencies) {
      const n = d.trim().toLowerCase();
      if (/^[\w.-]+$/.test(n) && n !== me) out.add(n);
    }
    for (const r of await ctx.resources.list()) {
      const n = r.name.toLowerCase();
      if (n !== me && r.manifest.dependencies.some((d) => d.trim().toLowerCase() === me)) out.add(n);
    }
    return out;
  } catch {
    return undefined;
  }
}

function quietEnded(w: { endedBy: WindowInfo['endedBy']; quietMs: number }, q: { lastExtendAfterStartMs?: number }): string {
  const last = q.lastExtendAfterStartMs === undefined ? 'no extending line after the start signal' : `last extending line ${secs(q.lastExtendAfterStartMs)} after the start signal`;
  if (w.endedBy === 'quiet') return `ended quiet: ${secs(w.quietMs)} without an extending line (${last})`;
  if (w.endedBy === 'cap') return `ended at the cap: extending lines kept coming (${last})`;
  if (w.endedBy === 'barrier') return `ended by the flush barrier: ${secs(w.quietMs)} without an extending line and both copies of the mark were in fxserver.log (${last})`;
  return `ended by ${w.endedBy} (${last})`;
}

const secs = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/** How the wait for node's STDERR lines ended, in words for the result. Never says barrier unless a live mark was confirmed. */
function flushBarrierOutcome(watch: RestartWatch, on: boolean, why: string, stop: StopReason, signalAt: number | undefined, fixed: string): NonNullable<WindowInfo['flushBarrier']> {
  const after = (t: number | undefined): string => (t !== undefined && signalAt !== undefined ? secs(t - signalAt) : 'n/a');
  if (!on) return { state: 'off', detail: `off (${why}). The fixed rule applied: the window stayed open at least ${fixed} after the start` };
  const c = watch.markCopiesAt;
  if (stop === 'barrier') {
    return {
      state: 'confirmed',
      detail: `confirmed. The mark was sent ${after(c.sentAt)} after the start and its stderr copy (${after(c.stderr)}) and stdout copy (${after(c.stdout)}) were whole lines of fxserver.log, so STDERR lines written before the mark were in the file. ${watch.marksSent} mark(s) sent, ${watch.marksStale} made stale by later lines`,
    };
  }
  const how = watch.barrierFailure ?? (watch.marksSent === 0 ? 'no mark was needed or sent before the window ended' : 'the copies of the mark did not all reach fxserver.log in time, or a later line made the mark stale');
  return { state: 'fixed-rule', detail: `not confirmed (${how}). The window ended by the fixed rule (${stop}), not by the barrier. ${watch.marksSent} mark(s) sent, ${watch.marksStale} made stale` };
}

function windowSentence(w: WindowInfo, hung: boolean): string {
  const base =
    w.mode === 'fast'
      ? `Log window: SHORT, ${secs(w.quietMs)} quiet after the bridge start signal and file copies of bridge lines ignored, watched ${secs(w.watchedAfterStartMs)} after the start. Errors that come later (Wait threads, database or framework init) were not watched by this verdict, pass thorough true for the full window.`
      : `Log window: full, ${secs(w.quietMs)} quiet after the start signal (covers the 5 s fxserver.log flush), watched ${secs(w.watchedAfterStartMs)} after the start.`;
  const why = ` Mode reason: ${w.reason}.`;
  let end = '';
  if (w.endedBy === 'early-fail') end = ` Stopped early because the verdict was already FAIL (${secs(EARLY_FAIL_GRACE_MS)} grace for the traceback), so later lines were not watched.`;
  else if (hung) end = ' Stopped early because the start looks hung.';
  return `${base}${why}${end} Errors that arrive after this result are listed at the top of the next verifying tool result.`;
}

export async function restartAndVerify(ctx: AppContext, args: RestartArgs): Promise<RestartResult> {
  // The F8 socket must not attach while resources restart (the console is busy). Held until the result is built, which
  // with deferWindow is when the log window behind an early result has ended.
  const release = ctx.devconGate?.hold() ?? (() => undefined);
  let kept = false;
  try {
    const r = await restartAndVerifyInner(ctx, args);
    const pending = pendingWindows.get(r);
    if (pending) {
      kept = true;
      void pending.done.then(release, release);
    }
    return r;
  } finally {
    if (!kept) release();
  }
}

/** A hub of its own for the part of a window that runs in the background, so its reads never take twin matches from other readers. */
function windowHub(ctx: AppContext): Pick<EventHub, 'read'> {
  if (!ctx.serverLog) return ctx.hub;
  return new EventHub({
    serverLog: ctx.serverLog,
    clientLog: ctx.clientLog,
    devcon: ctx.devcon,
    ...(ctx.config.bridgeToken ? { bridge: ctx.bridge } : {}),
  });
}

/** After a lost ensure reply: how long to wait before the first question to the bridge, and between questions. */
const LOST_PROBE_MS = 2000;
/**
 * This many probes in a row that show no stop, no start and no start or stop under way end the wait early with TIMEOUT
 * (about 4 s after the lost reply instead of the full timeout). The verdict is the same TIMEOUT, only sooner: an ensure
 * that runs is visible in the ring within a fraction of a second (its "Stopping" or "Starting" line).
 */
export const LOST_NEVER_RAN_PROBES = 2;

/** True when the bridge answered and shows nothing of the command: no stop, no start, no start or stop under way. */
export function lostShowsNothing(p: LostEnsureProbe): boolean {
  return p.asked && !p.stopSeen && !p.startSeen && p.state !== 'starting' && p.state !== 'stopping';
}

/** What the bridge ring and the resource state say about an ensure whose reply was lost. */
export interface LostEnsureProbe {
  /** The bridge answered both questions (ring since the mark, resource state). */
  asked: boolean;
  /** A stop line of the resource is in the ring after the mark: the command ran. */
  stopSeen: boolean;
  /** A start line (Starting or Started) of the resource is in the ring after the mark. */
  startSeen: boolean;
  /** The resource state the bridge reports. */
  state?: string;
  /** The lifecycle lines found, as events of the bridge channel. */
  events: HubEvent[];
}

/**
 * The RCON reply to an ensure was lost. The command is never sent again. Ask the bridge instead: its ring after the mark
 * holds the lifecycle lines of the resource if the command ran, and its resource state says whether a start is under way.
 */
export async function probeLostEnsure(ctx: AppContext, res: string, sinceSeq: number | undefined): Promise<LostEnsureProbe> {
  const out: LostEnsureProbe = { asked: false, stopSeen: false, startSeen: false, events: [] };
  if (!ctx.config.bridgeToken || sinceSeq === undefined || sinceSeq <= 0) return out;
  const name = res.replace(/[.]/g, '\\.');
  const life = new RegExp(`^(Starting|Started|Stopping|Stopped) resource ${name}(?![\\w-])`, 'i');
  try {
    const r = await ctx.bridge.readSince(sinceSeq, { limit: 1000 });
    for (const e of r.events) {
      if ((e.channel ?? '').trim().toLowerCase() !== 'resources' || !life.test(e.text)) continue;
      out.events.push({ ...e, via: 'bridge' });
      if (/^Stop/i.test(e.text)) out.stopSeen = true;
      else out.startSeen = true;
    }
    out.state = await bridgeResourceState(ctx, res);
    out.asked = out.state !== undefined;
  } catch {
    out.asked = false;
  }
  return out;
}

/** The TIMEOUT sentence for an ensure whose reply was lost, from what the bridge said. */
export function lostEnsureSentence(res: string, timeoutMs: number, p: LostEnsureProbe | undefined): string {
  const head = `no "Started resource ${res}" within ${timeoutMs} ms and the RCON reply to the ensure was lost. The command was not sent again.`;
  if (!p || !p.asked) {
    return `${head} The bridge could not be asked whether it ran (no bridge, or no ring position), so it is unknown. Check status and read_server_log before you call restart_and_verify again.`;
  }
  if (p.startSeen || p.stopSeen) {
    return `${head} The bridge ring shows ${p.stopSeen ? 'a stop' : 'a start'} of ${res} after the mark, so the command DID run (resource state "${p.state}"). The start did not finish in time: check read_server_log.`;
  }
  if (p.state === 'starting' || p.state === 'stopping') {
    return `${head} The bridge reports the resource as "${p.state}", so the command ran and the start is still under way. Check read_server_log.`;
  }
  return (
    `${head} The bridge ring shows no stop and no start of ${res} after the mark and the resource state is "${p.state}", so the command most likely never ran ` +
    '(the server RCON limit of 5 quick commands is shared by every RCON client, another MCP process or txAdmin may have used it up, or a packet was lost). Call restart_and_verify again.'
  );
}

async function restartAndVerifyInner(ctx: AppContext, args: RestartArgs): Promise<RestartResult> {
  const t0 = Date.now();
  const res = args.resource.trim();
  if (!/^[\w.-]+$/.test(res)) throw new FivemMcpError('BAD_ARGS', `invalid resource name "${args.resource}"`);
  await guardCommandCtx(ctx, `ensure ${res}`, args.force ?? false);

  const timeoutMs = args.timeoutMs ?? 20000;
  const settleMs = args.settleMs ?? ctx.config.settleMs;
  const pollMs = args.pollMs ?? 500;
  const notes: string[] = [];
  const session = sessionOf(ctx);
  const label = `${currentTool() ?? 'restart_and_verify'} ${res}`;

  // The canary proof starts now, before anything else: it needs a few seconds to reach fxserver.log, and the earlier it
  // is printed the more likely it proves the bridge channel before this restart's fast window ends.
  startCanary(ctx);

  const found = await ctx.resources.find(res);
  const info = found.primary ?? found.all[0];
  if (!info) {
    throw new FivemMcpError('RESOURCE_NOT_FOUND', `resource "${res}" not found under ${ctx.config.resourcesDir}`);
  }
  if (found.duplicateWarning) notes.push(found.duplicateWarning);
  if (!info.loadable) notes.push(`only a non-loadable copy exists (${info.dir}): FXServer will not find it`);
  // The index caches manifests from its scan. Re-read this one when it changed, so a new server JS file or client script
  // added in this session picks the right window and client expectation.
  const manifest = await currentManifest(ctx.resources, info);

  // The precheck runs its independent parts together: the Lua syntax check, the window choice (which needs the bridge
  // ping), the bridge ping itself, the related resources and the folder shape. The log mark is taken after all of them.
  const pingP: Promise<BridgePingResponse | undefined> = ctx.config.bridgeToken ? ctx.bridge.ping().catch(() => undefined) : Promise.resolve(undefined);
  const luaP = (async () => {
    // (a) Lua pre-check: a certain syntax error in a file the manifest loads means FXServer would fail too, so do not
    // restart. Errors in files the manifest does not load (old copies, examples) are only noted.
    const files = await listLuaFiles(info.dir);
    const checks = await checkLuaFiles(files);
    return { files, diags: checks.flatMap((c) => c.diagnostics) };
  })();
  const serverJs = hasServerJs(manifest);
  const barrierP = serverJs ? pingP.then((p) => flushBarrierState(ctx, p)) : Promise.resolve(undefined);
  const [lua, ping, chosen, related, shape, barrierState, missing] = await Promise.all([
    luaP,
    pingP,
    chooseWindow(ctx, args, pingP),
    relatedResources(ctx, res, manifest),
    folderShape(info.dir),
    barrierP,
    missingManifestScripts(info.dir, manifest),
  ]);
  const { files, diags } = lua;
  const loads = manifestScriptMatcher(manifest);
  const preErrors: Issue[] = [];
  let unloadedErrors = 0;
  for (const d of diags) {
    if (d.severity !== 'error') continue;
    const rel = relative(info.dir, d.file).replace(/\\/g, '/');
    if (loads && !loads(rel)) {
      unloadedErrors++;
      if (unloadedErrors <= 5) notes.push(`lua_check error in ${rel}:${d.line} (not loaded by the manifest, ignored): ${d.message}`);
      continue;
    }
    preErrors.push({ source: 'lua_check', level: 'error', text: d.message, resource: res, file: `@${res}/${rel}`, line: d.line });
  }
  if (missing.length > 0) {
    notes.push(
      `${missing.length} script file(s) named by the manifest do not exist, so FXServer starts ${res} without them and their code never runs: ` +
        `${missing.slice(0, 5).map((m) => `${m.kind} ${m.path}`).join(', ')}${missing.length > 5 ? ', ...' : ''}`,
    );
  }
  // Not an error: FXServer only warns and real resources (escrow copies, trimmed locales) list absent files on purpose.
  // But the code in them never loads, so every result names them in its head line.
  const precheck: RestartResult['precheck'] = {
    files: files.length,
    errors: preErrors,
    warnings: diags.length - preErrors.length,
    ...(missing.length > 0 ? { missingScripts: missing.slice(0, 10).map((m) => `${m.kind} ${m.path}`), missingTotal: missing.length } : {}),
  };
  const clientCode = hasClientCode(manifest);
  const baseResult = {
    resource: res,
    resourceDir: info.dir,
    precheck,
    warnings: [] as Issue[],
    unrelated: [] as Issue[],
    notes,
  };
  if (preErrors.length > 0) {
    await locate(ctx, preErrors);
    const mark = await ctx.hub.markToken();
    const elapsed = Date.now() - t0;
    return {
      ...baseResult,
      status: 'FAIL',
      started: false,
      errors: preErrors,
      channels: { server: false, client: ctx.hub.devconConnected(), clientVia: ctx.hub.devconConnected() ? 'devcon' : 'none', bridge: false },
      coverage: 'Not restarted: Lua syntax errors found by lua_check. Fix them and call restart_and_verify again.',
      phaseMs: { precheck: elapsed, refresh: 0, ensure: 0, startSignal: 0, quiet: 0, analyse: 0 },
      window: { mode: 'full', quietMs: 0, capMs: 0, watchedAfterStartMs: 0, endedBy: 'precheck', reason: 'nothing was restarted, so no log window was watched' },
      serverOnly: clientCode,
      cursor: mark,
      elapsedMs: elapsed,
    };
  }

  const barrier = serverJs && barrierState?.on === true;
  if (serverJs) {
    const lag = secs(settleMs + JS_STDERR_LAG_MS);
    const base = 'server JS: node writes unhandled promise rejections only to STDERR, which reaches fxserver.log up to 5 s late and never the bridge';
    notes.push(
      barrier
        ? `${base}. The flush barrier is on (${barrierState!.why}): after the quiet period the bridge writes a mark to stderr and stdout and the window ends when both copies are in fxserver.log, at the latest at the fixed ${lag} after the start`
        : `${base}, so the quiet stop waits at least ${lag} after the start${barrierState ? ` (flush barrier off: ${barrierState.why})` : ''}`,
    );
  }
  if (chosen.fast && serverJs && !barrier) {
    chosen.fast = false;
    chosen.tentative = false;
    chosen.reason =
      'the resource has server JS files, and node prints unhandled promise rejections and its warnings only to STDERR, which reaches fxserver.log but never the bridge, so the full window is used';
  }
  // With a player in game, a resource with client scripts or a NUI page must also start on the client.
  const expectClient = clientStartExpected(manifest, ping);
  const tPrecheckEnd = Date.now();

  // (b) Mark, (c) restart. The mark comes after the whole precheck and before the first command.
  let cursor: Cursor = await ctx.hub.mark();
  // An earlier restart of this resource that ended moments ago may not be in fxserver.log yet (txAdmin flushes about
  // every 5 s). Its lines would come after this mark and look like this start. Read on from where that restart
  // stopped instead, and skip its blocks by their end lines.
  const resKey = res.toLowerCase();
  const track = session.fileBlocks.get(resKey);
  let skipFileEnds = 0;
  if (track && track.pending > 0 && Date.now() - track.at < FILE_TRACK_MS && cursor.server && track.server.path === cursor.server.path && track.server.id === cursor.server.id && track.server.offset <= cursor.server.offset) {
    cursor = { ...cursor, server: { ...track.server } };
    skipFileEnds = track.pending;
  }
  const markCursor: Cursor = { ...cursor };
  const collected: HubEvent[] = [];
  // refresh rescans every resource folder and costs one of the 5 quick RCON commands. Script edits need no refresh, only
  // a changed manifest or a changed file list does, so it is skipped when neither changed since this process refreshed.
  const shapes = refreshedShapes(ctx);
  if (shape === undefined || shapes.get(resKey) !== shape) {
    await runConsole(ctx, 'refresh', 500, true);
    if (shape !== undefined) shapes.set(resKey, shape);
  } else {
    notes.push('refresh skipped: the manifest and the file list of the resource are the same as at the last refresh in this session');
  }
  const tRefreshEnd = Date.now();
  const ensure = await runConsole(ctx, `ensure ${res}`, 1500, true);
  const tEnsureEnd = Date.now();
  if (ensure.fallbackReason) notes.push(`the ensure went through the bridge: ${ensure.fallbackReason}`);
  if (ensure.note) notes.push(ensure.note);
  collected.push(...consoleEvents(ensure.output, ensure.via));

  // (d) Wait for the start signal, then settle until the quiet rule says stop.
  const watch = new RestartWatch({
    resource: res,
    t0,
    timeoutMs,
    settleMs,
    fast: chosen.fast,
    // Every fast stop checks its proof once more at the stop moment (same bridge boot id, no gap): a proof from the
    // precheck may belong to a bridge that restarted while this window ran.
    tentative: chosen.fast,
    isMine: (e) => concerns(e, res),
    ...(related ? { related } : {}),
    expectClient,
    ...(serverJs ? { minWatchMs: settleMs + JS_STDERR_LAG_MS, ...(barrier ? { barrier: true } : {}) } : {}),
    ...(args.hungStartMs !== undefined ? { hungStartMs: args.hungStartMs } : {}),
    ...(skipFileEnds > 0 ? { skipFileEnds } : {}),
  });
  const channels: RestartResult['channels'] = { server: false, client: false, clientVia: 'none', bridge: false };
  let bridgeLive = false;
  let bridgeDropped = 0;
  let stop: StopReason = 'quiet';
  let hungStart = false;
  let proofNote: string | undefined;
  let loopHub: Pick<EventHub, 'read'> = ctx.hub;
  watch.feed(collected, Date.now());
  // The ensure got no reply (RCON timeout, or the bridge did not answer): it is never re-sent, the bridge ring is asked.
  const lostReply = ensure.output === '' && ensure.note !== undefined;
  let nextLostProbeAt = tEnsureEnd + LOST_PROBE_MS;
  let lostProbe: LostEnsureProbe | undefined;
  let lostAdopted = false;
  let lostNothing = 0;

  // The canary poll stands still while a watch runs: the watch confirms the proof itself at the fast end.
  session.watching++;
  let watching = true;
  const endWatching = (): void => {
    if (!watching) return;
    watching = false;
    session.watching = Math.max(0, session.watching - 1);
  };
  // With more steps coming, the restart may end as soon as the start is confirmed and nothing went wrong so far.
  const wantDefer = args.deferWindow === true && args.runTests !== true;
  const canDefer = (): boolean => {
    const at = watch.startedAt;
    if (at === undefined) return false;
    if (watch.failedAt !== undefined || watch.certainFailAt !== undefined || watch.firstErrorAt !== undefined || watch.earlyError !== undefined) return false;
    if (Date.now() - at < EARLY_FAIL_GRACE_MS) return false;
    if (expectClient && watch.clientStartedAt === undefined) return false;
    return collected.length < MAX_COLLECTED;
  };

  const runLoop = async (allowDefer: boolean): Promise<'deferred' | 'ended'> => {
    for (;;) {
      const r = await loopHub.read(cursor, { limit: 1000, bridgeConsole: 'include', dedupServer: false, ...(barrier ? { keepFlush: true } : {}) });
      cursor = r.cursor;
      channels.server ||= r.channels.server;
      channels.bridge ||= r.channels.bridge;
      bridgeLive = r.channels.bridge;
      bridgeDropped += r.bridgeDropped ?? 0;
      if ((r.bridgeDropped ?? 0) > 0) watch.noteOverflow();
      channels.clientVia = r.channels.client;
      channels.client = r.channels.client === 'devcon' || r.channels.client === 'file';
      if (r.events.length > 0) {
        // With the barrier the lines of its marks are read too: they are noted and never become events of the window.
        const evs = barrier ? watch.feedRead(r.events, ctx.config.bridgeResourceName, Date.now()) : r.events;
        collected.push(...evs);
        if (!barrier) watch.feed(evs, Date.now());
      }
      const step = watch.check(Date.now(), {
        hasMore: r.hasMore,
        bridgeLive,
        anyServerChannel: channels.server || channels.bridge,
        flooded: collected.length >= MAX_COLLECTED,
      });
      if (step.stop === 'flood') {
        notes.push(`log flooded (${collected.length} events read): stopped reading early, later lines were not checked`);
        stop = 'flood';
        return 'ended';
      }
      if (step.stop === 'no-channel') {
        notes.push('no server log file and no bridge: the start can only be seen in the RCON output');
        stop = 'no-channel';
        return 'ended';
      }
      if (step.stop) {
        stop = step.stop;
        return 'ended';
      }
      if (step.sendMark) {
        // The quiet period is over, the fixed minimum watch is not: ask the bridge for a mark. From now on every line that
        // extends the window makes it stale. A failed call gives the barrier up and the fixed rule goes on.
        const nonce = newFlushNonce();
        watch.markSent(nonce, Date.now());
        try {
          const sent = await ctx.bridge.flushMark({ nonce });
          if (sent.stderr !== true) watch.markFailed('the bridge wrote no stderr copy of the mark (its node part is not running)');
        } catch (e) {
          watch.markFailed(`the bridge refused the mark: ${(e as Error).message.slice(0, 120)}`);
        }
        continue;
      }
      if (step.checkProof) {
        // The fast rule would stop now, but its canary proof was still tentative: only a proven channel may stop here.
        // A window that started proven is checked too: the proof must still belong to the bridge that runs now.
        const proof = fastProven(ctx) ? undefined : await confirmCanary(ctx);
        const fresh = (proof === undefined || proof.state === 'proven') && (await fastProvenFresh(ctx));
        if (fresh && bridgeDropped === 0) watch.confirmFast();
        else {
          watch.downgrade();
          proofNote = proof?.detail ?? (fresh ? 'the bridge lost events in this window' : 'the proof no longer belongs to the running bridge (it restarted, or it could not be asked)');
        }
        continue;
      }
      if (step.checkHung) {
        const hung = watch.resolveHung(await bridgeResourceState(ctx, res), Date.now());
        if (hung) {
          stop = hung;
          hungStart = true;
          return 'ended';
        }
      }
      if (lostReply && watch.startedAt === undefined && watch.failedAt === undefined && Date.now() >= nextLostProbeAt) {
        nextLostProbeAt = Date.now() + LOST_PROBE_MS;
        const p = await probeLostEnsure(ctx, res, markCursor.bridge);
        lostProbe = p;
        if (p.startSeen && !lostAdopted) {
          // A start of the new instance after the mark is a trusted start: the watch goes on as normal from it.
          lostAdopted = true;
          watch.feed(p.events, Date.now());
          notes.push(`the RCON reply to the ensure was lost, but the bridge ring shows a start of ${res} after the mark, so the command ran and was not sent again`);
          continue;
        }
        lostNothing = lostShowsNothing(p) && watch.startingAt === undefined && !collected.some((e) => concerns(e, res)) ? lostNothing + 1 : 0;
        if (lostNothing >= LOST_NEVER_RAN_PROBES) {
          notes.push(`the wait ended early: ${lostNothing} bridge probes ${LOST_PROBE_MS / 1000} s apart showed no stop and no start of ${res} after the lost reply`);
          stop = 'timeout';
          return 'ended';
        }
      }
      if (allowDefer && !r.hasMore && bridgeLive && bridgeDropped === 0 && canDefer()) return 'deferred';
      if (r.hasMore) continue;
      // Sleep to the next poll, or to the nearest moment a stop could become true, whichever comes first. The read
      // after the wake-up always runs before the next decision.
      const now = Date.now();
      const dl = watch.nextDeadline(now, bridgeLive);
      await sleep(dl === undefined ? pollMs : Math.max(10, Math.min(pollMs, dl - now)));
    }
  };

  let early: 'deferred' | 'ended';
  try {
    early = await runLoop(wantDefer);
  } catch (e) {
    endWatching();
    throw e;
  }
  if (early === 'ended') endWatching();

  const finish = async (): Promise<RestartResult> => {
    const tLoopEnd = Date.now();
    const params = watch.windowParams(bridgeLive);
    const signalAt = watch.from;

    // A start seen only in fxserver.log counts when the bridge confirms the resource is started, or when the bridge
    // cannot be asked at all (then a note says the signal is unconfirmed).
    let startedAt = watch.startedAt;
    let startSignal = watch.startSignal;
    const failedAt = watch.failedAt;
    if (startedAt === undefined && watch.fileStartedAt !== undefined) {
      const state = await bridgeResourceState(ctx, res);
      if (state === 'started') {
        startedAt = watch.fileStartedAt;
        startSignal = 'fxserver.log (confirmed by the bridge)';
      } else if (state === undefined) {
        startedAt = watch.fileStartedAt;
        startSignal = 'fxserver.log';
        notes.push('start seen in fxserver.log only and the bridge could not confirm it (log lines can be forged by scripts that print player text)');
      } else {
        notes.push(`fxserver.log has a "Started resource ${res}" line, but the bridge reports the resource as "${state}": the line was not treated as a start signal`);
      }
    }

    // Lines txAdmin flushed after our mark but printed before the restart belong to the previous run. The file keeps print
    // order, so every file line before this start's own first lifecycle line is older, and when that line is not in the
    // file yet, none of the file lines read so far belong to this start (live: a quick restart after a failed one got
    // FAIL from the failed run's error, and a false bridge gap).
    const firstMark = ownFileStart(collected, res, skipFileEnds);
    const fileCut = collected.filter((e, idx) => e.via !== 'fxserver.log' || (firstMark >= 0 && idx >= firstMark));
    const droppedFile = collected.filter((e, idx) => e.via === 'fxserver.log' && (firstMark < 0 || idx < firstMark) && e.level !== 'info' && concerns(e, res)).length;
    if (skipFileEnds > 0 || droppedFile > 0) {
      notes.push(
        skipFileEnds === 0
          ? `${droppedFile} warning or error line(s) of ${res} reached fxserver.log after this restart began but were printed before it (the file keeps print order), so they were not counted for this start`
          : `${skipFileEnds} earlier restart(s) of ${res} had not reached fxserver.log yet when this one began, so the file was read on from where the last one stopped and their lines were skipped` +
            (droppedFile > 0 ? ` (${droppedFile} warning or error line(s) of ${res} in them were not counted for this start)` : ''),
      );
    }
    // How many restarts of this resource fxserver.log has still to show: the next restart skips them.
    const endsSeen = collected.filter((e) => e.via === 'fxserver.log' && endMarkerRe(res).test(e.text)).length;
    const pendingAfter = Math.max(0, skipFileEnds + 1 - endsSeen);
    if (cursor.server) session.fileBlocks.set(resKey, { server: { ...cursor.server }, pending: pendingAfter, at: Date.now() });
    // Errors the old instance raised while it stopped (its onResourceStop handlers) are not errors of this start.
    const { current: relevantWindow, old: oldEvents } = splitOldInstance(fileCut, res);
    let oldInstanceErrors: Issue[] = [];
    if (oldEvents.length > 0) {
      oldInstanceErrors = (await analyzeWindow(ctx, oldEvents, { resource: res })).errors.slice(0, 5);
      if (oldInstanceErrors.length > 0) {
        notes.push(
          `${oldInstanceErrors.length} error(s) of the OLD instance of ${res} came while it was stopped (an onResourceStop handler or a thread of the old code, see oldInstanceErrors). ` +
            'They do not count for this start. If the code that raised them still exists it will fail again on the next stop.',
        );
      }
    }

    // (e) Split by resource and resolve locations.
    const { errors, warnings, unrelated, omitted, totals } = await analyzeWindow(ctx, relevantWindow, { resource: res, claimStderr: serverJs });
    if ((totals.claimedStderr ?? 0) > 0) {
      notes.push(
        `${totals.claimedStderr} node STDERR line(s) name no resource (a DeprecationWarning, or a rejection with a value that is not an Error). ` +
          `They came while ${res}, which has server JS, was starting, so they are counted as its own. If another server JS resource printed them, restart again to check.`,
      );
    }

    // (f) Verdict.
    let status: RestartResult['status'] = failedAt !== undefined || errors.length > 0 ? 'FAIL' : startedAt !== undefined ? 'PASS' : 'TIMEOUT';
    if (stop === 'early-fail' && status !== 'FAIL') {
      // The early exit saw a certain error that the final analysis dropped: keep the verdict FAIL and show that error.
      status = 'FAIL';
      if (watch.earlyError) errors.push(toIssue(watch.earlyError));
    }
    if (status === 'TIMEOUT') {
      if (hungStart && watch.startingAt !== undefined) {
        notes.push(
          `hung start: the bridge reported "Starting resource ${res}" ${secs(tLoopEnd - watch.startingAt)} ago, neither "Started resource" nor an error followed, ` +
            `and the bridge still reports the resource as "starting". Its top-level code is probably blocked or waiting (a wait without end, a call that never returns). ` +
            `Check the server console with read_server_log, fix the code and restart again. The normal timeout of ${timeoutMs} ms was not waited out.`,
        );
      } else if (lostReply && watch.startingAt === undefined) {
        // Live: with two MCP processes sending RCON at once, the server dropped the ensure (its RCON rate limit) and the
        // result said only that the resource did not start. Say what the bridge ring showed, one last time at the end.
        lostProbe = await probeLostEnsure(ctx, res, markCursor.bridge);
        notes.push(lostEnsureSentence(res, Math.min(timeoutMs, tLoopEnd - t0), lostProbe));
      } else {
        notes.push(`no "Started resource ${res}" within ${timeoutMs} ms. Check the server console with read_server_log.`);
      }
    }
    let overflowCovered = false;
    if (bridgeDropped > 0) {
      dropProof(ctx); // an overflow is a recorded gap: no other process may reuse the cached proof
      // The lost bridge lines also reach fxserver.log. They are covered only when the file was read and watched long enough
      // after the start for its flush (the full window); the fast window never waits for the file.
      overflowCovered = channels.server && params.mode === 'full' && signalAt !== undefined && tLoopEnd - signalAt >= FILE_FLUSH_MS;
      notes.push(
        overflowCovered
          ? `bridge event buffer overflow: ${bridgeDropped} event(s) were lost before they were read. fxserver.log was watched for ${secs(tLoopEnd - signalAt!)} after the start, so its copies of those lines were checked.`
          : `bridge event buffer overflow: ${bridgeDropped} event(s) were lost before they were read and fxserver.log could not cover them, so errors in them were not seen. Read fxserver.log with read_server_log, or restart again with thorough true.`,
      );
      if (status === 'PASS' && !overflowCovered) status = 'INCOMPLETE';
    }
    // A player is in game and the resource has client parts, but the client never said it started the new instance.
    const clientUnconfirmed = expectClient && startedAt !== undefined && watch.clientStartedAt === undefined;
    if (clientUnconfirmed) {
      notes.push(
        `the client never reported starting ${res} (no "client Started resource" event from the bridge and no "Creating script environments for ${res}" line in the client log ` +
          `within ${secs(tLoopEnd - (signalAt ?? tLoopEnd))} of the start), so its client scripts were not verified. The game may keep running an old copy: check GetResourceState on the client, or rejoin.`,
      );
      if (status === 'PASS') status = 'INCOMPLETE';
    }

    // Self-check inside this window: a warning or error that fxserver.log has and the bridge never delivered.
    if (channels.bridge && bridgeDropped === 0) {
      const parity = compareParity(relevantWindow, res);
      if (parity.gap.length > 0) {
        noteGap(ctx, describeGap(parity.gap));
      }
    }

    // A live client channel does not mean client scripts ran: the game can sit in the main menu.
    if (channels.client) {
      try {
        channels.playerInGame = (await ctx.bridge.ping()).players.length > 0;
      } catch {
        channels.playerInGame = null;
      }
    }
    const clientCovered = channels.client && channels.playerInGame === true && !clientUnconfirmed;

    let tests: RestartResult['tests'];
    const tTestsStart = Date.now();
    if (args.runTests && status === 'PASS') {
      try {
        tests = await ctx.bridge.test({ resource: res, side: clientCovered ? 'both' : 'server' });
        if (tests.status === 'FAIL') status = 'FAIL';
        if (tests.status === 'NO_TESTS') notes.push(`no tests registered; see run_test for the MCPTest convention`);
      } catch (e) {
        tests = { error: explainError(e, ctx.config) };
      }
    }
    const testsMs = args.runTests ? Date.now() - tTestsStart : undefined;

    let coverage: string;
    if (clientCovered) {
      coverage = `Server and client (${channels.clientVia === 'devcon' ? 'F8 via devcon' : 'client log file'}, player in game) were watched.`;
    } else if (clientUnconfirmed) {
      coverage = `A player is in game, but the client never reported starting ${res}: this result covers the SERVER side only (status INCOMPLETE when nothing failed).`;
    } else if (channels.client && channels.playerInGame === false) {
      coverage =
        'Client log found but no player is in game (main menu or loading?): client scripts did not run, so this result ' +
        'covers the SERVER side only. Join the server and run restart_and_verify again to verify client scripts.';
    } else if (channels.client) {
      coverage =
        'Server and client console were watched, but whether a player is in game could not be checked (bridge unavailable): ' +
        'client scripts may not have run.';
    } else {
      coverage =
        'No client log and no F8 console: this result covers the SERVER side only. ' +
        'Use launch_client, join, and run restart_and_verify again to verify client scripts.';
    }
    const watchedAfterStartMs = signalAt !== undefined ? tLoopEnd - signalAt : 0;
    // When fast mode was allowed but could not run (no trusted start or the bridge went silent) the full window applies.
    let reason = chosen.reason;
    if (chosen.tentative && watch.downgraded) {
      reason = `${chosen.reason}. At the end of the fast window the canary proof was still missing (${proofNote ?? 'not confirmed'}), so the full window was used`;
    } else if (chosen.tentative && chosen.fast && params.mode === 'fast') {
      reason = `${chosen.reason}. The canary proof was confirmed before the fast window ended, so the fast window stood`;
    } else if (!chosen.tentative && watch.downgraded) {
      reason = `${chosen.reason}. At the end of the fast window the proof was checked once more and did not hold (${proofNote ?? 'not confirmed'}), so the full window was used`;
    } else if (chosen.fast && params.mode === 'full') {
      reason = `${chosen.reason}, but the bridge start signal or the bridge channel was missing in this run, so the full window was used`;
    }
    const window: WindowInfo = { mode: params.mode, quietMs: params.quietMs, capMs: params.capMs, watchedAfterStartMs, endedBy: stop, reason };
    if (serverJs) {
      const fb = flushBarrierOutcome(watch, barrierState?.on === true, barrierState?.why ?? 'not checked', stop, signalAt, secs(settleMs + JS_STDERR_LAG_MS));
      window.flushBarrier = fb;
      // With the barrier off, the note above already says why and that the fixed rule applied: not said twice.
      if (fb.state !== 'off') notes.push(`server JS flush barrier: ${fb.detail}`);
    }
    const qs = watch.quietSummary();
    window.quiet = {
      extendedBy: { own: qs.counts.own, unattributed: qs.counts.unattributed, related: qs.counts.related, otherFirst: qs.counts.otherFirst },
      ignoredLines: qs.counts.ignored,
      ...(qs.lastExtendAfterStartMs !== undefined ? { lastExtendAfterStartMs: qs.lastExtendAfterStartMs } : {}),
      relatedKnown: qs.relatedKnown,
      ended: quietEnded(window, qs),
    };
    coverage = `${coverage} ${windowSentence(window, hungStart)} ${watch.quietSentence(params.mode)} Window ${window.quiet.ended}.`;
    if (early === 'deferred') coverage += ' The log window ran alongside the next steps of the scenario and was judged before its verdict.';
    if (session.bridgeGap) coverage += ' A bridge gap was flagged in this session (see bridgeGap): fast mode is off.';
    if (bridgeDropped > 0) {
      coverage += overflowCovered
        ? ` The bridge lost ${bridgeDropped} event(s) to its buffer overflow, fxserver.log covered them.`
        : ` The bridge lost ${bridgeDropped} event(s) to its buffer overflow and fxserver.log did not cover them, so errors may be missing (status INCOMPLETE when nothing else failed).`;
    }
    if (omitted.errors > 0 || omitted.warnings > 0) {
      notes.push(`${omitted.errors} more error(s) and ${omitted.warnings} more warning(s) omitted; use read_server_log with resource="${res}"`);
    }

    // Late errors: whatever reaches the logs after this point is shown by the next verifying tool.
    recordVerdict(ctx, { resource: res, label, verdict: status, cursor, events: collected, fileLifeSeen: firstMark >= 0, skipFileEnds: Math.max(0, skipFileEnds - endsSeen) });
    if (channels.bridge) notePendingCheck(ctx, { resource: res, mark: markCursor, endedAt: Date.now(), label, ...(skipFileEnds > 0 ? { skipEnds: skipFileEnds } : {}) });
    else session.pending = undefined;
    session.restarts++;

    const tEnd = Date.now();
    const phaseMs: PhaseMs = {
      precheck: tPrecheckEnd - t0,
      refresh: tRefreshEnd - tPrecheckEnd,
      ensure: tEnsureEnd - tRefreshEnd,
      startSignal: Math.max(0, (signalAt ?? tLoopEnd) - tEnsureEnd),
      quiet: signalAt !== undefined ? tLoopEnd - signalAt : 0,
      analyse: tEnd - tLoopEnd,
      ...(testsMs !== undefined ? { tests: testsMs } : {}),
    };

    return {
      ...baseResult,
      status,
      started: startedAt !== undefined,
      ...(startSignal ? { startSignal } : {}),
      restartVia: ensure.via,
      ...(ensure.output ? { commandOutput: ensure.output.slice(0, 2000) } : {}),
      errors,
      warnings,
      unrelated,
      ...(omitted.errors > 0 || omitted.warnings > 0 ? { omitted } : {}),
      ...(tests ? { tests } : {}),
      channels,
      coverage,
      phaseMs,
      window,
      ...(hungStart ? { hungStart: true } : {}),
      ...(expectClient ? { clientStart: watch.clientStartSignal ?? 'not seen' } : {}),
      serverOnly: clientCode && watch.clientStartedAt === undefined,
      ...(oldInstanceErrors.length > 0 ? { oldInstanceErrors } : {}),
      ...(session.bridgeGap ? { bridgeGap: session.bridgeGap } : {}),
      ...(bridgeDropped > 0 ? { bridgeRingOverflow: bridgeDropped } : {}),
      cursor: encodeCursor(cursor),
      elapsedMs: tEnd - t0,
    };
  };

  if (early === 'ended') return finish();

  // The start is confirmed and nothing failed so far: hand back an early result and keep the rest of the window running
  // as a background check. It reads with a hub of its own, goes on with the same watch and gives the final result.
  const pending: PendingWindow = { resource: res, done: undefined as unknown as Promise<RestartResult>, skipFileEnds, fileBlockStarted: ownFileStart(collected, res, skipFileEnds) >= 0 };
  pending.done = (async () => {
    try {
      loopHub = windowHub(ctx);
      await runLoop(false);
      endWatching();
      const final = await finish();
      pending.result = final;
      return final;
    } catch (e) {
      pending.error = e;
      throw e;
    } finally {
      endWatching();
    }
  })();
  pending.done.catch(() => undefined);
  const params = watch.windowParams(bridgeLive);
  const signalAt = watch.from;
  const tNow = Date.now();
  const provisional: RestartResult = {
    ...baseResult,
    notes: [...notes],
    status: 'PASS',
    started: true,
    ...(watch.startSignal ? { startSignal: watch.startSignal } : {}),
    restartVia: ensure.via,
    errors: [],
    channels: { ...channels },
    coverage: 'The start is confirmed. The rest of the log window is still running alongside the next steps and is judged before the final verdict.',
    phaseMs: { precheck: tPrecheckEnd - t0, refresh: tRefreshEnd - tPrecheckEnd, ensure: tEnsureEnd - tRefreshEnd, startSignal: Math.max(0, (signalAt ?? tNow) - tEnsureEnd), quiet: signalAt !== undefined ? tNow - signalAt : 0, analyse: 0 },
    window: { mode: params.mode, quietMs: params.quietMs, capMs: params.capMs, watchedAfterStartMs: signalAt !== undefined ? tNow - signalAt : 0, endedBy: 'deferred', reason: chosen.reason },
    ...(expectClient ? { clientStart: watch.clientStartSignal ?? 'not seen' } : {}),
    serverOnly: clientCode && watch.clientStartedAt === undefined,
    cursor: encodeCursor(cursor),
    elapsedMs: tNow - t0,
  };
  attachPendingWindow(provisional, pending);
  return provisional;
}
