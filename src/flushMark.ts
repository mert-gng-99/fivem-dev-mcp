// Flush mark: the server JS flush barrier (restart_and_verify, only with a validation record).
//
// Node writes unhandled promise rejections and its warnings to STDERR. They reach fxserver.log through txAdmin's flush
// (up to about 5 s late) and never the bridge. Instead of waiting a fixed 11 s, the restart can ask the bridge for one mark:
// two fixed lines with a random 16 hex nonce, one written to the STDERR stream of the node process and one printed to
// stdout. fxserver.log keeps the order inside one stream, so when the STDERR copy of the mark is in the file, every STDERR
// line written before it is in the file too. The barrier is on only when a validation run (scripts/validate-flush.mjs)
// proved that for this exact FXServer build and log file, and it is checked again with the live copies of every mark.
// The mark lines are filtered out of every result, error list and late-error block (see EventHub.read), like canary lines.
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { AppContext } from './context.js';
import { isStderr } from './logParse.js';
import type { BridgePingResponse, LogEvent } from './types.js';

export const FLUSH_MARK = 'MCP-FLUSH';
/** The fixed text after the nonce and the stream name. Same words in server/main.lua and server/flush.js. */
export const FLUSH_NOTE = 'printed by the MCP server flush check, not a real log line';
/** Name of the validation record in the local state directory (config.devconStateDir). Never inside the repository. */
export const FLUSH_RECORD_FILE = 'flush-validation.json';
/** Trials a validation run needs at least. */
export const FLUSH_MIN_TRIALS = 30;
/** A restart sends at most this many marks (a line that extends the window after a mark makes it stale). */
export const FLUSH_MAX_MARKS = 3;

export type FlushStream = 'stdout' | 'stderr';

const issued = new Set<string>();

/** A fresh nonce for one mark: 16 lower case hex characters. */
export function newFlushNonce(): string {
  const n = randomBytes(8).toString('hex');
  issued.add(n);
  if (issued.size > 64) issued.delete(issued.keys().next().value as string);
  return n;
}

/** The exact text of one copy of a mark. */
export function flushLine(nonce: string, stream: FlushStream): string {
  return `${FLUSH_MARK} ${nonce} ${stream} (${FLUSH_NOTE})`;
}

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const LINE_RE = new RegExp(`^${FLUSH_MARK} ([0-9a-f]{16}) (stdout|stderr) \\(${esc(FLUSH_NOTE)}\\)\\s*$`);

/** The nonce and stream of a line that is exactly one copy of a mark. A line that only contains the text is not one. */
export function parseFlushMark(e: Pick<LogEvent, 'text'>): { nonce: string; stream: FlushStream } | undefined {
  if (!e.text.startsWith(FLUSH_MARK)) return undefined;
  const m = LINE_RE.exec(e.text);
  return m ? { nonce: m[1]!, stream: m[2] as FlushStream } : undefined;
}

/** Hidden from every result: the whole line is a mark copy, of any nonce (a mark of an earlier process stays hidden too). */
export function isFlushMark(e: Pick<LogEvent, 'text'>): boolean {
  return parseFlushMark(e) !== undefined;
}

/**
 * A copy of a mark of this process that counts for the barrier: it must be a whole line of fxserver.log, the STDERR copy
 * on the STDERR stream and the stdout copy from the bridge resource.
 */
export function acceptedFlushCopy(e: Pick<LogEvent, 'text' | 'channel' | 'resource'> & { via?: string }, bridgeName: string): { nonce: string; stream: FlushStream } | undefined {
  if (e.via !== 'fxserver.log') return undefined;
  const m = parseFlushMark(e);
  if (!m || !issued.has(m.nonce)) return undefined;
  if (m.stream === 'stderr') return isStderr(e) ? m : undefined;
  if (isStderr(e)) return undefined;
  const from = `${e.resource ?? ''} ${e.channel ?? ''}`.toLowerCase();
  return from.includes(bridgeName.toLowerCase()) ? m : undefined;
}

/** What scripts/validate-flush.mjs writes after a run. */
export interface FlushRecord {
  schema: 1;
  passed: boolean;
  trials: number;
  failures: number;
  /** The server string of info.json (FXServer build). */
  fxserver: string;
  /** How the log is written. Only txAdmin style framing ("STDERR" lines in the file) can be validated. */
  layer: 'txadmin';
  /** Path of fxserver.log the run watched, as configured. */
  logPath: string;
  validatedAt: string;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => resolve(p).replace(/\\/g, '/').toLowerCase();
  return norm(a) === norm(b);
}

/** Why a record does not allow the barrier for this server and log file, or undefined when it does. */
export function recordProblem(rec: unknown, server: string | undefined, logPath: string): string | undefined {
  if (typeof rec !== 'object' || rec === null) return 'the validation record is not readable';
  const r = rec as Partial<FlushRecord>;
  if (r.schema !== 1) return 'the validation record has an unknown format';
  if (r.passed !== true || r.failures !== 0) return 'the last validation run did not pass';
  if (typeof r.trials !== 'number' || r.trials < FLUSH_MIN_TRIALS) return `the validation run had fewer than ${FLUSH_MIN_TRIALS} trials`;
  if (r.layer !== 'txadmin') return 'the validation record is not for txAdmin style logging';
  if (server === undefined) return 'the server build could not be read from info.json';
  if (typeof r.fxserver !== 'string' || r.fxserver !== server) return 'the validation record is for another FXServer build';
  if (typeof r.logPath !== 'string' || !samePath(r.logPath, logPath)) return 'the validation record is for another fxserver.log';
  return undefined;
}

export function flushRecordPath(ctx: AppContext): string {
  return join(ctx.config.devconStateDir, FLUSH_RECORD_FILE);
}

/** The FXServer build string of info.json, or undefined when it cannot be read. */
export async function serverBuild(ctx: AppContext): Promise<string | undefined> {
  try {
    const res = await ctx.fetchImpl(`http://${ctx.config.host}:${ctx.config.port}/info.json`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return undefined;
    const info = (await res.json()) as { server?: unknown };
    return typeof info.server === 'string' ? info.server : undefined;
  } catch {
    return undefined;
  }
}

export interface FlushBarrierState {
  on: boolean;
  /** Plain sentence: why the barrier is on or off. */
  why: string;
}

/**
 * Whether the flush barrier may be used for a server JS restart now. Off unless the bridge has the flushmark feature and a
 * validation record exists for this FXServer build and this fxserver.log. Anything missing means off: the fixed rule stays.
 */
export async function flushBarrierState(ctx: AppContext, ping: BridgePingResponse | undefined): Promise<FlushBarrierState> {
  const off = (why: string): FlushBarrierState => ({ on: false, why });
  if (!ctx.config.bridgeToken) return off('no bridge token is configured');
  if (!ping) return off('the bridge did not answer');
  if (!(ping.features ?? []).includes('flushmark')) return off('the installed bridge has no flushmark feature (update and restart mcp_bridge)');
  let rec: unknown;
  try {
    rec = JSON.parse(await readFile(flushRecordPath(ctx), 'utf8'));
  } catch {
    return off('no validation record exists (run scripts/validate-flush.mjs once)');
  }
  const problem = recordProblem(rec, await serverBuild(ctx), ctx.config.fxserverLogPath);
  if (problem) return off(problem);
  return { on: true, why: 'a validation record exists for this FXServer build and log file' };
}
