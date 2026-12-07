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
  if (m) return { channel: m[1], text: m[2] ?? '' };
  // txAdmin writes the process streams of FXServer as "║   STDERR║ text". Node (server JS) prints unhandled promise
  // rejections and its own warnings there, and those lines never pass the console listener of the bridge.
  const s = /^║\s*([^║\r\n]{1,32}?)\s*║ ?(.*)$/.exec(line);
  if (s) return { channel: s[1], text: s[2] ?? '' };
  return { text: line };
}

/** Channel of the lines txAdmin copies from the FXServer process STDERR stream. */
export const STDERR_CHANNEL = 'STDERR';

export function isStderr(e: { channel?: string | undefined }): boolean {
  return e.channel === STDERR_CHANNEL;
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
  if (channel === STDERR_CHANNEL) {
    // Node output on STDERR: "(node:123) UnhandledPromiseRejectionWarning: Error: x" is an error of a script (its
    // resource is in the "    at @res/file.js:1:2" frames that follow). The generic explanation line that node adds
    // after it, the "(Use ... --trace-warnings)" hint and stack frames are not.
    if (/UnhandledPromiseRejectionWarning: (?!Unhandled promise rejection\.)/.test(clean) || /^(?:\(node:\d+\) )?(?:Uncaught )?\w*Error\b/.test(clean)) {
      out.level = 'error';
    } else if (/^\(node:\d+\) (?:\[\w+\] )?\w*Warning\b/.test(clean) && !/UnhandledPromiseRejectionWarning: Unhandled promise rejection\./.test(clean)) {
      out.level = 'warn';
    }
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
  else {
    // Lines printed while an RCON command runs (the ensure itself) carry "rcon/" in front of the channel.
    const ch = channel?.startsWith('rcon/') ? channel.slice('rcon/'.length) : channel;
    if (ch?.startsWith('script:')) out.resource = ch.slice('script:'.length);
    else if (ch?.startsWith('resources:')) out.resource = ch.slice('resources:'.length);
  }
  return out;
}

/** How an error line collects the lines after it: a Lua traceback, a JS load error stack or a node STDERR stack. */
type TraceMode = 'lua' | 'js' | 'stderr';

function traceModeOf(e: LogEvent): TraceMode | null {
  if (SCRIPT_ERROR_ANY_RE.test(e.text)) return 'lua';
  if (e.level !== 'error') return null;
  if (e.channel === STDERR_CHANNEL) return 'stderr';
  if (/^Error loading script \S+ in resource /.test(e.text)) return 'js';
  return null;
}

/**
 * Does `text` continue the error that is open? `prev` is the line absorbed just before it, if any. A JS load error is
 * followed by "stack:", the error message again and "    at @res/file.js:4:9" frames. A node STDERR error by "    at"
 * frames only.
 */
function continues(mode: TraceMode, text: string, prev: string | undefined): boolean {
  const t = stripColorCodes(text);
  if (mode === 'stderr') return /^\s+at\s/.test(t);
  if (mode === 'js') return t === 'stack:' || /^\s+at\s/.test(t) || (prev === 'stack:' && /^(?:Uncaught )?\w*Error\b/.test(t));
  return t.startsWith('> ') || t.startsWith(' ') || t.startsWith('\t') || t === '---' || t.startsWith('stack traceback');
}

/**
 * Turns raw lines into events. A SCRIPT ERROR line absorbs following lines of the same channel
 * that look like traceback/continuation ("> fn (...)", indented text, "---") into `trace`. A JS load error and a node
 * STDERR error absorb their stack lines the same way.
 */
export function linesToEvents(lines: RawLine[], source: LogSource, ts: number): LogEvent[] {
  const events: LogEvent[] = [];
  let open: LogEvent | null = null;
  let mode: TraceMode | null = null;
  for (const raw of lines) {
    if (open && mode && raw.channel === open.channel && continues(mode, raw.text, open.trace?.at(-1))) {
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
    mode = traceModeOf(ev);
    if (mode) open = ev;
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
  let mode: TraceMode | null = null;
  for (const e of events) {
    // The repeated message after "stack:" of a JS load error is itself an error line: it belongs to the open error.
    const jsRepeat = mode === 'js' && open?.trace?.at(-1) === 'stack:';
    if (open && mode && (e.level !== 'error' || jsRepeat) && !e.trace?.length && e.channel === open.channel && continues(mode, e.text, open.trace?.at(-1))) {
      (open.trace ??= []).push(e.text);
      continue;
    }
    mode = traceModeOf(e);
    open = mode ? e : null;
    out.push(e);
  }
  return out;
}

/** Is `text` a trace line of the error `open` (a line the stitching would absorb into it)? */
export function continuesTrace(open: LogEvent, text: string, prev?: string): boolean {
  const mode = traceModeOf(open);
  return mode !== null && continues(mode, text, prev);
}

/** The first "@res/file:line" frame of a stack, for errors whose own text names no file (JS and node errors). */
export function frameOf(trace: string[] | undefined): { file: string; line: number } | undefined {
  for (const t of trace ?? []) {
    const m = /(@[\w.-]+\/[^\s:()]+):(\d+)/.exec(t);
    if (m) return { file: m[1]!, line: Number(m[2]) };
  }
  return undefined;
}
