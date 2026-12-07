// Canary lines: the bridge prints a few fixed, clearly marked lines through the paths real script output takes, and the
// MCP server checks later that each one reached the bridge channel and fxserver.log. A clean session has no warnings or
// errors to compare, so this is the active proof that the bridge channel carries them.
// The lines are filtered out of every result, error list and late-error block (see EventHub.read).
import { randomBytes } from 'node:crypto';
import type { LogEvent } from './types.js';

export const CANARY_MARK = 'MCP-CANARY';
/** Fixed lines: the key is the part after the nonce. Two warnings and two errors, all distinct. */
export const CANARY_LINES: ReadonlyArray<{ id: string; level: 'warn' | 'error' }> = [
  { id: 'warn-1', level: 'warn' },
  { id: 'warn-2', level: 'warn' },
  { id: 'error-1', level: 'error' },
  { id: 'error-2', level: 'error' },
];
/** A canary is confirmed no sooner than this after it was printed (txAdmin flushes fxserver.log every ~5 s). */
export const CANARY_CONFIRM_MS = 8000;
/** After this long a canary that never reached the file is reported as failed. */
export const CANARY_GIVE_UP_MS = 30_000;

const issued = new Map<string, string>();

export function newCanaryNonce(resource: string): string {
  const n = randomBytes(8).toString('hex');
  issued.set(n, resource.toLowerCase());
  if (issued.size > 64) issued.delete(issued.keys().next().value as string);
  return n;
}

/** The nonce inside a canary line, when it is one this process issued and the line comes from the bridge resource. */
export function canaryNonce(e: Pick<LogEvent, 'text' | 'channel' | 'resource' | 'file'>): string | undefined {
  const m = new RegExp(`${CANARY_MARK} ([0-9a-f]{16}) `).exec(e.text);
  if (!m) return undefined;
  const res = issued.get(m[1]!);
  if (res === undefined) return undefined;
  const from = `${e.resource ?? ''} ${e.channel ?? ''} ${e.file ?? ''}`.toLowerCase();
  return from.includes(res) ? m[1] : undefined;
}

export function isCanary(e: Pick<LogEvent, 'text' | 'channel' | 'resource' | 'file'>): boolean {
  return e.text.includes(CANARY_MARK) && canaryNonce(e) !== undefined;
}

/** Which canary line (id) is this event, or undefined. */
export function canaryId(e: LogEvent, nonce: string): string | undefined {
  if (canaryNonce(e) !== nonce) return undefined;
  const m = new RegExp(`${CANARY_MARK} ${nonce} ([a-z]+-[0-9])`).exec(e.text);
  return m?.[1];
}
