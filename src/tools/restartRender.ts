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

/** The head line and the untrusted block of a restart result. */
export function renderRestart(r: RestartResult, verbose: boolean): string {
  const short = r.window?.mode === 'fast' ? ` (short window: errors later than ${(r.window.watchedAfterStartMs / 1000).toFixed(1)} s after the start were not watched)` : '';
  // Errors that do not decide the verdict are still named in the head line, so a PASS never hides them in the body.
  const otherErrors = r.unrelated.filter((i) => i.level === 'error').length;
  const old = r.oldInstanceErrors?.length ?? 0;
  const head =
    `${r.status}${short}: ${r.resource} ` +
    (r.started ? `started (signal via ${r.startSignal})` : 'not started') +
    `, ${r.errors.length + (r.omitted?.errors ?? 0)} error(s), ${r.warnings.length + (r.omitted?.warnings ?? 0)} warning(s), ` +
    `${r.unrelated.length} unrelated${otherErrors > 0 ? ` (${otherErrors} of them ERROR(S) OF OTHER RESOURCES, see unrelated)` : ''}` +
    `${old > 0 ? `, ${old} error(s) of the OLD instance while it stopped (not counted, see oldInstanceErrors)` : ''}. ${r.coverage}`;
  const shown = verbose ? r : { ...r, unrelated: summarizeUnrelated(r.unrelated) };
  // Compact JSON: the same detail without the indentation that costs model tokens on every turn.
  return `${head}\n\n${untrustedBlock('restart_and_verify result (log excerpts inside)', restartJson(sanitizeDeep(shown) as unknown as Record<string, unknown>), LINE_CAP)}`;
}
