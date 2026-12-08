// run_scenario engine. It runs the steps of a validated scenario in order, inside this process, by calling the same
// functions the single tools call (never their handlers), keeps every per-step guard and cap, and computes the verdict in
// code from data it read: log events, NUI frames, player states, entity rows. Nothing in a verdict comes from text a
// script printed, except the log assertions, and those can never make a scenario better than PASS_WEAK on their own.
import type { AppContext } from '../context.js';
import { EventHub } from '../events.js';
import type { HubEvent, HubReadResult } from '../events.js';
import { explainError } from '../explain.js';
import { pressKey } from '../input.js';
import { nuiClick, nuiType, uiFrames } from '../nuiActions.js';
import { parsePlayerState } from '../playerState.js';
import type { PlayerState } from '../playerState.js';
import { analyzeWindow, hasServerJs, pendingWindowOf } from '../restart.js';
import type { PendingWindow, RestartArgs, RestartResult } from '../restart.js';
import { restartAndVerify } from '../restart.js';
import { confirmCanary, fastProven, fastProvenFresh, recordVerdict } from '../lateErrors.js';
import { formatIssues, sanitizeDeep } from '../tools/common.js';
import { assertDevAllowed, requireDevStrict, requirePlayerFeature, runTestAction, takeScreenshots } from '../tools/gameTools.js';
import { currentManifest } from '../resources.js';
import { renderRestart } from '../tools/restartRender.js';
import type { Cursor } from '../types.js';
import { decodeCursor, sanitizeUntrusted, sleep as realSleep } from '../util.js';
import { isAuditLine, runVerified } from '../verify.js';
import type { ActionReport, UiFrame, VerifyDeps } from '../verify.js';
import { asRecord, lookAtAction, readPoint, targetAction, teleportAction, waypointAction, worldListAction } from '../world.js';
import { checkNear, checkPlayer, checkWorld, countLog } from './expect.js';
import type { Check, Point } from './expect.js';
import { INPUT_KINDS, MAX_SCENARIO_MS } from './schema.js';
import type { Assertion, Scenario, Step } from './schema.js';

export type StepStatus = 'PASS' | 'FAIL' | 'TIMEOUT' | 'ABORTED' | 'SKIPPED';
export type ScenarioStatus = 'PASS' | 'PASS_WEAK' | 'SERVER_ONLY' | 'FAIL' | 'TIMEOUT' | 'ABORTED';
/** What a passed check proved. player, ui, world and coords come from game data, test from the bridge's test runner. log and noErrors come from log text. */
export type Evidence = 'player' | 'ui' | 'world' | 'coords' | 'test' | 'log' | 'noErrors';

export const GAME_EVIDENCE: ReadonlySet<Evidence> = new Set<Evidence>(['player', 'ui', 'world', 'coords']);

export interface StepReport {
  index: number;
  kind: Step['do'];
  label?: string;
  status: StepStatus;
  ms: number;
  /** One line. May hold game text: shown inside an untrusted block only. */
  brief: string;
}

export interface Failure {
  index: number;
  kind: Step['do'] | 'drain';
  status: Exclude<StepStatus, 'PASS' | 'SKIPPED'>;
  /** Full text of the failing step. */
  detail: string;
  /** The detail already puts every piece of game or log text inside untrusted blocks (runVerified and restart text). Otherwise the report wraps it. */
  framed: boolean;
  images: { data: string; mimeType: 'image/jpeg' | 'image/png' }[];
  screenshotNote?: string;
}

export interface DrainInfo {
  /** Time the logs were watched after the last step, 0 when skipped. */
  watchedMs: number;
  /** Why this length: the short drain needs the bridge channel proven in this session, else the file flush is waited for. */
  reason?: string;
  errors: number;
  warnings: number;
  skipped?: string;
}

/** A negative check that was watched alongside the following steps and judged at the end. */
export interface WatchedCheck {
  /** Index of the expect step (1-based). */
  index: number;
  label?: string;
  /** For example "noErrors of myres". */
  what: string;
  /** The window the author asked for (withinMs). */
  windowMs: number;
  /** Time between the step and the last look at the logs or the game for this check. */
  watchedMs: number;
  samples: number;
  status: 'held' | 'violated' | 'not judged';
  /** Fixed text, or untrusted check text. */
  detail?: string;
}

export interface ScenarioReport {
  status: ScenarioStatus;
  name?: string;
  source: 'saved' | 'inline';
  sha256: string;
  resource?: string;
  steps: StepReport[];
  totalMs: number;
  failure?: Failure;
  /** How many steps failed when continueOnFail was on. */
  failedSteps: number;
  proof: Evidence[];
  gameTouched: boolean;
  drain: DrainInfo;
  /** Negative checks of expect steps that ran alongside later steps. */
  watched: WatchedCheck[];
  notes: string[];
}

export interface ScenarioMeta {
  name?: string;
  source: 'saved' | 'inline';
  sha256: string;
}

export interface RunOptions {
  /** Take a screenshot of the failing step (game and UI layers). Default false. */
  screenshotOnFail?: boolean;
  /** Keep running after a failed step. Default false: stop at the first failure. */
  continueOnFail?: boolean;
  /** Called before every input step: waits for a free slot of the 5 per second limiter. withInputSession gives it. */
  slot?: () => Promise<void>;
  /**
   * restart_and_verify with then: the PASS restart that just ran. A first step that restarts the same resource with
   * nothing more asked of it (no runTests, thorough or settleMs) reuses it instead of restarting again.
   */
  priorRestart?: RestartResult;
}

type HubLike = Pick<EventHub, 'mark' | 'read'>;

/** Hooks for tests. Production code leaves every one of them out. */
export interface EngineDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  hub?: HubLike;
  restart?: (ctx: AppContext, args: RestartArgs) => Promise<RestartResult>;
  verify?: VerifyDeps;
  screenshot?: (ctx: AppContext, o: { player?: number }) => Promise<{ text: string; images: { base64?: string; mimeType: 'image/jpeg' | 'image/png' }[] }>;
  /** Poll interval of the wait steps. Default 250. */
  pollMs?: number;
  /** Confirms the canary proof before the final drain is chosen. Default confirmCanary. */
  confirmProof?: (ctx: AppContext) => Promise<unknown>;
  /** Checks the proof against the running bridge before the short drain. Default fastProvenFresh. */
  proofFresh?: (ctx: AppContext) => Promise<boolean>;
}

interface StepOutcome {
  status: Exclude<StepStatus, 'SKIPPED'>;
  brief: string;
  detail?: string;
  /** detail comes from runVerified or restart_and_verify and is already framed. */
  framed?: boolean;
  evidence?: Evidence[];
  /** The step used the game (input, player or NUI reads), as opposed to server side only. */
  game?: boolean;
  /** Negative checks the step handed over to be watched alongside the next steps. */
  deferred?: Deferred[];
  /** A restart whose log window is still running alongside the next steps: judged before the final verdict. */
  window?: PendingWindow;
}

/**
 * fxserver.log lags up to 5 s, so lines printed before an early-returned restart (its stop phase, the old instance, an
 * earlier restart) can reach the file after the scenario's log epoch began. File lines count only from the new
 * instance's own first lifecycle line on, or after the flush time has passed.
 */
interface EpochGate {
  life: RegExp;
  end: RegExp;
  skipEnds: number;
  ends: number;
  open: boolean;
  /** The gate opens by itself at this time: every older line has been flushed by then. */
  openAt: number;
}

/** The log window of a restart that returned early, as the scenario watches it. */
interface WindowWatch {
  /** Step index (1-based), 0 for the restart_and_verify call that ran before the scenario. */
  index: number;
  pending: PendingWindow;
  folded: boolean;
}

/** Longest time the file gate holds back lines: the fxserver.log flush (about 5 s) plus margin. */
const GATE_MAX_MS = 8000;

/**
 * A negative check that does not hold up the run. noErrors and log absent can only get worse, so they are looked at after
 * every step and at the end ('whole'). An unchanged check describes a state, so it is sampled until the first look after
 * its own window ('window') and later steps may change the state again.
 */
interface Deferred {
  index: number;
  label?: string;
  assertion: Assertion;
  mode: 'whole' | 'window';
  startedAt: number;
  windowMs: number;
  samples: number;
  lastAt: number;
  closed: boolean;
  failedReads: number;
  violated?: { afterMs: number; check: Check };
  folded: boolean;
}

