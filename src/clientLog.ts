// Tail of the FiveM client log (CitizenFX_log_*.log). Fallback for F8 output when devcon is down.
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { linesToEvents, stitchContinuations } from './logParse.js';
import type { ClientLogOptions, FileCursor, LogEvent, ReadOptions, ReadResult } from './types.js';
import { clampLimit, matchesFilter, stripColorCodes } from './util.js';

const DEFAULT_TAIL_BYTES = 65536;
const MAX_CHUNK = 8 * 1024 * 1024;
const MAX_LINE = 64 * 1024;
const LINE_RE = /^\[\s*(\d+)\]\s\[\s*([^\]]*?)\s*\]\s+(\S+)\/\s?(.*)$/;
const LOG_NAME_RE = /^CitizenFX_log_.*\.log$/;
const LOG_NAME_CI = /^CitizenFX_log_.*\.log$/i;

export function parseClientLine(line: string): { ms?: number; channel?: string; thread?: string; text: string } {
  const m = LINE_RE.exec(line);
  if (!m) return { text: line };
  return { ms: Number(m[1]), channel: m[2] ?? '', thread: m[3] ?? '', text: m[4] ?? '' };
}

interface Entry {
  seq: number;
  channel?: string;
  text: string;
  cont: string[];
}

interface Scan {
  events: LogEvent[];
  /** Offset of the first unconsumed byte. */
  next: number;
  hasMore: boolean;
}

function fileId(st: { ino: bigint; birthtimeMs: bigint }): string {
  return st.ino !== 0n ? st.ino.toString() : `${st.birthtimeMs}`;
}

/** Splits a buffer (starting at a line start) into entries; returns the offset after the last '\n'. */
function parseEntries(buf: Buffer, base: number, held: boolean): { entries: Entry[]; end: number } {
  const lastNl = buf.lastIndexOf(0x0a);
  const end = lastNl < 0 ? (held ? buf.length : 0) : lastNl + 1;
  const entries: Entry[] = [];
  let pos = 0;
  let cur: Entry | undefined;
  while (pos < end) {
    let nl = buf.indexOf(0x0a, pos);
    if (nl < 0 || nl >= end) nl = end;
    const line = buf.toString('utf8', pos, Math.min(nl, pos + MAX_LINE)).replace(/\r$/, '');
    const m = LINE_RE.exec(line);
    if (m) {
      cur = { seq: base + pos, channel: m[2] ?? '', text: m[4] ?? '', cont: [] };
      entries.push(cur);
    } else if (cur) {
      if (line.length > 0) cur.cont.push(line);
    } else if (line.length > 0) {
      cur = { seq: base + pos, text: line, cont: [] };
      entries.push(cur);
    }
    pos = nl + 1;
  }
  return { entries, end };
}

function entryToEvent(e: Entry, ts: number): LogEvent | undefined {
  if (/SCRIPT ERROR:/.test(e.text)) {
    const ev = linesToEvents([{ seq: e.seq, ...(e.channel !== undefined ? { channel: e.channel } : {}), text: e.text }], 'client', ts)[0];
    if (ev && e.cont.length > 0) ev.trace = e.cont.map(stripColorCodes);
    return ev;
  }
  const text = e.cont.length > 0 ? [e.text, ...e.cont].join('\n') : e.text;
  return linesToEvents([{ seq: e.seq, ...(e.channel !== undefined ? { channel: e.channel } : {}), text }], 'client', ts)[0];
}

