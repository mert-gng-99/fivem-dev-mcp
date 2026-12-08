// The compact report of run_scenario: verdict, one line per step, detail only for the failing step. Every status word is
// written by this code from the computed report. Labels, game text and log text only appear inside untrusted blocks.
import type { CallToolResult } from '@modelcontextprotocol/server';
import { untrustedBlock } from '../tools/common.js';
import { sanitizeUntrusted } from '../util.js';
import type { Evidence, ScenarioReport, StepReport } from './engine.js';
import { GAME_EVIDENCE } from './engine.js';

const secs = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

function stepLine(s: StepReport): string {
  const label = s.label !== undefined ? `"${s.label}" ` : '';
  return `${String(s.index).padStart(2)} ${s.status.padEnd(7)} ${s.kind.padEnd(12)} ${secs(s.ms).padStart(7)}  ${label}${s.brief}`;
}

function listProof(proof: Evidence[]): string {
  const game = proof.filter((p) => GAME_EVIDENCE.has(p));
  return game.join(', ');
}

/** Where a failure happened. Index 0 is the restart that ran before the scenario (restart_and_verify with then). */
function where(f: { kind: string; index: number }): string {
  if (f.kind === 'drain') return 'the final drain';
  if (f.index === 0) return 'the restart before the scenario';
  return `step ${f.index} (${f.kind})`;
}

/** What the verdict means in one or two sentences, so the status word is never read alone. */
function explain(r: ScenarioReport): string {
  switch (r.status) {
    case 'PASS':
      return `Proof: positive checks of game data (${listProof(r.proof)})${r.proof.includes('test') ? ' and server tests' : ''}.`;
    case 'PASS_WEAK':
      return 'Weak pass: no positive check of game data held after an input or restart step. Log lines, the absence of errors and checks that nothing happened (unchanged, absent, closed, max 0) cannot prove an effect, and script output can print anything, so this does not prove the feature works. Add an expect step with a player change, an open ui frame, a world object or the player near a point, after the action.';
    case 'SERVER_ONLY':
      return 'Server side only: the resource started and its server tests passed, but no step checked anything in the game.';
    case 'FAIL':
      return r.failure ? `Failed at ${where(r.failure)}.` : 'A step failed.';
    case 'TIMEOUT':
      return r.failure ? `Timed out at ${where(r.failure)}.` : 'A step timed out.';
    case 'ABORTED':
      return r.failure
        ? `Stopped at ${where(r.failure)} because it could not run. That says nothing about the script: fix the cause named below, then run it again.`
        : 'The run was stopped before every step ran.';
  }
}

function drainLine(r: ScenarioReport): string {
  const plain = r.status === 'PASS' && r.drain.errors === 0 && r.drain.warnings === 0;
  const d = r.drain;
  if (d.skipped !== undefined && d.watchedMs === 0) return `Final drain: not run (${d.skipped}).`;
  const res = r.resource !== undefined ? ` of ${r.resource}` : '';
  return (
    `Final drain: watched the logs ${d.watchedMs} ms after the last step${d.reason !== undefined ? ` (${d.reason})` : ''}: ${d.errors} error(s)${res}, ${d.warnings} warning(s).` +
    (plain ? '' : ' fxserver.log lags about 5 s, so a file-only line can still arrive later: it is listed at the top of the next verifying tool result.')
  );
}

function watchedLines(r: ScenarioReport): string[] {
  const w = r.watched ?? [];
  if (w.length === 0) return [];
  const count = (s: string): number => w.filter((x) => x.status === s).length;
  const rows = w.map(
    (x) =>
      `step ${x.index}${x.label !== undefined ? ` "${x.label}"` : ''} ${x.what}: ${x.status}, watched ${secs(x.watchedMs)} of a ${secs(x.windowMs)} window, ${x.samples} look(s)${x.detail !== undefined ? `. ${x.detail}` : ''}`,
  );
  return [
    `Negative checks watched alongside the steps and judged at the end: ${count('held')} held, ${count('violated')} violated, ${count('not judged')} not judged.`,
    untrustedBlock('watched checks', rows.join('\n'), 1200),
  ];
}

/** The report as tool content: the text first, then the screenshot of the failing step when one was taken. */
export function renderReport(r: ScenarioReport): { text: string; images: { data: string; mimeType: 'image/jpeg' | 'image/png' }[] } {
  const passed = r.steps.filter((s) => s.status === 'PASS').length;
  const who = r.name !== undefined ? r.name : 'inline scenario';
  const lines: string[] = [
    `SCENARIO ${r.status} ${who}${r.name !== undefined || r.resource === undefined ? '' : ` (${r.resource})`}: ${passed} of ${r.steps.length} steps passed in ${secs(r.totalMs)}`,
    `sha256 ${r.sha256} (${r.source === 'saved' ? 'saved file' : 'inline, hash of the canonical JSON'})`,
    explain(r),
    // A PASS always has a positive check of game data, so the line only says something for the other verdicts.
    ...(r.status === 'PASS' && r.gameTouched ? [] : [r.gameTouched ? 'Covered: game side (at least one step read or drove the game) and the logs.' : 'Covered: server side and the logs only, no step used the game.']),
    drainLine(r),
    ...watchedLines(r),
  ];
  // More than one can fail without continueOnFail too: a restart window that ran alongside a step that failed.
  if (r.failedSteps > 1) lines.push(`${r.failedSteps} steps failed. Detail below is the one that names the cause first.`);
  // Notes are written by the engine with fixed texts, sanitized anyway so nothing in them can fake a block or a footer.
  for (const n of r.notes) lines.push(`note: ${sanitizeUntrusted(n.replace(/\s+/g, ' '), 600)}`);
  lines.push(untrustedBlock('scenario steps', r.steps.map(stepLine).join('\n'), 400));
  const images: { data: string; mimeType: 'image/jpeg' | 'image/png' }[] = [];
  if (r.failure) {
    const f = r.failure;
    lines.push(`FAILED ${f.kind === 'drain' ? 'final drain' : where(f)}: ${f.status}`);
    lines.push(f.framed ? f.detail : untrustedBlock('failing step', f.detail, 2200));
    if (f.screenshotNote) lines.push(f.screenshotNote);
    images.push(...f.images);
  }
  return { text: lines.join('\n'), images };
}

export function reportResult(r: ScenarioReport): CallToolResult {
  const { text, images } = renderReport(r);
  return { content: [{ type: 'text', text }, ...images.map((i) => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType }))] };
}
