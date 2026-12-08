// How a restart_and_verify result is written as text. Shared by the tool and by run_scenario, which shows it for a failing restart step.
import type { Issue, RestartResult } from '../restart.js';
import { sanitizeDeep, untrustedBlock } from './common.js';

/**
 * Issues of other resources (duplicate folders, missing manifests and the like that "refresh" prints on every run)
 * as a count and the first 3 lines, errors first. They repeat on every restart and are rarely about the change.
 */
export function summarizeUnrelated(list: Issue[]): { total: number; errors: number; warnings: number; first: string[]; more: string } | [] {
  if (list.length === 0) return [];
  const errors = list.filter((i) => i.level === 'error');
  const ordered = [...errors, ...list.filter((i) => i.level !== 'error')];
  return {
    total: list.length,
    errors: errors.length,
    warnings: list.length - errors.length,
    first: ordered.slice(0, 3).map((i) => `${i.level}${i.resource ? ` ${i.resource}` : ''}: ${i.text.replace(/\s+/g, ' ').slice(0, 160)}`),
    more: 'pass verbose true to list them all',
  };
}

/**
 * Field order of the result object: what says how far the verdict can be trusted (window, gaps, overflow, cursor, tests)
 * comes before the long error lists, so a cut can only ever shorten the errors.
 */
const FIELD_ORDER = [
  'status', 'resource', 'resourceDir', 'started', 'startSignal', 'clientStart', 'window', 'hungStart', 'bridgeGap', 'bridgeRingOverflow', 'cursor',
  'tests', 'channels', 'coverage', 'notes', 'oldInstanceErrors', 'omitted', 'phaseMs', 'elapsedMs', 'errors', 'warnings', 'unrelated',
];
/** Per line cap inside the untrusted block. Each top-level field is its own line, so only that field can be cut. */
const LINE_CAP = 4200;

