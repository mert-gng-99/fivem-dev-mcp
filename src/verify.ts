// runVerified: wraps one input action with a before/after look. It marks the logs, runs the action, waits for the logs to
// settle, then reports every error that appeared after the action, what changed in the NUI and in the player's state.
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { AppContext } from './context.js';
import type { HubEvent } from './events.js';
import { currentTool, recordVerdict } from './lateErrors.js';
import { analyzeWindow, concerns, hasServerJs, relatedResources } from './restart.js';
import { QuietRule } from './quietRule.js';
import { currentManifest } from './resources.js';
import { clearProbe, withNuiScope } from './nuiSession.js';
import type { WindowAnalysis } from './restart.js';
import { diffPlayerState, parsePlayerState } from './playerState.js';
import type { PlayerDiff, PlayerState } from './playerState.js';
import { compileLogPattern } from './tools/logTools.js';
import { formatEvent, formatIssues, json, sanitizeDeep, untrustedBlock } from './tools/common.js';
import type { Cursor } from './types.js';
import { encodeCursor, sleep } from './util.js';

/** INCOMPLETE: no error was seen, but the bridge lost events (ring overflow) in the window, so that is not proven. */
export type VerifyStatus = 'OK' | 'ERRORS' | 'NO_MATCH' | 'NOT_DELIVERED' | 'INCOMPLETE';

/** The result of the action itself. */
export interface ActionReport {
  /** False when the input never reached the game (nothing happened, nothing to wait for). */
  delivered: boolean;
  /** The path that carried it: control, command, nui, os, cdp, dom. */
  via: string;
  fallbackFrom?: string;
  fallbackReason?: string;
  /** What this tool decided: key names, ids, hold time. Safe text. */
  details: Record<string, unknown>;
  /** Numbers and words that came from the player's game or a NUI page. Always printed inside an untrusted block. */
  playerData?: unknown;
  notes?: string[];
  /** Added when the press was delivered but nothing at all showed up afterwards. */
  hintIfQuiet?: string;
  /**
   * The input reached the game, but most likely not the handler the script uses (a key that the resource binds with
   * RegisterKeyMapping, sent as controls). Without an expect match or a visible reaction the result cannot be OK.
   */
  unverified?: string;
  /**
   * The bridge writes an audit line ("input control ...", "world teleport ...") into its ring for this action. When the
   * short settle is used, not seeing that line in the window means the ring is not proven live, so the full settle runs.
   */
  auditExpected?: boolean;
}

/** One NUI frame as seen before or after the action. */
export interface UiFrame {
  name: string;
  visible: boolean;
  focused: boolean;
  /** Hash of the frame's on-screen text, when it could be read. */
  textHash?: number;
  /** The page did not answer (for example it reloaded during the read): visible and focused are unknown. */
  unread?: true;
}

export interface VerifyOptions {
  /** Default 2000 when the bridge event channel answers and the resource has no server JS, else 6000. Max 15000. */
  settleMs?: number;
  expect?: string;
  expectRegex?: boolean;
  resource?: string;
  screenshot?: boolean;
  diffPlayer?: boolean;
  player?: number;
}

export interface VerifyDeps {
  /** NUI frame summaries; undefined when the debugger port is not reachable. Failure is only a note. */
  frameSummary?: (ctx: AppContext) => Promise<UiFrame[]>;
  screenshot?: (ctx: AppContext, o: { player?: number }) => Promise<{ text: string; images: { base64?: string; mimeType: 'image/jpeg' | 'image/png' }[] }>;
  pollMs?: number;
  /** The game's own NUI focus flag (bridge probe); undefined when it could not be read. */
  nuiFocus?: (ctx: AppContext, player: number | undefined) => Promise<boolean | undefined>;
}

/** At most this many plain log lines are shown under "logs after the action". */
const MAX_LOG_LINES = 10;

export interface VerifyOutcome {
  status: VerifyStatus;
  via: string;
  text: string;
  /** Extra parts after the text (the screenshot layers). */
  images?: { data: string; mimeType: 'image/jpeg' | 'image/png' }[];
  errorCount: number;
  uiChanges: string[];
  playerDiff?: PlayerDiff;
  expectMatched?: boolean;
  /** The result in tool form. */
  result: CallToolResult;
}