async function readRange(fh: FileHandle, start: number, len: number): Promise<Buffer> {
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(buf, got, len - got, start + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return buf.subarray(0, got);
}

export class ClientLogTail {
  private readonly logDir: string;
  private readonly tailBytes: number;

  constructor(opts: ClientLogOptions) {
    this.logDir = opts.logDir;
    this.tailBytes = opts.tailBytes ?? DEFAULT_TAIL_BYTES;
  }

  /**
   * The log directory plus, for the default <Local>/FiveM/FiveM.app/logs layout, sibling installs
   * (<Local>/<X>/FiveM.app/logs). FiveM relaunches itself from such a copy when it switches the game
   * build (-switchcl), and the relaunched game then logs there instead of in the main directory.
   */
  private async logDirs(): Promise<string[]> {
    const dirs = [this.logDir];
    const appDir = dirname(this.logDir);
    if (basename(this.logDir).toLowerCase() !== 'logs' || basename(appDir).toLowerCase() !== 'fivem.app') return dirs;
    const install = dirname(appDir);
    const parent = dirname(install);
    try {
      for (const e of await readdir(parent, { withFileTypes: true })) {
        if (!e.isDirectory() || join(parent, e.name).toLowerCase() === install.toLowerCase()) continue;
        const d = join(parent, e.name, 'FiveM.app', 'logs');
        if (await stat(d).then((st) => st.isDirectory(), () => false)) dirs.push(d);
      }
    } catch {
      // parent unreadable: main directory only
    }
    return dirs;
  }

  /**
   * A cursor path comes from a (signed) token, but is still checked: it must resolve (symlinks followed) into one of the
   * known client log directories and be named CitizenFX_log_*.log. Returns the path or null.
   */
  private async validCursorPath(p: unknown): Promise<string | null> {
    if (typeof p !== 'string' || p === '' || p.length > 1024 || !LOG_NAME_CI.test(basename(p))) return null;
    let real: string;
    try {
      real = await realpath(p);
    } catch {
      // Missing file (rotated away): harmless to keep, the reader cannot open it. Only accept it inside a log directory.
      const dirs = await this.logDirs();
      return dirs.some((d) => dirname(p).toLowerCase() === d.toLowerCase()) ? p : null;
    }
    if (!LOG_NAME_CI.test(basename(real))) return null;
    for (const d of await this.logDirs()) {
      const rd = await realpath(d).catch(() => null);
      if (!rd) continue;
      const rel = relative(rd.toLowerCase(), dirname(real).toLowerCase());
      if (rel === '') return p;
    }
    return null;
  }

  /** Newest CitizenFX_log_*.log by mtime, or null when the directories are missing or have none. */
  async latestFile(): Promise<string | null> {
    let best: { path: string; mtime: number; name: string } | null = null;
    for (const dir of await this.logDirs()) {
      let names: string[];
      try {
        names = (await readdir(dir)).filter((n) => LOG_NAME_RE.test(n));
      } catch {
        continue;
      }
      for (const name of names) {
        const path = join(dir, name);
        try {
          // A link named like a log could point at any file: only real files count.
          if ((await lstat(path)).isSymbolicLink()) continue;
          const st = await stat(path);
          if (!st.isFile()) continue;
          if (!best || st.mtimeMs > best.mtime || (st.mtimeMs === best.mtime && name > best.name)) {
            best = { path, mtime: st.mtimeMs, name };
          }
        } catch {
          // file vanished between readdir and stat
        }
      }
    }
    return best?.path ?? null;
  }

  /** Cursor at the current end of the newest log (at a line start), or null when there is none. */
  async head(): Promise<FileCursor | null> {
    const path = await this.latestFile();
    if (!path) return null;
    try {
      const fh = await open(path, 'r');
      try {
        const st = await fh.stat({ bigint: true });
        const size = Number(st.size);
        const from = Math.max(0, size - MAX_LINE);
        const buf = await readRange(fh, from, size - from);
        const nl = buf.lastIndexOf(0x0a);
        return { path, offset: nl < 0 ? (from === 0 ? 0 : size) : from + nl + 1, id: fileId(st) };
      } finally {
        await fh.close();
      }
    } catch {
      return { path, offset: 0 };
    }
  }

  async readSince(cursor: FileCursor | undefined, opts?: ReadOptions): Promise<ReadResult<FileCursor>> {
    const limit = clampLimit(opts?.limit);
    const latest = await this.latestFile();
    if (!latest) {
      return { events: [], next: cursor ?? { path: '', offset: 0 }, hasMore: false, note: 'no client log' };
    }

    let cursorNote: string | undefined;
    if (cursor && cursor.path !== latest && (await this.validCursorPath(cursor.path)) === null) {
      cursor = undefined;
      cursorNote = 'cursor path rejected (not a client log file); started from the tail';
    }

    if (!cursor) {
      const r = await this.scanTail(latest, opts, limit);
      if (r && cursorNote) r.note = r.note ? `${r.note}; ${cursorNote}` : cursorNote;
      return r ?? { events: [], next: { path: latest, offset: 0 }, hasMore: false, note: `file not found: ${latest}` };
    }

    const notes: string[] = [];
    const events: LogEvent[] = [];
    let next: FileCursor = cursor;

    if (cursor.path !== latest) {
      const old = await this.scan(cursor.path, cursor.offset, opts, limit);
      if (old) {
        events.push(...old.events);
        next = { path: cursor.path, offset: old.next.offset, ...(old.next.id ? { id: old.next.id } : {}) };
        if (old.hasMore) return { events, next, hasMore: true, note: `switching to ${basename(latest)} after this page` };
      }
      notes.push(`switched to ${basename(latest)}`);
      const fresh = await this.scan(latest, 0, opts, limit - events.length);
      if (!fresh) return { events, next: { path: latest, offset: 0 }, hasMore: false, note: notes.join('; ') };
      events.push(...fresh.events);
      return { events, next: fresh.next, hasMore: fresh.hasMore, note: notes.join('; ') };
    }

    let offset = cursor.offset;
    const st = await stat(latest).catch(() => null);
    if (!st) return { events: [], next: cursor, hasMore: false, note: `file not found: ${latest}` };
    if (st.size < offset) {
      notes.push('log truncated; restarted from beginning');
      offset = 0;
    }
    const r = await this.scan(latest, offset, opts, limit);
    if (!r) return { events: [], next: cursor, hasMore: false, note: `file not found: ${latest}` };
    const out: ReadResult<FileCursor> = { events: r.events, next: r.next, hasMore: r.hasMore };
    if (notes.length > 0) out.note = notes.join('; ');
    return out;
  }

  /** Reads forward from `offset` (must be a line start). Returns null when the file is missing. */
  private async scan(path: string, offset: number, opts: ReadOptions | undefined, limit: number): Promise<{ events: LogEvent[]; next: FileCursor; hasMore: boolean } | null> {
    let fh: FileHandle;
    try {
      fh = await open(path, 'r');
    } catch {
      return null;
    }
    try {
      const st = await fh.stat({ bigint: true });
      const size = Number(st.size);
      const id = fileId(st);
      const start = Math.min(offset, size);
      const len = Math.min(size - start, MAX_CHUNK);
      const capped = start + len < size;
      const buf = await readRange(fh, start, len);
      const parsed = parseEntries(buf, start, capped);
      let { entries } = parsed;
      let end = start + parsed.end;
      // A capped read may cut the last entry mid-way: hold it back for the next call.
      if (capped && entries.length > 1) {
        end = entries[entries.length - 1]!.seq;
        entries = entries.slice(0, -1);
      }
      const ts = Date.now();
      // Tracebacks arrive as separate log lines ("> fn (file:line)"): fold them into their SCRIPT ERROR first.
      const all = stitchContinuations(entries.map((e) => entryToEvent(e, ts)).filter((ev): ev is LogEvent => ev !== undefined));
      const events: LogEvent[] = [];
      let next = end;
      let hasMore = capped;
      for (const ev of all) {
        if (!matchesFilter(ev, opts)) continue;
        if (events.length >= limit) {
          next = ev.seq;
          hasMore = true;
          break;
        }
        events.push(ev);
      }
      return { events, next: { path, offset: next, id }, hasMore };
    } finally {
      await fh.close();
    }
  }

  /** No cursor: the last `limit` matching events within the final tailBytes. */
  private async scanTail(path: string, opts: ReadOptions | undefined, limit: number): Promise<ReadResult<FileCursor> | null> {
    let fh: FileHandle;
    try {
      fh = await open(path, 'r');
    } catch {
      return null;
    }
    try {
      const st = await fh.stat({ bigint: true });
      const size = Number(st.size);
      const id = fileId(st);
      const want = Math.min(this.tailBytes, MAX_CHUNK);
      let start = Math.max(0, size - want);
      let buf = await readRange(fh, start, size - start);
      if (start > 0) {
        // Drop the partial first line unless the window begins exactly at a line start.
        const prev = await readRange(fh, start - 1, 1);
        if (prev[0] !== 0x0a) {
          const nl = buf.indexOf(0x0a);
          if (nl < 0) return { events: [], next: { path, offset: size, id }, hasMore: false };
          start += nl + 1;
          buf = buf.subarray(nl + 1);
        }
      }
      const { entries, end } = parseEntries(buf, start, false);
      const ts = Date.now();
      const matched = stitchContinuations(entries.map((e) => entryToEvent(e, ts)).filter((ev): ev is LogEvent => ev !== undefined)).filter((ev) =>
        matchesFilter(ev, opts),
      );
      return { events: matched.slice(-limit), next: { path, offset: start + end, id }, hasMore: false };
    } finally {
      await fh.close();
    }
  }
}