/** Compact JSON with one top-level field per line (still valid JSON), honesty fields first. */
export function restartJson(v: Record<string, unknown>): string {
  const keys = [...FIELD_ORDER.filter((k) => k in v), ...Object.keys(v).filter((k) => !FIELD_ORDER.includes(k))].filter((k) => v[k] !== undefined);
  return `{\n${keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(v[k])}`).join(',\n')}\n}`;
}

/** The word at the start of the head line. The status value itself stays PASS, so callers that compare it keep working. */
export function statusWord(r: Pick<RestartResult, 'status' | 'serverOnly'>): string {
  return r.status === 'PASS' && r.serverOnly === true ? 'PASS_SERVER_ONLY' : r.status;
}

/**
 * A PASS with nothing weak in it: full window, no error, warning, gap, overflow, hang, old instance error, omitted
 * issue, error of another resource or failed test, and the client side not skipped. Only then the body is shortened.
 * Anything else prints every field as before.
 */
function isPlainPass(r: RestartResult): boolean {
  if (r.status !== 'PASS' || r.serverOnly === true) return false;
  // A short (fast) window that ended quiet is compact too: its head line keeps the short window token and sentence.
  if ((r.window?.mode !== 'full' && r.window?.mode !== 'fast') || r.window.endedBy !== 'quiet') return false;
  if (r.errors.length > 0 || r.warnings.length > 0 || r.omitted) return false;
  if (r.hungStart || r.bridgeGap || r.bridgeRingOverflow || (r.oldInstanceErrors?.length ?? 0) > 0) return false;
  if (r.unrelated.some((i) => i.level === 'error')) return false;
  if (r.tests && ('error' in r.tests || r.tests.status !== 'PASS')) return false;
  if ((r.precheck?.missingTotal ?? 0) > 0) return false;
  if (!r.channels?.server || !r.channels.bridge) return false;
  return true;
}

/** The body of a plain PASS: the fields that identify the result, the window and the timings. Nothing is dropped that says less than PASS. */
function compactPass(r: RestartResult): Record<string, unknown> {
  const w = r.window;
  return {
    status: r.status,
    resource: r.resource,
    started: r.started,
    ...(r.clientStart !== undefined ? { clientStart: r.clientStart } : {}),
    // A canary the bridge refused (rate limit) is why the window was full: say so, else the slow result looks unexplained.
    // The reason stays for a short window (it says why the proof allowed it) and when a rate limited canary made the window full.
    window: {
      mode: w.mode,
      quietMs: w.quietMs,
      watchedAfterStartMs: w.watchedAfterStartMs,
      endedBy: w.endedBy,
      // The first sentence part is enough to say why the short window was allowed. verbose true prints all of it.
      ...(w.mode === 'fast' || /rate limited/i.test(w.reason) ? { reason: oneLine(w.reason, 140) } : {}),
      // How the server JS rule was decided (barrier confirmed, fixed rule or off) stays visible.
      ...(w.flushBarrier ? { flushBarrier: w.flushBarrier } : {}),
    },
    // Lua check warnings and a client channel that was not watched are not errors, but they are never dropped.
    ...(r.precheck.warnings > 0 ? { precheck: { files: r.precheck.files, warnings: r.precheck.warnings } } : {}),
    ...(!r.channels.client ? { channels: r.channels } : {}),
    ...(r.tests ? { tests: r.tests } : {}),
    ...(r.notes.length > 0 ? { notes: r.notes } : {}),
    phaseMs: r.phaseMs,
    elapsedMs: r.elapsedMs,
    cursor: r.cursor,
  };
}

const secs1 = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const oneLine = (t: string, max: number): string => (t.replace(/\s+/g, ' ').trim().length > max ? `${t.replace(/\s+/g, ' ').trim().slice(0, max)}...` : t.replace(/\s+/g, ' ').trim());

/** The window sentence of a compact PASS: said once, with the token of a short window. */
function compactWindowSentence(r: RestartResult): string {
  const w = r.window;
  const later = 'Errors that arrive after this result are listed at the top of the next verifying tool result.';
  if (w.mode === 'fast') {
    return `Log window: SHORT, ${secs1(w.quietMs)} quiet after the bridge start signal, watched ${secs1(w.watchedAfterStartMs)} after the start. Pass thorough true for the full window. ${later}`;
  }
  return `Log window: full, ${secs1(w.quietMs)} quiet after the start signal, watched ${secs1(w.watchedAfterStartMs)} after the start. ${later}`;
}

/** What the coverage text says about the channels, without the window sentences that follow it. */
function coverageHead(r: RestartResult): string {
  const i = r.coverage.indexOf(' Log window:');
  return (i >= 0 ? r.coverage.slice(0, i) : r.coverage.startsWith('Log window:') ? '' : r.coverage).trim();
}

/** The most useful error of a FAIL: the first one that has a file and a line. */
function leadError(r: RestartResult): Issue | undefined {
  return r.errors.find((e) => e.file !== undefined && e.line !== undefined) ?? r.errors[0];
}

/** A FAIL is shown short unless verbose: the lead error with file, line and code first, at most 3 errors, the honesty fields kept. */
function compactFail(r: RestartResult): Record<string, unknown> {
  // The lead error keeps its trace and the code around it. The others get their place and text only.
  const clip = (i: Issue, full: boolean): Record<string, unknown> => ({
    level: i.level,
    ...(i.resource ? { resource: i.resource } : {}),
    text: oneLine(i.text, full ? 180 : 140),
    ...(i.file ? { file: i.file } : {}),
    ...(i.line !== undefined ? { line: i.line } : {}),
    ...(full && i.trace && i.trace.length > 0 ? { trace: i.trace.slice(0, 2).map((t) => oneLine(t, 100)) } : {}),
    ...(full && i.location ? { code: { file: i.location.absPath, line: i.location.line, context: i.location.context.slice(0, 4).map((c) => oneLine(c, 70)) } } : {}),
  });
  const lead = leadError(r);
  const errors = lead ? [lead, ...r.errors.filter((e) => e !== lead)].slice(0, 2) : [];
  const more = r.errors.length + (r.omitted?.errors ?? 0) - errors.length;
  const w = r.window;
  return {
    status: r.status,
    resource: r.resource,
    started: r.started,
    ...(r.startSignal ? { startSignal: r.startSignal } : {}),
    ...(r.clientStart !== undefined ? { clientStart: r.clientStart } : {}),
    errors: errors.map((e, i) => clip(e, i === 0)),
    ...(more > 0 ? { moreErrors: `${more} more error(s), pass verbose true or use read_server_log with resource="${r.resource}"` } : {}),
    ...(r.warnings.length > 0 ? { warnings: r.warnings.slice(0, 2).map((w) => clip(w, false)), ...(r.warnings.length > 2 ? { moreWarnings: r.warnings.length - 2 } : {}) } : {}),
    ...(r.hungStart ? { hungStart: r.hungStart } : {}),
    ...(r.bridgeGap ? { bridgeGap: r.bridgeGap } : {}),
    ...(r.bridgeRingOverflow ? { bridgeRingOverflow: r.bridgeRingOverflow } : {}),
    ...(r.unrelated.some((i) => i.level === 'error') ? { unrelated: summarizeUnrelated(r.unrelated) } : {}),
    ...((r.oldInstanceErrors?.length ?? 0) > 0 ? { oldInstanceErrors: r.oldInstanceErrors!.slice(0, 2).map((o) => clip(o, false)) } : {}),
    ...(r.tests ? { tests: r.tests } : {}),
    window: { mode: w.mode, quietMs: w.quietMs, watchedAfterStartMs: w.watchedAfterStartMs, endedBy: w.endedBy },
    ...(r.notes.length > 0 ? { notes: r.notes.map((n) => oneLine(n, 400)) } : {}),
    phaseMs: r.phaseMs,
    elapsedMs: r.elapsedMs,
    cursor: r.cursor,
  };
}

/** The head line and the untrusted block of a restart result. */
export function renderRestart(r: RestartResult, verbose: boolean): string {
  // A window that the flush barrier ended covers what was raised before its mark, not the fixed JS minimum: it is short too.
  const short =
    r.window?.mode === 'fast'
      ? ` (short window: errors later than ${(r.window.watchedAfterStartMs / 1000).toFixed(1)} s after the start were not watched)`
      : r.window?.endedBy === 'barrier'
        ? ` (short window: the flush barrier ended it ${(r.window.watchedAfterStartMs / 1000).toFixed(1)} s after the start, node errors raised after its mark were not watched)`
        : '';
  // Script files the manifest names but that do not exist: the resource starts without them, so a PASS says so first.
  const missingN = r.precheck?.missingTotal ?? 0;
  const missingText = missingN > 0 ? ` ${missingN} SCRIPT FILE(S) NAMED BY THE MANIFEST DO NOT EXIST and were not loaded: ${(r.precheck.missingScripts ?? []).slice(0, 3).join(', ')}${missingN > 3 ? ', ...' : ''}.` : '';
  // Errors that do not decide the verdict are still named in the head line, so a PASS never hides them in the body.
  const otherErrors = r.unrelated.filter((i) => i.level === 'error').length;
  const old = r.oldInstanceErrors?.length ?? 0;
  const plain = !verbose && isPlainPass(r);
  const failShort = !verbose && r.status === 'FAIL' && r.errors.length > 0;
  const lead = failShort ? leadError(r) : undefined;
  const counts = `${r.errors.length + (r.omitted?.errors ?? 0)} error(s), ${r.warnings.length + (r.omitted?.warnings ?? 0)} warning(s), ${r.unrelated.length} unrelated`;
  const where = lead ? `${lead.file ?? lead.resource ?? 'error'}${lead.line !== undefined ? `:${lead.line}` : ''} ${oneLine(lead.text, 140)}` : '';
  const head = failShort
    ? `${statusWord(r)}: ${r.resource} ${r.started ? `started (signal via ${r.startSignal})` : 'not started'}, first error ${where} ` +
      `(${counts}${otherErrors > 0 ? `, ${otherErrors} of the unrelated are ERROR(S) OF OTHER RESOURCES` : ''}). ${r.window?.endedBy === 'precheck' ? r.coverage : `${coverageHead(r)} ${compactWindowSentence(r)}`}`.replace(/\s{2,}/g, ' ')
    : plain
      ? `${statusWord(r)}${short}: ${r.resource} started (signal via ${r.startSignal}), ${counts}${r.precheck.warnings > 0 ? `, ${r.precheck.warnings} lua_check warning(s) (see precheck)` : ''}. ${coverageHead(r)} ${compactWindowSentence(r)}`.replace(/\s{2,}/g, ' ')
      : `${statusWord(r)}${short}: ${r.resource} ` +
    (r.started ? `started (signal via ${r.startSignal})` : 'not started') +
    `, ${r.errors.length + (r.omitted?.errors ?? 0)} error(s), ${r.warnings.length + (r.omitted?.warnings ?? 0)} warning(s), ` +
    `${r.unrelated.length} unrelated${otherErrors > 0 ? ` (${otherErrors} of them ERROR(S) OF OTHER RESOURCES, see unrelated)` : ''}` +
    `${old > 0 ? `, ${old} error(s) of the OLD instance while it stopped (not counted, see oldInstanceErrors)` : ''}.${missingText} ${r.coverage}` +
    `${r.serverOnly === true && r.status === 'PASS' ? ' The resource has client side code and the client did not report its start: only the server side ran.' : ''}`;
  // The head line already carries the coverage text, which also holds the window reason: the body does not repeat them.
  const dedup = (): Record<string, unknown> => {
    const w = r.window;
    const reasonInHead = w !== undefined && typeof w.reason === 'string' && w.reason.length > 0 && r.coverage.includes(w.reason);
    return { ...r, coverage: undefined, unrelated: summarizeUnrelated(r.unrelated), ...(w && reasonInHead ? { window: { ...w, reason: 'see the head line' } } : {}) };
  };
  const body = verbose ? r : failShort ? compactFail(r) : isPlainPass(r) ? compactPass(r) : dedup();
  // Compact JSON: the same detail without the indentation that costs model tokens on every turn.
  return `${head}

${untrustedBlock('restart_and_verify result (log excerpts inside)', restartJson(sanitizeDeep(body) as unknown as Record<string, unknown>), LINE_CAP)}`;
}
