// Shared FiveM console line parsing for server log, client log and devcon.
import type { LogEvent, LogLevel, LogSource } from './types.js';
import { stripColorCodes } from './util.js';

export interface RawLine {
  /** Becomes LogEvent.seq (byte offset for files, counter for devcon). */
  seq: number;
  channel?: string;
  /** Raw text, color codes still present. */
  text: string;
}

/** Splits "[      resources] Started resource x" into channel + text. Untagged lines keep channel undefined. */
export function parseTaggedLine(line: string): { channel?: string; text: string } {
  const m = /^\[\s*([^\]\r\n]{1,64}?)\s*\] ?(.*)$/.exec(line);
  if (!m) return { text: line };
  return { channel: m[1], text: m[2] ?? '' };
}

const SCRIPT_ERROR_RE = /SCRIPT ERROR: (@([^/\s:]+)\/([^:\s]+)):(\d+):\s?(.*)$/;
// "Error parsing script @res/f.lua in resource res: @res/f.lua:7: unexpected symbol near '='" (syntax error at load).
const PARSE_ERROR_RE = /^Error parsing script \S+ in resource (\S+?): (@[^/\s:]+\/[^:\s]+):(\d+):/;
const SCRIPT_ERROR_ANY_RE = /SCRIPT ERROR:/;

export interface LineClass {
  level: LogLevel;
  resource?: string;
  file?: string;
  line?: number;
}

/** Level/resource/location for a single line. `text` may contain color codes. */
export function classifyLine(channel: string | undefined, text: string): LineClass {
  const clean = stripColorCodes(text);
  const out: LineClass = { level: 'info' };

  const se = SCRIPT_ERROR_RE.exec(clean);
  if (se) {
    out.level = 'error';
    out.file = se[1];
    out.resource = se[2];
    out.line = Number(se[4]);
    return out;
  }
  const pe = PARSE_ERROR_RE.exec(clean);
  if (pe) {
    out.level = 'error';
    out.resource = pe[1];
    out.file = pe[2];
    out.line = Number(pe[3]);
    return out;
  }
  if (SCRIPT_ERROR_ANY_RE.test(clean)) out.level = 'error';
  else if (/^\s*\^1/.test(text) || /^(Couldn't start resource|Error\b|Failed to\b)/i.test(clean)) out.level = 'error';
  else if (
    /^\s*\^3/.test(text) ||
    /^(Warning\b|Could not find\b)/i.test(clean) ||
    /\bdeprecated\b/i.test(clean) ||
    /^Started resource \S+ \(\d+ warnings?\)/i.test(clean)
  ) {
    out.level = 'warn';
  }

  const res = /^(?:Started|Stopping|Starting|Couldn't start|Restarting) resource (\S+?)\.?(?:\s|$)/.exec(clean);
  if (res?.[1]) out.resource = res[1];
  else if (channel?.startsWith('script:')) out.resource = channel.slice('script:'.length);
  else if (channel?.startsWith('resources:')) out.resource = channel.slice('resources:'.length);
  return out;
}

function isContinuation(text: string): boolean {
  const t = stripColorCodes(text);
  return t.startsWith('> ') || t.startsWith(' ') || t.startsWith('\t') || t === '---' || t.startsWith('stack traceback');
}

/**
 * Turns raw lines into events. A SCRIPT ERROR line absorbs following lines of the same channel
 * that look like traceback/continuation ("> fn (...)", indented text, "---") into `trace`.
 */
export function linesToEvents(lines: RawLine[], source: LogSource, ts: number): LogEvent[] {
  const events: LogEvent[] = [];
  let open: LogEvent | null = null;
  for (const raw of lines) {
    if (open && raw.channel === open.channel && isContinuation(raw.text)) {
      (open.trace ??= []).push(stripColorCodes(raw.text));
      continue;
    }
    open = null;
    const cls = classifyLine(raw.channel, raw.text);
    const ev: LogEvent = { source, seq: raw.seq, ts, level: cls.level, text: stripColorCodes(raw.text) };
    if (raw.channel !== undefined) ev.channel = raw.channel;
    if (cls.resource !== undefined) ev.resource = cls.resource;
    if (cls.file !== undefined) ev.file = cls.file;
    if (cls.line !== undefined) ev.line = cls.line;
    events.push(ev);
    if (SCRIPT_ERROR_ANY_RE.test(ev.text)) open = ev;
  }
  return events;
}

/**
 * Rejoins traceback lines that were parsed in a later chunk than their SCRIPT ERROR (they arrive as standalone
 * info/warn events right after it (the bridge sees them with a yellow ^3 color code, so as warn)). `events` must be one source in file order. Mutates the error's trace; returns
 * the list without the absorbed events.
 */
export function stitchContinuations<T extends LogEvent>(events: T[]): T[] {
  const out: T[] = [];
  let open: T | null = null;
  for (const e of events) {
    if (open && e.level !== 'error' && !e.trace?.length && e.channel === open.channel && isContinuation(e.text)) {
      (open.trace ??= []).push(e.text);
      continue;
    }
    open = SCRIPT_ERROR_ANY_RE.test(e.text) ? e : null;
    out.push(e);
  }
  return out;
}