const POLL_MS = 250;
const EXPECT_GRACE_MS = 300;
/** After the first error of the resource under test: how long to keep reading for its traceback lines. */
const EARLY_ERROR_GRACE_MS = 500;
const QUIET_MS = 500;
const SETTLE_CAP_MS = 15000;
/** Settle of a plain action when the bridge ring and the client log both answer (the full rule is 2000). */
export const SHORT_SETTLE_MS = 700;
const SHORT_POLL_MS = 100;
const MAX_EVENTS = 20000;

/** The bridge logs every accepted input itself ("input control 38,46,51 100ms player 1", "world teleport player 1"): that line is not a reaction. */
export function isAuditLine(e: HubEvent): boolean {
  return e.source === 'bridge' && /^(input (control|command|probe) |world [a-zA-Z]+ player [0-9]+$)/.test(e.text);
}

export function diffUi(before: UiFrame[], after: UiFrame[]): string[] {
  const out: string[] = [];
  const b = new Map(before.map((f) => [f.name, f]));
  const a = new Map(after.map((f) => [f.name, f]));
  for (const [name, f] of a) {
    const was = b.get(name);
    // A page that did not answer on either side has no known state: no opened or closed claim for it.
    // It is not listed as a change: a change would count as a reaction to the action.
    if (f.unread === true || was?.unread === true) continue;
    if (f.visible && !was?.visible) out.push(`opened: ${name}`);
    else if (!f.visible && was?.visible) out.push(`closed: ${name}`);
    // A menu that redraws its items (a sub menu) stays visible: only its text tells the change.
    else if (f.visible && was?.visible && f.textHash !== undefined && was.textHash !== undefined && f.textHash !== was.textHash) out.push(`content changed: ${name}`);
  }
  for (const [name, f] of b) if (f.visible && !a.has(name)) out.push(`closed: ${name}`);
  if (before.some((f) => f.unread === true) || after.some((f) => f.unread === true)) {
    // Focus of an unread page is unknown: comparing it would invent a focus move.
    return out;
  }
  const fb = before.find((f) => f.focused)?.name;
  const fa = after.find((f) => f.focused)?.name;
  if (fb !== fa) out.push(`focus moved: ${fb ?? '(none)'} -> ${fa ?? '(none)'}`);
  return out;
}

async function defaultFrameSummary(ctx: AppContext): Promise<UiFrame[]> {
  const { uiFrames } = await import('./nuiActions.js');
  return uiFrames(ctx);
}

async function defaultScreenshot(ctx: AppContext, o: { player?: number }): Promise<{ text: string; images: { base64?: string; mimeType: 'image/jpeg' | 'image/png' }[] }> {
  const { takeScreenshots } = await import('./tools/gameTools.js');
  return takeScreenshots(ctx, o.player !== undefined ? { player: o.player } : {});
}

async function defaultNuiFocus(ctx: AppContext, player: number | undefined): Promise<boolean | undefined> {
  const { probeAndStash } = await import('./inputBridge.js');
  const p = await probeAndStash(ctx, player);
  return p.ok && typeof p.probe.nuiFocused === 'boolean' ? p.probe.nuiFocused : undefined;
}

/**
 * Plain (not error, not warning) lines from the action window, so a print the script makes on success shows up even
 * without expect. With a resource, only that resource's lines. The same text from two channels is shown once.
 */
export function plainLogLines(events: HubEvent[], resource?: string): { lines: string[]; total: number } {
  const seen = new Set<string>();
  const out: string[] = [];
  let total = 0;
  for (const e of events) {
    if (e.level === 'error' || e.level === 'warn') continue;
    if (resource !== undefined) {
      const r = resource.toLowerCase();
      // FXServer cuts "script:<name>" channel tags to 20 characters.
      const mine = (e.resource ?? '').toLowerCase() === r || (e.channel ?? '').toLowerCase() === `script:${r}`.slice(0, 20);
      if (!mine) continue;
    }
    const text = e.text.trim();
    if (text === '' || /^(Started|Starting|Stopping|Stopped) resource /.test(text)) continue;
    const key = text.slice(0, 300);
    if (seen.has(key)) continue;
    seen.add(key);
    total++;
    if (out.length < MAX_LOG_LINES) out.push(`[${e.source}${e.resource ? ` ${e.resource}` : ''}] ${text.slice(0, 200)}`);
  }
  return { lines: out, total };
}

async function readState(ctx: AppContext, player: number | undefined): Promise<PlayerState> {
  const r = await ctx.bridge.player({ action: 'get', ...(player !== undefined ? { player } : {}) });
  return parsePlayerState(r.data);
}