interface State {
  ctx: AppContext;
  scenario: Scenario;
  deps: EngineDeps;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  slot: () => Promise<void>;
  hub: HubLike;
  cursor: Cursor;
  /** Events read since the scenario or its last restart. */
  seen: HubEvent[];
  seenTotal: number;
  sawBridge: boolean;
  bridgeDropped: number;
  snapshots: Map<string, { state: PlayerState; player: number }>;
  deadline: number;
  notes: string[];
  /** Warnings and errors pushed out of `seen` by its cap. They still count for noErrors and the final drain. */
  evicted: HubEvent[];
  /** Events pushed out of `seen` (any level). */
  evictedTotal: number;
  /** Warnings and errors lost because even `evicted` was full. */
  evictedLost: number;
  /** A read stopped at the page limit while more events were waiting. */
  readCut: boolean;
  /** NUI frame names seen loaded in this run: only a frame seen before can be "closed" by not being loaded. */
  knownFrames: Set<string>;
  /** An input or restart step passed. Game checks before that only show the state the run started in. */
  acted: boolean;
  deferred: Deferred[];
  /** Restart windows still running behind early restart results. */
  windows: WindowWatch[];
  gate: EpochGate | undefined;
}

const MAX_SEEN = 5000;
const MAX_EVICTED_PROBLEMS = 2000;
const MAX_DRAIN_PAGES = 20;
const MIN_STEP_MS = 250;
const EXPECT_POLL_MS = 500;

/** A hub of its own, so the scenario's reads never take twin matches from the tools that run around it. */
function makeHub(ctx: AppContext, deps: EngineDeps): HubLike {
  if (deps.hub) return deps.hub;
  if (!ctx.serverLog) return ctx.hub;
  return new EventHub({
    serverLog: ctx.serverLog,
    clientLog: ctx.clientLog,
    devcon: ctx.devcon,
    // Without a token every bridge call fails and a wrong token locks the bridge, so do not touch it then.
    ...(ctx.config.bridgeToken ? { bridge: ctx.bridge } : {}),
  });
}

const remaining = (st: State): number => st.deadline - st.now();

/** A step timeout cut to what is left of the scenario budget (never below 100 ms: the caller checks the budget first). */
function budget(st: State, wanted: number): number {
  return Math.max(100, Math.min(wanted, remaining(st) - MIN_STEP_MS));
}

async function drainSeen(st: State): Promise<void> {
  for (let page = 0; page < MAX_DRAIN_PAGES; page++) {
    const r: HubReadResult = await st.hub.read(st.cursor, { limit: 1000, bridgeConsole: 'include', dedupServer: false });
    st.cursor = r.cursor;
    st.sawBridge ||= r.channels.bridge;
    st.bridgeDropped += r.bridgeDropped ?? 0;
    for (const e of r.events) {
      if (isAuditLine(e)) continue;
      if (st.gate && e.via === 'fxserver.log' && !passGate(st, st.gate, e)) continue;
      st.seen.push(e);
      st.seenTotal++;
    }
    if (st.seen.length > MAX_SEEN) {
      const gone = st.seen.splice(0, st.seen.length - MAX_SEEN);
      st.evictedTotal += gone.length;
      for (const e of gone) {
        if (e.level !== 'error' && e.level !== 'warn') continue;
        if (st.evicted.length < MAX_EVICTED_PROBLEMS) st.evicted.push(e);
        else st.evictedLost++;
      }
    }
    if (!r.hasMore) return;
  }
  st.readCut = true;
}

/** Events an error check must look at: the kept window plus the warnings and errors its cap pushed out. */
function problemView(st: State): HubEvent[] {
  return st.evicted.length > 0 ? [...st.evicted, ...st.seen] : st.seen;
}

/** Events that arrived after `mark` (a value of seenTotal). */
function seenAfter(st: State, mark: number): HubEvent[] {
  const start = Math.max(0, mark - (st.seenTotal - st.seen.length));
  return st.seen.slice(start);
}

/** Starts a new log epoch at `cursor`: old-instance lines of a restarted resource never count against the new one. */
function resetEpoch(st: State, cursor: Cursor, pending?: PendingWindow): void {
  st.cursor = cursor;
  st.seen = [];
  st.seenTotal = 0;
  st.evicted = [];
  st.gate = pending ? gateFor(st, pending) : undefined;
}

function gateFor(st: State, pw: PendingWindow): EpochGate {
  const r = pw.resource.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    life: new RegExp(`^(?:Starting|Started|Couldn't start) resource ${r}(?![\\w-])|^Creating script environments for ${r}\\s*$`, 'i'),
    end: new RegExp(`^(?:Started|Couldn't start) resource ${r}(?![\\w-])`, 'i'),
    skipEnds: pw.skipFileEnds,
    ends: 0,
    open: pw.fileBlockStarted,
    openAt: st.now() + GATE_MAX_MS,
  };
}

/** True when the file line may enter the scenario's log epoch. Lines before the new instance's own first line are older. */
function passGate(st: State, g: EpochGate, e: HubEvent): boolean {
  if (g.open) return true;
  if (st.now() >= g.openAt) {
    g.open = true;
    return true;
  }
  if (g.ends >= g.skipEnds && g.life.test(e.text)) {
    g.open = true;
    return true;
  }
  if (g.end.test(e.text)) g.ends++;
  return false;
}

/** Waits for a promise for at most `ms` and gives up quietly. */
async function raceTimeout(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([p.then(() => undefined, () => undefined), new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, ms))))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Waits until every restart window that is still running has ended, or the scenario time budget runs out. */
async function awaitWindows(st: State): Promise<void> {
  for (const w of st.windows) {
    if (w.pending.result !== undefined || w.pending.error !== undefined) continue;
    await raceTimeout(w.pending.done, remaining(st) - MIN_STEP_MS);
  }
}

interface PlayerView {
  state: PlayerState;
  coords?: Point;
}

async function readPlayerView(ctx: AppContext, player: number | undefined): Promise<PlayerView> {
  const r = await ctx.bridge.player({ action: 'get', ...(player !== undefined ? { player } : {}) });
  const d = asRecord(r.data);
  const c = asRecord(d['coords']);
  const coords = typeof c['x'] === 'number' && typeof c['y'] === 'number' && typeof c['z'] === 'number' ? { x: c['x'], y: c['y'], z: c['z'] } : undefined;
  return { state: parsePlayerState(r.data), ...(coords ? { coords } : {}) };
}

/** The dev gate for steps that read or change the player, checked again on every step so a lock mid-run stops the run. */
async function gatePlayer(st: State): Promise<void> {
  const ping = await requireDevStrict(st.ctx);
  requirePlayerFeature(ping);
}

const playerOf = (st: State, step: { player?: number | undefined }): number | undefined => step.player ?? st.scenario.player;
const resourceOf = (st: State, step: { resource?: string | undefined }): string | undefined => step.resource ?? st.scenario.resource;
const secs = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

