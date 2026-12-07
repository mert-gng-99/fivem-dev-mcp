// runVerified: wraps one input action with a before/after look. It marks the logs, runs the action, waits for the logs to
// settle, then reports every error that appeared after the action, what changed in the NUI and in the player's state.
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { AppContext } from './context.js';
import type { HubEvent } from './events.js';
import { analyzeWindow } from './restart.js';
import type { WindowAnalysis } from './restart.js';
import { diffPlayerState, parsePlayerState } from './playerState.js';
import type { PlayerDiff, PlayerState } from './playerState.js';
import { compileLogPattern } from './tools/logTools.js';
import { formatEvent, formatIssues, json, sanitizeDeep, untrustedBlock } from './tools/common.js';
import type { Cursor } from './types.js';
import { encodeCursor, sleep } from './util.js';

export type VerifyStatus = 'OK' | 'ERRORS' | 'NO_MATCH' | 'NOT_DELIVERED';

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
}

/** One NUI frame as seen before or after the action. */
export interface UiFrame {
  name: string;
  visible: boolean;
  focused: boolean;
  /** Hash of the frame's on-screen text, when it could be read. */
  textHash?: number;
}

export interface VerifyOptions {
  /** Default 2000 when the bridge event channel answers, else 6000. Max 15000. */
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
const QUIET_MS = 500;
const SETTLE_CAP_MS = 15000;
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
    if (f.visible && !was?.visible) out.push(`opened: ${name}`);
    else if (!f.visible && was?.visible) out.push(`closed: ${name}`);
    // A menu that redraws its items (a sub menu) stays visible: only its text tells the change.
    else if (f.visible && was?.visible && f.textHash !== undefined && was.textHash !== undefined && f.textHash !== was.textHash) out.push(`content changed: ${name}`);
  }
  for (const [name, f] of b) if (f.visible && !a.has(name)) out.push(`closed: ${name}`);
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
  const { probeBridge } = await import('./inputBridge.js');
  const p = await probeBridge(ctx, player);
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

export async function runVerified(
  ctx: AppContext,
  opts: VerifyOptions,
  action: () => Promise<ActionReport>,
  deps: VerifyDeps = {},
): Promise<VerifyOutcome> {
  const notes: string[] = [];
  const poll = deps.pollMs ?? POLL_MS;
  const matcher = opts.expect !== undefined ? compileLogPattern(opts.expect, opts.expectRegex ?? false) : undefined;
  const summary = deps.frameSummary ?? defaultFrameSummary;

  // (a) player state before
  let beforeState: PlayerState | undefined;
  if (opts.diffPlayer) {
    try {
      beforeState = await readState(ctx, opts.player);
    } catch (e) {
      notes.push(`diffPlayer: could not read the player state before the action: ${(e as Error).message}`);
    }
  }
  // (b) NUI frames and the game's NUI focus flag before
  const focusOf = deps.nuiFocus ?? defaultNuiFocus;
  const focusBefore = await focusOf(ctx, opts.player).catch(() => undefined);
  let uiBefore: UiFrame[] | undefined;
  try {
    uiBefore = await summary(ctx);
  } catch {
    // NUI debugger not reachable: no UI diff, nothing to note unless it was needed
  }
  // (c) mark
  let cursor: Cursor = await ctx.hub.mark();
  // (d) action
  const report = await action();
  notes.push(...(report.notes ?? []));

  const collected: HubEvent[] = [];
  let expectEvent: HubEvent | undefined;
  let sawBridge = false;
  let settleUsed = 0;
  if (report.delivered) {
    // (e) poll until the settle time has passed
    const t0 = Date.now();
    let lastNew = 0;
    let matchedAt: number | undefined;
    let settle = opts.settleMs;
    for (;;) {
      const r = await ctx.hub.read(cursor, { limit: 1000, bridgeConsole: 'include', dedupServer: false });
      cursor = r.cursor;
      if (settle === undefined) settle = Math.min(r.channels.bridge ? 2000 : 6000, SETTLE_CAP_MS);
      sawBridge ||= r.channels.bridge;
      const fresh = r.events.filter((e) => !isAuditLine(e));
      if (fresh.length > 0) {
        collected.push(...fresh);
        lastNew = Date.now();
        if (matcher && !expectEvent) {
          expectEvent = fresh.find((e) => matcher.test(e.text.slice(0, 2000)) || (e.trace ?? []).some((t) => matcher.test(t.slice(0, 2000))));
          if (expectEvent) matchedAt = Date.now();
        }
      }
      const now = Date.now();
      if (collected.length >= MAX_EVENTS) {
        notes.push(`log flooded (${collected.length} events read): stopped reading early`);
        break;
      }
      if (matchedAt !== undefined && now - matchedAt >= EXPECT_GRACE_MS) break;
      // New lines keep the window open until they stop, but never past twice the settle time (cap 15 s).
      if (now >= t0 + Math.min(settle * 2, SETTLE_CAP_MS)) break;
      if (now >= t0 + settle && now - lastNew >= QUIET_MS) break;
      if (r.hasMore) continue;
      await sleep(poll);
    }
    settleUsed = Date.now() - t0;
  }

  // (f) errors after the action
  const analysis: WindowAnalysis = report.delivered
    ? await analyzeWindow(ctx, collected, opts.resource !== undefined ? { resource: opts.resource } : {})
    : { errors: [], warnings: [], unrelated: [], omitted: { errors: 0, warnings: 0 }, totals: { errors: 0, warnings: 0, unrelated: 0, unrelatedErrors: 0 } };

  // (g) after state and UI
  let playerDiff: PlayerDiff | undefined;
  if (report.delivered && opts.diffPlayer && beforeState) {
    try {
      playerDiff = diffPlayerState(beforeState, await readState(ctx, opts.player ?? beforeState.source));
    } catch (e) {
      notes.push(`diffPlayer: could not read the player state after the action: ${(e as Error).message}`);
    }
  }
  let uiChanges: string[] = [];
  if (report.delivered && uiBefore) {
    try {
      uiChanges = diffUi(uiBefore, await summary(ctx));
    } catch {
      notes.push('the NUI frames could not be read after the action');
    }
  }
  // The game's flag is the real answer to "does a page take the mouse and keys". A frame keeps DOM focus after its
  // panel hides, so the frame diff alone can miss a close.
  let focusAfter: boolean | undefined;
  if (report.delivered && focusBefore !== undefined) {
    focusAfter = await focusOf(ctx, opts.player ?? beforeState?.source).catch(() => undefined);
    if (focusAfter !== undefined && focusAfter !== focusBefore) {
      uiChanges.push(focusAfter ? 'game NUI focus taken (a page now gets the mouse and keys)' : 'game NUI focus released (no page gets the mouse and keys)');
    }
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
  else status = 'OK';

  const quiet = report.delivered && collected.length === 0 && uiChanges.length === 0 && (!playerDiff || playerDiff.empty);
  if (quiet && report.hintIfQuiet) notes.push(report.hintIfQuiet);
  if (report.delivered && !sawBridge && settleUsed > 0) notes.push('the bridge event channel did not answer: only server and F8 logs were checked');

  // ---- render
  const fallback = report.fallbackFrom ? ` (fallback from ${report.fallbackFrom}${report.fallbackReason ? `: ${report.fallbackReason}` : ''})` : '';
  const lines: string[] = [`RESULT ${status} via ${report.via}${fallback}`];
  lines.push(json({ ...report.details, via: report.via, delivered: report.delivered, waitedMs: settleUsed }));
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