/**
 * One verified action. The whole call shares one NUI debugger session (the before look, the action and the after look),
 * which is closed when the call ends.
 */
export function runVerified(ctx: AppContext, opts: VerifyOptions, action: () => Promise<ActionReport>, deps: VerifyDeps = {}): Promise<VerifyOutcome> {
  return withNuiScope(() => runVerifiedIn(ctx, opts, action, deps));
}

/** The resource under test: which lines extend the settle timer, and whether it has server JS. */
async function planResource(ctx: AppContext, res: string | undefined): Promise<{ quietRule: QuietRule | undefined; serverJs: boolean }> {
  if (res === undefined) return { quietRule: undefined, serverJs: false };
  let related: Set<string> | undefined;
  let serverJs = false;
  try {
    const f = await ctx.resources.find(res);
    const info = f.primary ?? f.all[0];
    if (info) {
      const manifest = await currentManifest(ctx.resources, info);
      related = await relatedResources(ctx, res, manifest);
      serverJs = hasServerJs(manifest);
    }
  } catch {
    related = undefined;
  }
  // The settle timer is extended only by lines of the resource under test, warnings or errors of no resource and errors
  // of related resources. Without a resource every line counts, as before.
  return { quietRule: new QuietRule((e) => concerns(e, res), related), serverJs };
}