function abortText(st: State, e: unknown): string {
  const code = typeof (e as { code?: unknown })?.code === 'string' ? String((e as { code: string }).code) : 'ERROR';
  return `${code}: ${explainError(e, st.ctx.config)}`.replace(/\s+/g, ' ').slice(0, 600);
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

async function restartStep(st: State, step: Extract<Step, { do: 'restart' }>): Promise<StepOutcome> {
  const resource = resourceOf(st, step)!;
  // The quiet window can last up to 3 x settleMs after the start: keep that inside the scenario budget.
  const wantedSettle = step.settleMs ?? st.ctx.config.settleMs;
  const maxSettle = Math.max(0, Math.floor((remaining(st) - MIN_STEP_MS) / 3));
  const settleMs = Math.min(wantedSettle, maxSettle);
  if (settleMs < wantedSettle) {
    st.notes.push(`the restart of ${resource} used settleMs ${settleMs} instead of ${wantedSettle} to stay inside the scenario time budget, so its log window was shorter`);
  }
  const args: RestartArgs = {
    resource,
    timeoutMs: budget(st, step.timeoutMs ?? 20000),
    ...(step.settleMs !== undefined || settleMs < wantedSettle ? { settleMs } : {}),
    ...(step.runTests !== undefined ? { runTests: step.runTests } : {}),
    ...(step.thorough !== undefined ? { thorough: step.thorough } : {}),
    // The rest of the log window may run alongside the next steps, and is judged before the verdict.
    ...(step.runTests !== true ? { deferWindow: true } : {}),
  };
  const release = st.ctx.devconGate?.hold() ?? (() => undefined);
  let r: RestartResult;
  try {
    r = await (st.deps.restart ?? restartAndVerify)(st.ctx, args);
  } finally {
    release();
  }
  // The restart's own window is judged by restart_and_verify. Later log checks start after it.
  const pw = pendingWindowOf(r);
  try {
    resetEpoch(st, decodeCursor(r.cursor), pw);
  } catch {
    resetEpoch(st, await st.hub.mark(), pw);
  }
  const mode = pw
    ? 'start confirmed, its log window keeps running alongside the next steps and is judged before the verdict'
    : r.window
      ? `${r.window.mode} window, watched ${secs(r.window.watchedAfterStartMs)} after the start`
      : 'window unknown';
  if (r.status !== 'PASS') {
    // INCOMPLETE: the restart could not prove the absence of errors, which says nothing either way about the script.
    return { status: r.status === 'TIMEOUT' ? 'TIMEOUT' : r.status === 'INCOMPLETE' ? 'ABORTED' : 'FAIL', brief: `${r.status} ${resource}: ${r.errors.length} error(s)`, detail: renderRestart(r, false), framed: true };
  }
  const evidence: Evidence[] = [];
  let note = '';
  if (step.runTests === true) {
    const t = r.tests;
    if (!t || 'error' in t) return { status: 'FAIL', brief: `PASS ${resource}, but the tests could not run`, detail: renderRestart(r, false), framed: true };
    if (t.status !== 'PASS') return { status: 'FAIL', brief: `PASS ${resource}, tests ${t.status}: ${t.passed} passed, ${t.failed} failed`, detail: renderRestart(r, false), framed: true };
    if (t.clientReported !== true) evidence.push('test');
    note = `, tests ${t.passed} passed`;
  }
  const so = r.serverOnly === true ? ' (PASS_SERVER_ONLY: the resource has client side code and its client start was not seen)' : '';
  return { status: 'PASS', brief: `${resource} started${so}${note}, ${r.warnings.length} warning(s), ${mode}`, evidence, ...(pw ? { window: pw } : {}) };
}

/**
 * The first step restarts the resource that restart_and_verify restarted with a PASS right before this run: use that
 * restart (its log period starts at its cursor) instead of a second one. Only when the step asks nothing more.
 */
function priorCursor(st: State, step: Extract<Step, { do: 'restart' }>, prior: RestartResult | undefined): Cursor | undefined {
  if (!prior || prior.status !== 'PASS') return undefined;
  const resource = resourceOf(st, step);
  if (!resource || resource.toLowerCase() !== prior.resource.toLowerCase()) return undefined;
  if (step.runTests === true || step.thorough === true || step.settleMs !== undefined || step.timeoutMs !== undefined) return undefined;
  try {
    return decodeCursor(prior.cursor);
  } catch {
    return undefined;
  }
}

function reusablePrior(st: State, step: Extract<Step, { do: 'restart' }>, prior: RestartResult | undefined): StepOutcome | undefined {
  const cursor = priorCursor(st, step, prior);
  if (!prior || !cursor) return undefined;
  const resource = resourceOf(st, step)!;
  const pw = pendingWindowOf(prior);
  resetEpoch(st, cursor, pw);
  const mode = pw
    ? 'its log window keeps running alongside the next steps and is judged before the verdict'
    : prior.window
      ? `${prior.window.mode} window, watched ${secs(prior.window.watchedAfterStartMs)} after the start`
      : 'window unknown';
  const so = prior.serverOnly === true ? ', PASS_SERVER_ONLY: the client start was not seen' : '';
  return { status: 'PASS', brief: `${resource}: reused the PASS restart of restart_and_verify just before, not restarted again (${mode}${so})`, evidence: [], ...(pw ? { window: pw } : {}) };
}

async function snapshotStep(st: State, step: Extract<Step, { do: 'snapshot' }>): Promise<StepOutcome> {
  await gatePlayer(st);
  const v = await readPlayerView(st.ctx, playerOf(st, step));
  const as = step.as ?? 'start';
  st.snapshots.set(as, { state: v.state, player: v.state.source });
  return { status: 'PASS', brief: `snapshot "${as}" of player ${v.state.source} (${Object.keys(v.state.accounts).length} account(s), ${v.state.items.length} item slot(s))`, game: true };
}

/** One input action wrapped in runVerified: errors after it, UI changes, optional expect line. */
async function inputStep(
  st: State,
  step: Extract<Step, { do: 'teleport' | 'press_key' | 'target' | 'nui_click' | 'nui_type' }>,
  rawAct: () => Promise<ActionReport>,
  /** Judges the action's own report: a fixed reason when the action did not do what it was asked (teleport not arrived). */
  judge?: (r: ActionReport) => string | undefined,
): Promise<StepOutcome> {
  await st.slot();
  await requireDevStrict(st.ctx);
  const resource = resourceOf(st, step);
  let actionReport: ActionReport | undefined;
  const act = async (): Promise<ActionReport> => (actionReport = await rawAct());
  const out = await runVerified(
    st.ctx,
    {
      ...(step.settleMs !== undefined ? { settleMs: Math.min(step.settleMs, Math.max(0, remaining(st) - MIN_STEP_MS)) } : {}),
      ...(step.expect !== undefined ? { expect: step.expect } : {}),
      ...(step.expectRegex !== undefined ? { expectRegex: step.expectRegex } : {}),
      ...(resource !== undefined ? { resource } : {}),
      ...(playerOf(st, step) !== undefined ? { player: playerOf(st, step)! } : {}),
    },
    act,
    { pollMs: st.deps.pollMs ?? 250, ...(st.deps.verify ?? {}) },
  );
  const ui = out.uiChanges.length > 0 ? `, ui: ${out.uiChanges.slice(0, 2).join(' / ')}` : '';
  const brief = `${out.status} via ${out.via}, ${out.errorCount} error(s)${ui}`;
  // A key the resource binds with RegisterKeyMapping, sent as controls: the step did not test what it meant to.
  if (out.status === 'INCOMPLETE' && actionReport?.unverified) {
    return { status: 'FAIL', brief: `${brief}, the key is bound by RegisterKeyMapping: use the command form`, detail: out.text, framed: true, game: true };
  }
  // INCOMPLETE (bridge events lost) proves nothing either way about the script.
  if (out.status === 'INCOMPLETE') return { status: 'ABORTED', brief, detail: out.text, framed: true, game: true };
  if (out.status !== 'OK') return { status: 'FAIL', brief, detail: out.text, framed: true, game: true };
  const wrong = judge && actionReport ? judge(actionReport) : undefined;
  if (wrong !== undefined) return { status: 'FAIL', brief: `${brief}, ${wrong}`, detail: out.text, framed: true, game: true };
  return { status: 'PASS', brief, game: true, ...(step.expect !== undefined && out.expectMatched ? { evidence: ['log' as const] } : {}) };
}

async function lookAtStep(st: State, step: Extract<Step, { do: 'look_at' }>): Promise<StepOutcome> {
  await st.slot();
  const r = await lookAtAction(st.ctx, { ...step, player: playerOf(st, step) });
  const brief = `${r.aimed ? 'aimed' : 'not aimed'}, ${r.hit ? 'ray hit' : 'no hit'}${r.hitIsTarget ? ' on the target' : ''}`;
  if (!r.aimed) return { status: 'FAIL', brief, detail: `look_at did not aim at the target.${r.pitchNote ? ` ${r.pitchNote}.` : ''}\n${JSON.stringify(sanitizeDeep(r.data, 200))}`, game: true };
  return { status: 'PASS', brief, game: true };
}

async function waypointStep(st: State, step: Extract<Step, { do: 'set_waypoint' }>): Promise<StepOutcome> {
  await st.slot();
  const r = await waypointAction(st.ctx, { ...step, player: playerOf(st, step) });
  return { status: 'PASS', brief: `waypoint ${r.op}${r.waypoint['exists'] === true ? ' (set)' : ' (none)'}`, game: true };
}

async function waitLogStep(st: State, step: Extract<Step, { do: 'wait_log' }>): Promise<StepOutcome> {
  const timeout = budget(st, step.timeoutMs ?? 15000);
  const t0 = st.now();
  const spec = { pattern: step.pattern, regex: step.regex, sources: step.sources, resource: step.resource, minLevel: step.minLevel };
  await drainSeen(st);
  const mark = step.since === 'now' ? st.seenTotal : 0;
  for (;;) {
    await drainSeen(st);
    const n = countLog(mark === 0 ? st.seen : seenAfter(st, mark), spec);
    if (n > 0) return { status: 'PASS', brief: `line seen ${n}x after ${st.now() - t0} ms`, evidence: ['log'] };
    if (st.now() - t0 >= timeout) break;
    await st.sleep(Math.min(300, Math.max(10, timeout - (st.now() - t0))));
  }
  const lag = (step.sources === undefined || step.sources.includes('server')) && timeout < 8000 ? ' fxserver.log lags about 5 s, so wait longer than 8 s for lines that only the file carries.' : '';
  return {
    status: 'TIMEOUT',
    brief: `no line matched within ${timeout} ms`,
    detail: `wait_log: no line matching "${sanitizeUntrusted(step.pattern, 120)}"${step.regex ? ' (regex)' : ''} appeared within ${timeout} ms (${st.seen.length} line(s) read since the scenario or its last restart).${lag}`,
  };
}

interface FrameView {
  open: boolean;
  where: 'open' | 'hidden' | 'not loaded' | 'never seen' | 'not read';
  /** The frame is certainly closed: hidden, or not loaded after it was seen loaded earlier in this run. */
  closed: boolean;
}

/**
 * State of one NUI frame. A frame that is not loaded counts as closed only when this run saw it loaded before: a typo, a
 * renamed resource or a page that never existed must not pass a "closed" check.
 */
async function frameState(st: State, frame: string): Promise<FrameView> {
  const frames: UiFrame[] = await (st.deps.verify?.frameSummary ?? uiFrames)(st.ctx);
  const known = st.knownFrames.has(frame);
  for (const x of frames) st.knownFrames.add(x.name);
  const f = frames.find((x) => x.name === frame);
  if (!f) return known ? { open: false, where: 'not loaded', closed: true } : { open: false, where: 'never seen', closed: false };
  // The page did not answer the read (a reload in between): neither open nor closed is proven.
  if (f.unread === true) return { open: false, where: 'not read', closed: false };
  return { open: f.visible, where: f.visible ? 'open' : 'hidden', closed: !f.visible };
}

const frameMatches = (v: FrameView, want: 'open' | 'closed'): boolean => (want === 'open' ? v.open : v.closed);

async function waitUiStep(st: State, step: Extract<Step, { do: 'wait_ui' }>): Promise<StepOutcome> {
  await requireDevStrict(st.ctx);
  const timeout = budget(st, step.timeoutMs ?? 5000);
  const t0 = st.now();
  let last = await frameState(st, step.frame);
  for (;;) {
    if (frameMatches(last, step.state)) {
      // Only an opened frame is proof of an effect. "closed" is the absence of one.
      return { status: 'PASS', brief: `frame ${step.frame} ${step.state === 'open' ? 'open' : `closed (${last.where})`} after ${st.now() - t0} ms`, ...(step.state === 'open' ? { evidence: ['ui' as const] } : {}), game: true };
    }
    if (st.now() - t0 >= timeout) break;
    await st.sleep(Math.min(st.deps.pollMs ?? 250, Math.max(10, timeout - (st.now() - t0))));
    last = await frameState(st, step.frame);
  }
  return {
    status: 'TIMEOUT',
    brief: `frame ${step.frame} still ${last.where}`,
    detail: `wait_ui: frame ${step.frame} did not become ${step.state} within ${timeout} ms (it is ${last.where}).`,
    game: true,
  };
}

function pointOf(a: { x?: number | undefined; y?: number | undefined; z?: number | undefined; coords?: string | undefined }): Point {
  const p = readPoint(a)!;
  return { x: p.x!, y: p.y!, z: p.z! };
}

async function waitCoordsStep(st: State, step: Extract<Step, { do: 'wait_coords' }>): Promise<StepOutcome> {
  await gatePlayer(st);
  const goal = pointOf(step);
  const radius = step.radius ?? 3;
  const timeout = budget(st, step.timeoutMs ?? 10000);
  const t0 = st.now();
  let check: Check;
  for (;;) {
    const v = await readPlayerView(st.ctx, playerOf(st, step));
    check = checkNear(v.coords, goal, radius, step.flat === true);
    if (check.ok) return { status: 'PASS', brief: `player ${check.got} after ${st.now() - t0} ms`, ...(radius <= COORDS_PROOF_RADIUS ? { evidence: ['coords' as const] } : {}), game: true };
    if (st.now() - t0 >= timeout) break;
    await st.sleep(Math.min(st.deps.pollMs ?? 250, Math.max(10, timeout - (st.now() - t0))));
  }
  return { status: 'TIMEOUT', brief: `player ${check.got}`, detail: `wait_coords: the player was not ${check.want} within ${timeout} ms (last: ${check.got}).`, game: true };
}

async function worldCheck(st: State, a: Extract<Assertion, { kind: 'world' }> | Extract<Step, { do: 'world_list' }>): Promise<Check> {
  const c = pointOf(a);
  const radius = a.radius ?? 5;
  const player = a.player ?? st.scenario.player;
  const l = await worldListAction(st.ctx, {
    x: c.x,
    y: c.y,
    z: c.z,
    radius,
    models: [a.model],
    limit: 50,
    ...(a.types !== undefined ? { types: a.types } : {}),
    ...(player !== undefined ? { player } : {}),
  });
  return checkWorld(l.rows, l.total, { model: a.model, radius, min: effectiveWorldMin(a), max: a.max });
}

async function worldStep(st: State, step: Extract<Step, { do: 'world_list' }>): Promise<StepOutcome> {
  const c = await worldCheck(st, step);
  if (!c.ok) return { status: 'FAIL', brief: `${c.got}, wanted ${c.want}`, detail: `world_list: wanted ${c.want}, got ${c.got}.`, game: true };
  // "None there" (min 0) is the absence of something, not proof of an effect.
  return { status: 'PASS', brief: `${c.got} (${c.want})`, ...(effectiveWorldMin(step) >= 1 ? { evidence: ['world' as const] } : {}), game: true };
}

async function runTestStep(st: State, step: Extract<Step, { do: 'run_test' }>): Promise<StepOutcome> {
  const resource = resourceOf(st, step)!;
  await assertDevAllowed(st.ctx);
  const { r, side } = await runTestAction(st.ctx, {
    resource,
    ...(step.side !== undefined ? { side: step.side } : {}),
    ...(playerOf(st, step) !== undefined ? { player: playerOf(st, step)! } : {}),
    timeoutMs: budget(st, step.timeoutMs ?? 15000),
  });
  const game = side !== 'server';
  const brief = `${r.status}: ${r.passed} passed, ${r.failed} failed (side ${side})`;
  if (r.status === 'PASS') {
    if (r.clientReported === true) return { status: 'PASS', brief: `${brief}, client results are forgeable and count for nothing`, game };
    return { status: 'PASS', brief, evidence: ['test'], game };
  }
  const rows = r.results
    .slice(0, 30)
    .map((t) => `${t.pass ? 'PASS' : 'FAIL'} ${t.side} ${sanitizeUntrusted(t.name, 120)}${t.error !== undefined ? `: ${sanitizeUntrusted(t.error, 300)}` : ''}`.trim())
    .join('\n');
  const hint = r.status === 'NO_TESTS' ? ' The resource registered no MCPTest tests.' : '';
  return { status: 'FAIL', brief, detail: `run_test ${resource}: ${brief}.${hint}\n${rows}`, game };
}

async function sleepStep(st: State, step: Extract<Step, { do: 'sleep' }>): Promise<StepOutcome> {
  const ms = Math.min(step.ms, Math.max(0, remaining(st) - MIN_STEP_MS));
  await st.sleep(ms);
  return { status: 'PASS', brief: `slept ${ms} ms${ms < step.ms ? ' (cut to the time budget)' : ''}` };
}

// ---------------------------------------------------------------------------
// expect
// ---------------------------------------------------------------------------

interface Cache {
  views: Map<number | undefined, PlayerView>;
}

async function viewOf(st: State, cache: Cache, player: number | undefined): Promise<PlayerView> {
  const hit = cache.views.get(player);
  if (hit) return hit;
  const v = await readPlayerView(st.ctx, player);
  cache.views.set(player, v);
  return v;
}

interface Evaluated {
  kind: Assertion['kind'];
  check: Check;
}

async function evaluate(st: State, a: Assertion, cache: Cache): Promise<Evaluated[]> {
  const wrap = (cs: Check[]): Evaluated[] => cs.map((check) => ({ kind: a.kind, check }));
  switch (a.kind) {
    case 'noErrors': {
      await drainSeen(st);
      const res = a.resource ?? st.scenario.resource;
      const an = await analyzeWindow(st.ctx, problemView(st), res !== undefined ? { resource: res } : {});
      const n = an.totals.errors;
      return wrap([
        {
          what: `errors${res !== undefined ? ` of ${res}` : ' of any resource'}`,
          ok: n === 0,
          want: 'none',
          got: `${n} error(s)`,
          ...(n > 0 ? { detail: formatIssues(an.errors, 10) } : {}),
        },
      ]);
    }
    case 'log': {
      await drainSeen(st);
      const n = countLog(st.seen, { pattern: a.pattern, regex: a.regex, sources: a.sources, resource: a.resource });
      const min = a.minCount ?? 1;
      return wrap([
        {
          what: `log line "${sanitizeUntrusted(a.pattern, 80)}"`,
          ok: a.absent === true ? n === 0 : n >= min,
          want: a.absent === true ? 'not present' : `present${min > 1 ? ` at least ${min}x` : ''}`,
          got: `${n}x`,
        },
      ]);
    }
    case 'player': {
      const since = a.since ?? 'start';
      const snap = st.snapshots.get(since);
      if (!snap) return wrap([{ what: 'player', ok: false, want: `a snapshot named "${since}"`, got: 'no such snapshot was taken in this run' }]);
      const v = await viewOf(st, cache, a.player ?? snap.player);
      return wrap(checkPlayer(a, snap.state, v.state));
    }
    case 'ui': {
      const s = await frameState(st, a.frame);
      const got = s.where === 'never seen' ? 'not loaded and never seen loaded in this run (wrong frame name, or the page does not exist)' : s.where;
      return wrap([{ what: `frame ${a.frame}`, ok: frameMatches(s, a.state), want: a.state, got }]);
    }
    case 'world':
      return wrap([await worldCheck(st, a)]);
    case 'coords': {
      const v = await viewOf(st, cache, a.player ?? st.scenario.player);
      return wrap([checkNear(v.coords, pointOf(a), a.radius ?? 3, a.flat === true)]);
    }
  }
}

const EVIDENCE_OF: Record<Assertion['kind'], Evidence> = { noErrors: 'noErrors', log: 'log', player: 'player', ui: 'ui', world: 'world', coords: 'coords' };

/** A coords check counts as proof only for a tight radius: "within 500 m" says almost nothing. */
export const COORDS_PROOF_RADIUS = 50;

/** A numeric matcher that only holds when something really changed (a non-zero delta, or a bound that excludes 0). */
function provesChange(m: { delta?: number | undefined; min?: number | undefined; max?: number | undefined }): boolean {
  if (m.delta !== undefined) return m.delta !== 0;
  return (m.min !== undefined && m.min > 0) || (m.max !== undefined && m.max < 0);
}

/**
 * Positive assertions claim that something is there or happened, and the run waits (withinMs) until they hold. Negative
 * ones claim that nothing happened or something is absent: they must hold at every sample of the window and they are
 * never proof, because they also hold before an effect could land.
 */
export function isPositive(a: Assertion): boolean {
  switch (a.kind) {
    case 'noErrors':
      return false;
    case 'log':
      return a.absent !== true;
    case 'player':
      if (a.unchanged === true) return false;
      return a.job !== undefined || a.gang !== undefined || Object.values(a.accounts ?? {}).some(provesChange) || Object.values(a.items ?? {}).some(provesChange);
    case 'ui':
      return a.state === 'open';
    case 'world':
      return effectiveWorldMin(a) >= 1;
    case 'coords':
      return true;
  }
}

/** min of a world check: 1 by default, 0 when only max is given (max 0 means "none there"). */
export function effectiveWorldMin(a: { min?: number | undefined; max?: number | undefined }): number {
  return a.min ?? (a.max !== undefined && a.max < 1 ? 0 : 1);
}

/** What a held assertion proves, or nothing. */
export function evidenceOf(a: Assertion): Evidence | undefined {
  if (!isPositive(a)) return a.kind === 'noErrors' ? 'noErrors' : undefined;
  if (a.kind === 'coords' && (a.radius ?? 3) > COORDS_PROOF_RADIUS) return undefined;
  return EVIDENCE_OF[a.kind];
}

/** Negative checks that only watch for errors or for unchanged state: they may run alongside the next steps. */
export function isDeferrable(a: Assertion): boolean {
  return a.kind === 'noErrors' || (a.kind === 'log' && a.absent === true) || (a.kind === 'player' && a.unchanged === true);
}

function describeAssertion(st: State, a: Assertion): string {
  if (a.kind === 'noErrors') {
    const res = a.resource ?? st.scenario.resource;
    return `noErrors${res !== undefined ? ` of ${res}` : ' of any resource'}`;
  }
  if (a.kind === 'log') return `log absent "${sanitizeUntrusted(a.pattern, 60)}"`;
  return `player unchanged since "${a.kind === 'player' ? (a.since ?? 'start') : ''}"`;
}

async function expectStep(st: State, step: Extract<Step, { do: 'expect' }>): Promise<StepOutcome> {
  const needsGate = step.all.some((a) => a.kind === 'player' || a.kind === 'coords');
  const needsDev = step.all.some((a) => a.kind === 'ui' || a.kind === 'world');
  if (needsGate) await gatePlayer(st);
  else if (needsDev) await requireDevStrict(st.ctx);
  const within = Math.min(step.withinMs ?? 0, Math.max(0, remaining(st) - MIN_STEP_MS));
  const t0 = st.now();
  // Negative checks that only watch for errors or unchanged state do not block when a window was asked for.
  const deferIt = step.blocking !== true && within > 0;
  const all = step.all.filter((a) => !(deferIt && isDeferrable(a)));
  const deferredAssertions = step.all.filter((a) => deferIt && isDeferrable(a));
  const positive = all.map(isPositive);
  const hasNegative = positive.some((p) => !p);
  // Latest result per assertion. Positive ones stop being sampled once they all held together.
  const last: Evaluated[][] = all.map(() => []);
  const firstLook: Evaluated[][] = deferredAssertions.map(() => []);
  let positivesHeld = false;
  let samples = 0;
  // The deferred ones are looked at once now: a violation that already exists fails this step, as before.
  {
    const cache: Cache = { views: new Map() };
    for (let i = 0; i < deferredAssertions.length; i++) firstLook[i] = await evaluate(st, deferredAssertions[i]!, cache);
  }
  const deferredBad = firstLook.flat().filter((r) => !r.check.ok);
  for (;;) {
    if (deferredBad.length > 0 || all.length === 0) break;
    const cache: Cache = { views: new Map() };
    for (let i = 0; i < all.length; i++) {
      if (positive[i] && positivesHeld) continue;
      last[i] = await evaluate(st, all[i]!, cache);
    }
    samples++;
    const negFailed = last.some((r, i) => !positive[i] && r.some((x) => !x.check.ok));
    if (negFailed) break;
    positivesHeld ||= last.every((r, i) => !positive[i] || r.every((x) => x.check.ok));
    const elapsed = st.now() - t0;
    // A negative claim must hold for the whole window, not only at its first sample.
    if (positivesHeld && (!hasNegative || elapsed >= within)) break;
    if (elapsed >= within) break;
    await st.sleep(Math.min(EXPECT_POLL_MS, Math.max(10, within - elapsed)));
  }
  const results = [...firstLook.flat(), ...last.flat()];
  const game = step.all.some((a) => a.kind !== 'log' && a.kind !== 'noErrors');
  const bad = results.filter((r) => !r.check.ok);
  const held = hasNegative && within > 0 ? ` (negative checks held for ${st.now() - t0} ms, ${samples} sample(s))` : '';
  if (bad.length === 0) {
    const kinds = [...new Set(step.all.map((a) => a.kind))];
    // A deferred check proves nothing yet: its evidence is added when it held to the end.
    const evidence = [...new Set(all.map(evidenceOf).filter((e): e is Evidence => e !== undefined))];
    const noProof = evidence.some((e) => GAME_EVIDENCE.has(e)) || !game ? '' : ', no positive game check (absence, unchanged or wide checks are not proof)';
    const deferred: Deferred[] = deferredAssertions.map((assertion) => ({
      index: 0,
      ...(step.label !== undefined ? { label: sanitizeUntrusted(step.label, 80) } : {}),
      assertion,
      mode: assertion.kind === 'player' ? 'window' : 'whole',
      startedAt: t0,
      windowMs: within,
      samples: 1,
      lastAt: t0,
      closed: false,
      failedReads: 0,
      folded: false,
    }));
    const later = deferred.length > 0 ? `, ${deferred.length} negative check(s) are watched alongside the next steps for at least ${within} ms and judged at the end` : '';
    return { status: 'PASS', brief: `${results.length} check(s) held (${kinds.join(', ')})${held}${later}${noProof}`, evidence, game, ...(deferred.length > 0 ? { deferred } : {}) };
  }
  const lines = results.map((r) => `${r.check.ok ? 'ok  ' : 'FAIL'} ${r.kind} ${r.check.what}: want ${r.check.want}, got ${r.check.got}`);
  const extra = bad.map((r) => r.check.detail).filter((d): d is string => d !== undefined);
  return {
    status: 'FAIL',
    brief: `${bad.length} of ${results.length} check(s) failed: ${bad[0]!.check.what}, want ${bad[0]!.check.want}, got ${bad[0]!.check.got}`,
    detail: `expect${within > 0 ? ` (checked for up to ${within} ms, ${samples} sample(s))` : ''}:\n${lines.join('\n')}${extra.length > 0 ? `\n${extra.join('\n')}` : ''}`,
    game,
  };
}

/**
 * One look at every open deferred check. A read that fails counts as no look: a check that never got one cannot hold.
 * 'window' checks stop after the first look at or past the end of their window.
 */
async function sampleDeferred(st: State): Promise<void> {
  const cache: Cache = { views: new Map() };
  for (const d of st.deferred) {
    if (d.violated || d.closed) continue;
    const now = st.now();
    try {
      if (d.assertion.kind === 'player') await gatePlayer(st);
      const evs = await evaluate(st, d.assertion, cache);
      d.samples++;
      d.lastAt = now;
      const badOne = evs.find((e) => !e.check.ok);
      if (badOne) d.violated = { afterMs: now - d.startedAt, check: badOne.check };
    } catch {
      d.failedReads++;
    }
    if (d.mode === 'window' && now >= d.startedAt + d.windowMs) d.closed = true;
  }
}

/** The time until which the logs must still be watched so that every deferred check covers its window. */
function coverUntil(st: State): number {
  let t = 0;
  for (const d of st.deferred) if (!d.violated) t = Math.max(t, d.startedAt + d.windowMs);
  return t;
}

function watchedOf(st: State, d: Deferred, judged: boolean): WatchedCheck {
  const covered = d.lastAt - d.startedAt >= d.windowMs || d.closed;
  const status: WatchedCheck['status'] = d.violated ? 'violated' : judged && d.samples > 0 && covered ? 'held' : 'not judged';
  const detail = d.violated
    ? `${d.violated.check.what}: want ${d.violated.check.want}, got ${d.violated.check.got} (seen ${d.violated.afterMs} ms after the step)`
    : status === 'held'
      ? undefined
      : !judged
        ? 'the scenario had already failed, so this check was not judged to the end'
        : d.samples === 0
          ? `it could not be read (${d.failedReads} failed read(s))`
          : 'the scenario time budget ended before its window was covered';
  return {
    index: d.index,
    ...(d.label !== undefined ? { label: d.label } : {}),
    what: describeAssertion(st, d.assertion),
    windowMs: d.windowMs,
    watchedMs: Math.max(0, d.lastAt - d.startedAt),
    samples: d.samples,
    status,
    ...(detail !== undefined ? { detail } : {}),
  };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

async function runStep(st: State, step: Step): Promise<StepOutcome> {
  const player = playerOf(st, step as { player?: number });
  switch (step.do) {
    case 'restart':
      return restartStep(st, step);
    case 'snapshot':
      return snapshotStep(st, step);
    case 'teleport':
      return inputStep(st, step, () =>
        teleportAction(st.ctx, {
          to: step.to,
          x: step.x,
          y: step.y,
          z: step.z,
          heading: step.heading,
          coords: step.coords,
          method: step.method,
          keepVehicle: step.keepVehicle,
          player,
        }),
        // Live: a teleport below the ground reported success while the player fell through the map.
        (r) => (r.details['arrived'] === false ? 'the player did not arrive (see NOT_ARRIVED in the detail)' : undefined),
      );
    case 'set_waypoint':
      return waypointStep(st, step);
    case 'look_at':
      return lookAtStep(st, step);
    case 'press_key':
      return inputStep(st, step, () =>
        pressKey(st.ctx, { key: step.key, control: step.control, command: step.command, modifiers: step.modifiers, holdMs: step.holdMs, via: step.via, player, resource: resourceOf(st, step) }),
      );
    case 'target':
      return inputStep(st, step, () =>
        targetAction(st.ctx, {
          option: step.option,
          x: step.x,
          y: step.y,
          z: step.z,
          coords: step.coords,
          netId: step.netId,
          spawnId: step.spawnId,
          model: step.model,
          radius: step.radius,
          resource: step.system,
          waitMs: step.waitMs,
          focus: step.focus,
          holdMs: step.holdMs,
          player,
        }),
      );
    case 'nui_click':
      return inputStep(st, step, () =>
        nuiClick(st.ctx, {
          frame: step.frame,
          selector: step.selector,
          text: step.text,
          index: step.index,
          x: step.x,
          y: step.y,
          imageWidth: step.imageWidth,
          imageHeight: step.imageHeight,
          imageLayer: step.imageLayer,
          button: step.button,
          double: step.double,
          via: step.via,
          player,
        }),
      );
    case 'nui_type':
      return inputStep(st, step, () =>
        nuiType(st.ctx, { text: step.text, frame: step.frame, selector: step.selector, label: step.field, index: step.index, clear: step.clear, submit: step.submit, via: step.via, player }),
      );
    case 'wait_log':
      return waitLogStep(st, step);
    case 'wait_ui':
      return waitUiStep(st, step);
    case 'wait_coords':
      return waitCoordsStep(st, step);
    case 'world_list':
      return worldStep(st, step);
    case 'run_test':
      return runTestStep(st, step);
    case 'sleep':
      return sleepStep(st, step);
    case 'expect':
      return expectStep(st, step);
  }
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/**
 * The verdict from what was proven. FAIL beats TIMEOUT beats ABORTED (a step that could not run says nothing about the
 * script). A pass needs a positive check of game data, else PASS_WEAK (log lines and the absence of errors only), or
 * SERVER_ONLY when only the bridge's server tests proved something and no step touched the game.
 */
export function verdict(steps: StepStatus[], proof: Evidence[], gameTouched: boolean): ScenarioStatus {
  if (steps.includes('FAIL')) return 'FAIL';
  if (steps.includes('TIMEOUT')) return 'TIMEOUT';
  if (steps.includes('ABORTED') || steps.includes('SKIPPED')) return 'ABORTED';
  if (proof.some((p) => GAME_EVIDENCE.has(p))) return 'PASS';
  if (proof.includes('test') && !gameTouched) return 'SERVER_ONLY';
  return 'PASS_WEAK';
}

/** Runs a validated scenario. Never throws for a step problem: it becomes the step's status. */
export async function runScenario(ctx: AppContext, scenario: Scenario, meta: ScenarioMeta, opts: RunOptions = {}, deps: EngineDeps = {}): Promise<ScenarioReport> {
  const now = deps.now ?? Date.now;
  const t0 = now();
  const st: State = {
    ctx,
    scenario,
    deps,
    now,
    sleep: deps.sleep ?? realSleep,
    slot: opts.slot ?? (async () => undefined),
    hub: makeHub(ctx, deps),
    cursor: { v: 1 },
    seen: [],
    seenTotal: 0,
    sawBridge: false,
    bridgeDropped: 0,
    snapshots: new Map(),
    deadline: t0 + MAX_SCENARIO_MS,
    notes: [],
    evicted: [],
    evictedTotal: 0,
    evictedLost: 0,
    readCut: false,
    knownFrames: new Set(),
    acted: false,
    deferred: [],
    windows: [],
    gate: undefined,
  };
  try {
    st.cursor = await st.hub.mark();
  } catch {
    // Fixed text only: an error message here can carry text from the bridge or the log file.
    st.notes.push('the log position could not be marked, so log checks may be incomplete');
  }
  // restart_and_verify with then returned early: the rest of its log window is still running. It is judged before the
  // verdict, and fxserver.log lines from before that restart are held back from this run's log epoch.
  const priorPending = opts.priorRestart ? pendingWindowOf(opts.priorRestart) : undefined;
  if (priorPending) {
    st.windows.push({ index: 0, pending: priorPending, folded: false });
    st.gate = gateFor(st, priorPending);
  }
  let earlyProofDropped = false;

  const reports: StepReport[] = [];
  const proof = new Set<Evidence>();
  let gameTouched = false;
  let failure: Failure | undefined;
  let failed = 0;
  let stopped = false;
  let capped = false;

  // A deferred negative check that was violated fails the step that asked for it, whenever it was seen.
  const foldDeferred = (): void => {
    for (const d of st.deferred) {
      if (!d.violated || d.folded) continue;
      d.folded = true;
      const w = watchedOf(st, d, true);
      const r = reports[d.index - 1];
      if (r) {
        r.status = 'FAIL';
        r.brief = `a negative check failed ${d.violated.afterMs} ms after this step: ${d.violated.check.what}, want ${d.violated.check.want}, got ${d.violated.check.got}`;
      }
      failed++;
      failure ??= {
        index: d.index,
        kind: 'expect',
        status: 'FAIL',
        detail: `expect (negative check watched alongside the next steps): ${w.what} failed ${d.violated.afterMs} ms after the step. Want ${d.violated.check.want}, got ${d.violated.check.got}.${d.violated.check.detail !== undefined ? `
${d.violated.check.detail}` : ''}`,
        framed: false,
        images: [],
      };
      if (opts.continueOnFail !== true) stopped = true;
    }
  };

  // The restart before the scenario has no step report: its failure counts for the verdict through this list.
  const extraStatuses: StepStatus[] = [];
  // A restart window that ended is judged at once. With atEnd, one that did not end counts as not judged (budget ran out).
  const foldWindows = (atEnd: boolean): void => {
    for (const w of st.windows) {
      if (w.folded) continue;
      const res = w.pending.result;
      const err = w.pending.error;
      if (res === undefined && err === undefined && !atEnd) continue;
      w.folded = true;
      const r = w.index > 0 ? reports[w.index - 1] : undefined;
      if (res !== undefined && res.status === 'PASS') {
        if (r) r.brief = `${r.brief}. Its log window ended alongside the next steps without an error (${res.window.mode}, ${secs(res.window.watchedAfterStartMs)} after the start)`;
        continue;
      }
      let status: 'FAIL' | 'TIMEOUT' | 'ABORTED';
      let detail: string;
      let framed = false;
      if (res !== undefined) {
        status = res.status === 'TIMEOUT' ? 'TIMEOUT' : res.status === 'INCOMPLETE' ? 'ABORTED' : 'FAIL';
        detail = renderRestart(res, false);
        framed = true;
      } else if (err !== undefined) {
        status = 'ABORTED';
        detail = `The log window of the restart could not be completed: ${abortText(st, err)}`;
      } else {
        status = 'TIMEOUT';
        detail = 'The log window of the restart did not end within the scenario time budget, so it was not judged to the end.';
      }
      if (!r) extraStatuses.push(status);
      if (r) {
        r.status = status;
        r.brief = `the log window of this restart ended ${status}: ${res !== undefined ? `${res.errors.length} error(s) of ${res.resource}` : 'it was not judged to the end'}`;
      }
      failed++;
      const mine: Failure = { index: w.index, kind: 'restart', status, detail, framed, images: [] };
      if (!failure) failure = mine;
      else if (status === 'FAIL' && failure.kind !== 'restart' && failure.index > w.index) {
        // The restart came first and its window saw an error of the resource while a later step ran: name the restart.
        // The later step keeps its own report line, and the detail says it failed too.
        // Fixed text only: the brief of the later step can carry game text and this detail is shown as framed.
        mine.detail = `${detail}\n\nStep ${failure.index} (${failure.kind}) ended ${failure.status} too while this window was still open, see its line. The error may come from that step's action, look at both.`;
        mine.images = failure.images;
        if (failure.screenshotNote !== undefined) mine.screenshotNote = failure.screenshotNote;
        failure = mine;
      }
      if (opts.continueOnFail !== true) stopped = true;
    }
  };

  for (let i = 0; i < scenario.steps.length; i++) {
    const step = scenario.steps[i]!;
    if (st.windows.length > 0 && !stopped) {
      // A restart step starts a new log epoch and its own window: the window of the earlier restart ends first. A first
      // step that takes over the early restart of restart_and_verify (then) does not start a new one.
      const takesOver = i === 0 && step.do === 'restart' && priorCursor(st, step, opts.priorRestart) !== undefined;
      const restarts = step.do === 'restart' && !takesOver;
      if (restarts && st.windows.some((w) => !w.folded)) await awaitWindows(st);
      foldWindows(restarts);
    }
    if (i > 0 && !stopped && st.deferred.length > 0) {
      // Look at the deferred checks between steps, and before a restart starts a new log epoch.
      await sampleDeferred(st).catch(() => undefined);
      foldDeferred();
    }
    const base = { index: i + 1, kind: step.do, ...(step.label !== undefined ? { label: sanitizeUntrusted(step.label, 80) } : {}) };
    if (stopped) {
      reports.push({ ...base, status: 'SKIPPED', ms: 0, brief: capped ? 'skipped: the scenario time budget ran out' : 'skipped: an earlier step failed' });
      continue;
    }
    if (remaining(st) <= MIN_STEP_MS) {
      capped = true;
      stopped = true;
      reports.push({ ...base, status: 'TIMEOUT', ms: 0, brief: `the scenario time budget of ${secs(MAX_SCENARIO_MS)} ran out before this step` });
      failed++;
      failure ??= { index: i + 1, kind: step.do, status: 'TIMEOUT', detail: `The scenario used its whole time budget of ${secs(MAX_SCENARIO_MS)} before step ${i + 1}. Split it into shorter scenarios.`, framed: false, images: [] };
      continue;
    }
    const s0 = now();
    let out: StepOutcome;
    try {
      const reuse = i === 0 && step.do === 'restart' ? reusablePrior(st, step, opts.priorRestart) : undefined;
      out = reuse ?? (await runStep(st, step));
    } catch (e) {
      const text = abortText(st, e);
      out = { status: 'ABORTED', brief: `could not run: ${text.slice(0, 160)}`, detail: `The step could not run, so it says nothing about the script: ${text}` };
    }
    reports.push({ ...base, status: out.status, ms: now() - s0, brief: out.brief });
    if (out.status === 'PASS' && out.deferred) for (const d of out.deferred) st.deferred.push({ ...d, index: i + 1 });
    if (out.window) {
      const known = st.windows.find((w) => w.pending === out.window);
      if (known) known.index = i + 1;
      else st.windows.push({ index: i + 1, pending: out.window, folded: false });
    }
    if (out.game) gameTouched = true;
    if (out.status === 'PASS') {
      for (const ev of out.evidence ?? []) {
        // A game check before any input or restart only shows the state the run started in, not an effect of the script.
        if (GAME_EVIDENCE.has(ev) && !st.acted) {
          earlyProofDropped = true;
          continue;
        }
        proof.add(ev);
      }
      if (INPUT_KINDS.has(step.do) || step.do === 'restart') st.acted = true;
      continue;
    }
    failed++;
    if (!failure) {
      failure = { index: i + 1, kind: step.do, status: out.status, detail: out.detail ?? out.brief, framed: out.framed === true, images: [] };
      if (opts.screenshotOnFail === true && out.status !== 'ABORTED') await shoot(st, failure, playerOf(st, step as { player?: number }));
    }
    // A step that could not run (gate, bridge down) ends the run even with continueOnFail: later steps would hit the same wall.
    if (opts.continueOnFail !== true || out.status === 'ABORTED') stopped = true;
  }

  // Final drain: errors that arrive after the last step, with the window said in the report.
  const drain: DrainInfo = { watchedMs: 0, errors: 0, warnings: 0 };
  const failedBeforeDrain = failure !== undefined;
  if (!failure) {
    await finalDrain(st, scenario, drain).catch(() => {
      // Fixed text only: the message can carry text from the bridge or the log file.
      drain.skipped = 'the logs could not be read';
    });
    // The log window of an early restart ended with the drain, or the scenario budget did.
    foldWindows(true);
    // The deferred negative checks are judged together with the drain: one last look after the whole window was watched.
    if (st.deferred.length > 0) {
      await sampleDeferred(st).catch(() => undefined);
      foldDeferred();
    }
    if (drain.errors > 0) {
      failed++;
      const res = scenario.resource;
      const an = await analyzeWindow(ctx, problemView(st), res !== undefined ? { resource: res } : {}).catch(() => undefined);
      failure ??= {
        index: scenario.steps.length + 1,
        kind: 'drain',
        status: 'FAIL',
        detail: `Final drain: ${drain.errors} error(s)${res !== undefined ? ` of ${res}` : ''} reached the logs while or after the steps ran.\n${an ? formatIssues(an.errors, 10) : ''}`,
        framed: false,
        images: [],
      };
      if (opts.screenshotOnFail === true) await shoot(st, failure, scenario.player);
    }
  } else {
    drain.skipped = 'skipped because a step failed';
    // The restart window is judged before the verdict even then: an error in it names the restart.
    await awaitWindows(st);
    foldWindows(true);
  }
  // Deferred checks that did not get judged to the end (the scenario failed earlier, or the budget ran out first) cannot count as held.
  const watched: WatchedCheck[] = [];
  for (const d of st.deferred) {
    const w = watchedOf(st, d, !failedBeforeDrain);
    watched.push(w);
    if (w.status === 'held' && d.assertion.kind === 'noErrors') proof.add('noErrors');
    if (w.status !== 'not judged' || failedBeforeDrain) continue;
    const r = reports[w.index - 1];
    if (r && r.status === 'PASS') {
      r.status = 'TIMEOUT';
      r.brief = `a negative check could not be judged: ${w.detail ?? ''}`;
      failed++;
      failure ??= { index: w.index, kind: 'expect', status: 'TIMEOUT', detail: `expect (negative check watched alongside the next steps): ${w.what} was not judged: ${w.detail ?? ''}`, framed: false, images: [] };
    }
  }

  let status: ScenarioStatus = (failure as Failure | undefined)?.kind === 'drain' ? 'FAIL' : verdict([...reports.map((r) => r.status), ...extraStatuses], [...proof], gameTouched);
  if (earlyProofDropped) st.notes.push('game checks that passed before any input or restart step were not counted as proof: they only show the state the run started in');
  if (st.bridgeDropped > 0) {
    st.notes.push(`bridge event buffer overflow: ${st.bridgeDropped} event(s) were lost before they were read, so log checks may have missed them. Read fxserver.log with read_server_log to cover them`);
    // Lost events may hold an error: a clean result is not proven.
    if (status === 'PASS') {
      status = 'PASS_WEAK';
      st.notes.push('the verdict is PASS_WEAK instead of PASS because of the buffer overflow');
    }
  }
  if (st.evictedTotal > 0) {
    st.notes.push(
      `${st.evictedTotal} older log event(s) were dropped from the scenario window to keep it small. Their warnings and errors still counted` +
        (st.evictedLost > 0 ? `, except ${st.evictedLost} that did not fit` : '') +
        ', but log assertions only saw the newer lines',
    );
    if (st.evictedLost > 0 && (status === 'PASS' || status === 'PASS_WEAK' || status === 'SERVER_ONLY')) {
      status = 'ABORTED';
      st.notes.push('the verdict is ABORTED because some warnings or errors were lost, so the absence of errors is not proven');
    }
  }
  if (st.readCut) st.notes.push('a log read stopped at its page limit while more lines were waiting, the rest was read later or not at all');
  if (!st.sawBridge && drain.watchedMs > 0) st.notes.push('the bridge event channel did not answer: only server and F8 logs were read, and fxserver.log lags about 5 s');
  if (scenario.resource === undefined) st.notes.push('the scenario names no resource, so errors of every resource counted');
  // Errors that arrive after this verdict are shown at the top of the next verifying tool result.
  recordVerdict(ctx, { resource: scenario.resource ?? '*', label: `run_scenario${meta.name ? ` ${meta.name}` : ''}`, verdict: status, cursor: st.cursor, events: st.seen, fileLifeSeen: true });

  return {
    status,
    ...(meta.name !== undefined ? { name: meta.name } : {}),
    source: meta.source,
    sha256: meta.sha256,
    ...(scenario.resource !== undefined ? { resource: scenario.resource } : {}),
    steps: reports,
    totalMs: now() - t0,
    ...(failure ? { failure } : {}),
    failedSteps: failed,
    proof: [...proof],
    gameTouched,
    drain,
    watched,
    notes: st.notes,
  };
}

/** The resource has server JS files, or its manifest cannot be read (then it may). */
async function resourceHasServerJs(ctx: AppContext, resource: string): Promise<boolean> {
  try {
    const f = await ctx.resources.find(resource);
    const info = f.primary ?? f.all[0];
    return info ? hasServerJs(await currentManifest(ctx.resources, info)) : true;
  } catch {
    return true;
  }
}

async function finalDrain(st: State, scenario: Scenario, drain: DrainInfo): Promise<void> {
  await drainSeen(st);
  // The canary printed after the restart of this run is often due by now: look at it, so a run that is long enough gets
  // the short drain already in the first session (live: a 22 s first run still waited the full 6 s).
  if (st.sawBridge && !fastProven(st.ctx)) await (st.deps.confirmProof ?? confirmCanary)(st.ctx).catch(() => undefined);
  // The short drain is only safe when the bridge channel was proven to carry every warning and error in this session
  // (the same rule as the short restart window). Otherwise wait for the fxserver.log flush.
  // The proof must belong to the bridge that runs now (a server or mcp_bridge restart since the proof drops it).
  const proven = st.sawBridge && fastProven(st.ctx) && (await (st.deps.proofFresh ?? fastProvenFresh)(st.ctx).catch(() => false));
  // Node writes unhandled rejections of server JS only to STDERR, which reaches fxserver.log seconds later and never
  // the bridge: a proven bridge says nothing about them (same rule as the restart window).
  const js = proven && scenario.drainMs === undefined && scenario.resource !== undefined && (await resourceHasServerJs(st.ctx, scenario.resource));
  const wanted = scenario.drainMs ?? (proven && !js ? 2000 : 6000);
  drain.reason =
    scenario.drainMs !== undefined
      ? 'drainMs was given'
      : js
        ? 'full drain: the resource has server JS, and node errors reach only fxserver.log, about 5 s late'
        : proven
          ? 'short drain: the bridge channel was proven in this session'
          : 'full drain: covers the fxserver.log flush because the bridge channel is not proven in this session';
  // Negative checks watched alongside the steps need the logs watched until their windows are over.
  // The rest of the log window of a restart that returned early must be covered too.
  let windowsDone = st.windows.every((w) => w.folded || w.pending.result !== undefined || w.pending.error !== undefined);
  // Never left unhandled: the drain may stop early (a failed window) without awaiting it.
  const windowsP = windowsDone
    ? Promise.resolve()
    : awaitWindows(st).then(
        () => void (windowsDone = true),
        () => void (windowsDone = true),
      );
  const cover = Math.max(0, coverUntil(st) - st.now());
  const ms = Math.min(Math.max(wanted, cover), Math.max(0, remaining(st) - MIN_STEP_MS));
  if (cover > wanted) drain.reason = `${drain.reason}, extended to cover the window of a negative check watched alongside the steps`;
  if (scenario.drainMs === 0 && cover === 0 && windowsDone) drain.skipped = 'drainMs is 0';
  const t0 = st.now();
  // A restart window that already ended with anything but PASS decides the verdict (FAIL, TIMEOUT or ABORTED): the
  // rest of the drain cannot turn it into a pass, so it stops there.
  const windowFailed = (): boolean => st.windows.some((w) => !w.folded && (w.pending.error !== undefined || (w.pending.result !== undefined && w.pending.result.status !== 'PASS')));
  while ((st.now() - t0 < ms || !windowsDone) && !windowFailed()) {
    await st.sleep(Math.min(250, Math.max(10, ms - (st.now() - t0))));
    await drainSeen(st);
  }
  if (windowFailed()) drain.reason = `${drain.reason}, stopped early because the log window of the restart ended without a PASS`;
  else await windowsP;
  if (st.now() - t0 > ms) drain.reason = `${drain.reason}, extended to cover the rest of the log window of the restart`;
  drain.watchedMs = st.now() - t0;
  const res = scenario.resource;
  const an = await analyzeWindow(st.ctx, problemView(st), res !== undefined ? { resource: res } : {});
  drain.errors = an.totals.errors;
  drain.warnings = an.totals.warnings;
}

async function shoot(st: State, f: Failure, player: number | undefined): Promise<void> {
  try {
    const shot = await (st.deps.screenshot ?? takeScreenshots)(st.ctx, player !== undefined ? { player } : {});
    for (const i of shot.images) if (i.base64) f.images.push({ data: i.base64, mimeType: i.mimeType });
    f.screenshotNote = shot.text;
  } catch (e) {
    f.screenshotNote = `the screenshot of the failing step could not be taken: ${(e as Error).message.slice(0, 160)}`;
  }
}