async function runVerifiedIn(
  ctx: AppContext,
  opts: VerifyOptions,
  action: () => Promise<ActionReport>,
  deps: VerifyDeps,
): Promise<VerifyOutcome> {
  const notes: string[] = [];
  const matcher = opts.expect !== undefined ? compileLogPattern(opts.expect, opts.expectRegex ?? false) : undefined;
  const summary = deps.frameSummary ?? defaultFrameSummary;
  const focusOf = deps.nuiFocus ?? defaultNuiFocus;
  clearProbe();

  // (a) player state, (b) NUI frames and the game's NUI focus flag, and the resource plan before the action. They are
  // independent reads, so they run together.
  const [beforeState, focusBefore, uiBefore, resourcePlan] = await Promise.all([
    opts.diffPlayer
      ? readState(ctx, opts.player).catch((e: unknown) => {
          notes.push(`diffPlayer: could not read the player state before the action: ${(e as Error).message}`);
          return undefined;
        })
      : Promise.resolve(undefined),
    focusOf(ctx, opts.player).catch(() => undefined),
    // NUI debugger not reachable: no UI diff, nothing to note unless it was needed
    summary(ctx).catch(() => undefined),
    planResource(ctx, opts.resource),
  ]);
  const quietRule = resourcePlan.quietRule;
  // Node writes unhandled rejections of server JS only to STDERR, which reaches fxserver.log about 5 s late and never
  // the bridge, so a resource with server JS gets the full settle time even with a live bridge.
  const serverJs = resourcePlan.serverJs;
  // The short settle needs a plain action: with expect, diffPlayer or a screenshot the caller waits for a result, and
  // the answer must not be read before a slow handler has had its time.
  const shortAllowed = opts.settleMs === undefined && matcher === undefined && opts.diffPlayer !== true && opts.screenshot !== true && !serverJs;
  let poll = deps.pollMs ?? POLL_MS;
  let settleRule: 'full' | 'short' = 'full';
  let auditSeen = false;
  let auditMissing = false;
  // (c) mark
  let cursor: Cursor = await ctx.hub.mark();
  // (d) action
  const report = await action();
  notes.push(...(report.notes ?? []));

  const collected: HubEvent[] = [];
  let expectEvent: HubEvent | undefined;
  let sawBridge = false;
  let settleUsed = 0;
  let settleAsked = 0;
  let endedBy: 'settle' | 'expect' | 'error' | 'flood' | 'none' = 'none';
  let bridgeDropped = 0;
  if (report.delivered) {
    // (e) poll until the settle time has passed
    const t0 = Date.now();
    let lastNew = 0;
    let matchedAt: number | undefined;
    let settle = opts.settleMs;
    let errorAt: number | undefined;
    for (;;) {
      const r = await ctx.hub.read(cursor, { limit: 1000, bridgeConsole: 'include', dedupServer: false });
      cursor = r.cursor;
      if (settle === undefined) {
        if (shortAllowed && r.channels.bridge && r.channels.client !== 'none') {
          // The bridge ring (about 0.1 s lag) and the client log both answer: lines of a failing handler show up within
          // a fraction of a second, so the fixed 2 s is not needed. Later errors reach the late ledger.
          settle = SHORT_SETTLE_MS;
          settleRule = 'short';
          if (deps.pollMs === undefined) poll = SHORT_POLL_MS;
        } else settle = Math.min(r.channels.bridge && !serverJs ? 2000 : 6000, SETTLE_CAP_MS);
      } else if (settleRule === 'short' && (!r.channels.bridge || r.channels.client === 'none')) {
        // A live channel dropped out after the first read: the short rule no longer holds, use the full one.
        settleRule = 'full';
        settle = Math.min(r.channels.bridge ? 2000 : 6000, SETTLE_CAP_MS);
        if (deps.pollMs === undefined) poll = POLL_MS;
        notes.push('a live log channel stopped answering during the short settle, so the full settle was used');
      }
      if (r.events.some(isAuditLine)) auditSeen = true;
      settleAsked = settle;
      sawBridge ||= r.channels.bridge;
      bridgeDropped += r.bridgeDropped ?? 0;
      const fresh = r.events.filter((e) => !isAuditLine(e));
      if (fresh.length > 0) {
        collected.push(...fresh);
        if (!quietRule || fresh.filter((e) => quietRule!.judge(e) !== undefined).length > 0) lastNew = Date.now();
        // An error of the resource under test makes the verdict ERRORS whatever follows: wait a short grace for its
        // traceback lines and stop. Never for warnings, and only with a resource (without one, whose error is it?).
        if (opts.resource !== undefined && errorAt === undefined && fresh.some((e) => e.level === 'error' && concerns(e, opts.resource!))) errorAt = Date.now();
        if (matcher && !expectEvent) {
          expectEvent = fresh.find((e) => matcher.test(e.text.slice(0, 2000)) || (e.trace ?? []).some((t) => matcher.test(t.slice(0, 2000))));
          if (expectEvent) matchedAt = Date.now();
        }
      }
      const now = Date.now();
      if (collected.length >= MAX_EVENTS) {
        notes.push(`log flooded (${collected.length} events read): stopped reading early`);
        endedBy = 'flood';
        break;
      }
      if (errorAt !== undefined && now - errorAt >= EARLY_ERROR_GRACE_MS) {
        endedBy = 'error';
        break;
      }
      if (matchedAt !== undefined && now - matchedAt >= EXPECT_GRACE_MS) {
        endedBy = 'expect';
        break;
      }
      // New lines keep the window open until they stop, but never past twice the settle time (cap 15 s).
      if (now >= t0 + Math.min(settle * 2, SETTLE_CAP_MS)) {
        endedBy = 'settle';
        break;
      }
      if (now >= t0 + settle && now - lastNew >= QUIET_MS) {
        if (settleRule === 'short' && report.auditExpected === true && !auditSeen) {
          // The bridge writes a line for this action. Not seeing it means the ring is not proven live: use the full wait.
          settleRule = 'full';
          auditMissing = true;
          settle = 2000;
          settleAsked = settle;
          poll = deps.pollMs ?? POLL_MS;
          continue;
        }
        endedBy = 'settle';
        break;
      }
      if (r.hasMore) continue;
      await sleep(poll);
    }
    settleUsed = Date.now() - t0;
  }

  // (f) errors after the action and (g) the after look. Independent reads, so they run together.
  const emptyAnalysis: WindowAnalysis = { errors: [], warnings: [], unrelated: [], omitted: { errors: 0, warnings: 0 }, totals: { errors: 0, warnings: 0, unrelated: 0, unrelatedErrors: 0 } };
  const afterPlayer = opts.player ?? beforeState?.source;
  const [analysis, playerDiff, uiDiff, focusAfter] = await Promise.all([
    report.delivered ? analyzeWindow(ctx, collected, opts.resource !== undefined ? { resource: opts.resource } : {}) : Promise.resolve(emptyAnalysis),
    (async (): Promise<PlayerDiff | undefined> => {
      if (!report.delivered || !opts.diffPlayer || !beforeState) return undefined;
      try {
        return diffPlayerState(beforeState, await readState(ctx, opts.player ?? beforeState.source));
      } catch (e) {
        notes.push(`diffPlayer: could not read the player state after the action: ${(e as Error).message}`);
        return undefined;
      }
    })(),
    (async (): Promise<string[]> => {
      if (!report.delivered || !uiBefore) return [];
      try {
        return diffUi(uiBefore, await summary(ctx));
      } catch {
        notes.push('the NUI frames could not be read after the action');
        return [];
      }
    })(),
    // The game's flag is the real answer to "does a page take the mouse and keys". A frame keeps DOM focus after its
    // panel hides, so the frame diff alone can miss a close.
    report.delivered && focusBefore !== undefined ? focusOf(ctx, afterPlayer).catch(() => undefined) : Promise.resolve(undefined),
  ]);
  const uiChanges: string[] = uiDiff;
  if (focusAfter !== undefined && focusAfter !== focusBefore) {
    uiChanges.push(focusAfter ? 'game NUI focus taken (a page now gets the mouse and keys)' : 'game NUI focus released (no page gets the mouse and keys)');
  }

  // (h) screenshot
  const images: { data: string; mimeType: 'image/jpeg' | 'image/png' }[] = [];
  let shotCaption: string | undefined;
  if (opts.screenshot) {
    try {
      const shot = await (deps.screenshot ?? defaultScreenshot)(ctx, opts.player !== undefined ? { player: opts.player } : {});
      shotCaption = shot.text;
      for (const i of shot.images) if (i.base64) images.push({ data: i.base64, mimeType: i.mimeType });
    } catch (e) {
      notes.push(`screenshot failed: ${(e as Error).message}`);
    }
  }

  const errorCount = analysis.totals.errors;
  let status: VerifyStatus;
  if (!report.delivered) status = 'NOT_DELIVERED';
  else if (errorCount > 0) status = 'ERRORS';
  else if (matcher && !expectEvent) status = 'NO_MATCH';
  // Lost bridge events may hold the error: OK cannot be claimed.
  else if (bridgeDropped > 0) status = 'INCOMPLETE';
  else status = 'OK';
  if (report.delivered && report.unverified) {
    notes.unshift(report.unverified);
    // Only a reaction says the press did something: a matched expect, a UI change or a player change.
    const reacted = expectEvent !== undefined || uiChanges.length > 0 || (playerDiff !== undefined && !playerDiff.empty);
    if (status === 'OK' && !reacted) status = 'INCOMPLETE';
  }

  const quiet = report.delivered && collected.length === 0 && uiChanges.length === 0 && (!playerDiff || playerDiff.empty);
  if (quiet && report.hintIfQuiet) notes.push(report.hintIfQuiet);
  if (report.delivered && !sawBridge && settleUsed > 0) notes.push('the bridge event channel did not answer: only server and F8 logs were checked');
  if (report.delivered && settleRule === 'short') {
    notes.push(`short settle (${SHORT_SETTLE_MS} ms): the bridge ring and the client log both answer, so a failing handler shows up within about 0.1 s. A handler that fails later is not in this result: it shows under LATE ERRORS at the top of the next verifying call. Pass settleMs to wait longer`);
  }
  // The window ended before the full settle time: an expect match ends it early too. A handler that fails later is
  // not in this result, so an OK says so in its head line and the late ledger shows the error on the next call.
  const expectCut = report.delivered && endedBy === 'expect' && settleUsed < settleAsked;
  if (expectCut) {
    notes.push(`the window ended ${EXPECT_GRACE_MS} ms after the expect line (${settleUsed} of ${settleAsked} ms watched): a handler that fails later is not in this result. It shows under LATE ERRORS at the top of the next verifying call. To watch the whole window, call again without expect and with settleMs`);
  }
  const shortWindow = report.delivered && status === 'OK' && (settleRule === 'short' || expectCut);
  if (report.delivered && auditMissing) notes.push('the bridge ring did not show the audit line of this action in the short window, so the full 2000 ms settle was used');
  if (bridgeDropped > 0) {
    notes.push(`bridge event buffer overflow: ${bridgeDropped} event(s) were lost before they were read, so errors in them were not seen. Read fxserver.log with read_server_log to cover them`);
  }
  if (report.delivered && endedBy === 'error') {
    notes.push(`watched ${settleUsed} ms: the window ended ${EARLY_ERROR_GRACE_MS} ms after the first error of ${opts.resource}, later lines were not watched. Late errors appear at the top of the next verifying tool result`);
  }
  if (report.delivered) {
    // Errors that reach the logs after this window are shown by the next verifying tool.
    recordVerdict(ctx, {
      resource: opts.resource ?? '*',
      label: `${currentTool() ?? 'input tool'}${opts.resource !== undefined ? ` ${opts.resource}` : ''}`,
      verdict: status,
      cursor,
      events: collected,
      fileLifeSeen: true,
      // The result lists the errors of other resources too.
      shownAll: true,
    });
  }

  // ---- render
  const fallback = report.fallbackFrom ? ` (fallback from ${report.fallbackFrom}${report.fallbackReason ? `: ${report.fallbackReason}` : ''})` : '';
  const lines: string[] = [`RESULT ${status} via ${report.via}${fallback}${shortWindow ? ` (short window ${settleUsed} ms, later errors show under LATE ERRORS)` : ''}`];
  lines.push(json({ ...report.details, via: report.via, delivered: report.delivered, waitedMs: settleUsed, ...(report.delivered ? { settleMs: settleAsked, endedBy } : {}), ...(settleRule === 'short' ? { settleRule: 'short' } : expectCut ? { settleRule: 'expect' } : {}), ...(report.delivered && quietRule ? { settleTimerIgnoredLines: quietRule.counts.ignored } : {}) }));
  if (report.playerData !== undefined) {
    lines.push('Numbers below come from the player\'s game or a NUI page: untrusted.');
    lines.push(untrustedBlock('input result', json(sanitizeDeep(report.playerData, 500)), 600));
  }
  if (report.delivered) {
    lines.push(`errors after the action: ${errorCount}${analysis.omitted.errors > 0 ? ` (showing ${analysis.errors.length})` : ''}`);
    if (analysis.errors.length > 0) lines.push(untrustedBlock('errors after the action', formatIssues(analysis.errors), 2200));
    if (analysis.warnings.length > 0) lines.push(`warnings: ${analysis.totals.warnings}`, untrustedBlock('warnings after the action', formatIssues(analysis.warnings), 2200));
    if (opts.resource !== undefined) {
      lines.push(`otherErrors (not from ${opts.resource}): ${analysis.totals.unrelatedErrors}`);
      const others = analysis.unrelated.filter((i) => i.level === 'error');
      if (others.length > 0) lines.push(untrustedBlock('other errors', formatIssues(others, 10), 2200));
    }
    if (matcher) {
      lines.push(
        expectEvent
          ? `expect matched: ${untrustedBlock('expect match', formatEvent(expectEvent), 2200)}`
          : `expect "${opts.expect!.slice(0, 80).replace(/[\r\n]/g, ' ')}" did not appear in ${settleUsed} ms`,
      );
    }
    if (opts.diffPlayer) {
      lines.push(playerDiff ? `player diff:\n${untrustedBlock('player diff', json(sanitizeDeep(playerDiff, 256)))}` : 'player diff: not available');
    }
    if (uiBefore || focusAfter !== undefined) {
      lines.push(uiChanges.length > 0 ? `ui changes:\n${untrustedBlock('ui changes', uiChanges.join('\n'))}` : 'ui changes: none seen');
    }
    if (focusAfter !== undefined) lines.push(`game NUI focus after the action: ${focusAfter}`);
    const plain = plainLogLines(collected, opts.resource);
    if (plain.total > 0) {
      lines.push(
        `logs after the action${opts.resource !== undefined ? ` (${opts.resource})` : ''}: ${plain.total}${plain.total > plain.lines.length ? ` (showing ${plain.lines.length})` : ''}`,
        untrustedBlock('logs after the action', plain.lines.join('\n'), 2400),
      );
    }
    if (status === 'OK' && !opts.diffPlayer) {
      notes.push('OK only means no error was logged. To check that money, items or the job changed the way the script intends, pass diffPlayer true (or use player snapshot and diff)');
    }
  }
  lines.push(`next_cursor: ${encodeCursor(cursor)}`);
  for (const n of notes) lines.push(`note: ${n.replace(/\s+/g, ' ')}`);
  if (shotCaption) lines.push(shotCaption);
  const text = lines.join('\n');
  const content: CallToolResult['content'] = [{ type: 'text', text }];
  for (const image of images) content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
  return {
    status,
    via: report.via,
    text,
    ...(images.length > 0 ? { images } : {}),
    errorCount,
    uiChanges,
    ...(playerDiff ? { playerDiff } : {}),
    ...(matcher ? { expectMatched: expectEvent !== undefined } : {}),
    result: { content },
  };
}
