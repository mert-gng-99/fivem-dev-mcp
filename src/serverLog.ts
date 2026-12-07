// Byte-offset tail reader for txAdmin's fxserver.log (no timestamps, rotated by rename).
import { open, readdir, realpath, stat } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { FileCursor, LogEvent, ReadOptions, ReadResult } from './types.js';
import { linesToEvents, parseTaggedLine } from './logParse.js';
import type { RawLine } from './logParse.js';
import { clampLimit, matchesFilter } from './util.js';

const MAX_LINE = 64 * 1024;
const MAX_CHUNK = 8 * 1024 * 1024;

/**
 * Pure: `chunk` holds complete lines; seq = baseOffset + raw byte index of each line. Offsets come from the raw
 * bytes, not the decoded text: invalid UTF-8 (a script printing CP1254) decodes to 3-byte U+FFFD and would shift them.
 */
export function parseServerChunk(chunk: Buffer | string, baseOffset: number, ts: number): LogEvent[] {
  const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
  const raws: RawLine[] = [];
  let start = 0;
  while (start < buf.length) {
    let nl = buf.indexOf(0x0a, start);
    if (nl < 0) nl = buf.length;
    let end = nl;
    if (end > start && buf[end - 1] === 0x0d) end--;
    const line = buf.subarray(start, Math.min(end, start + MAX_LINE * 4)).toString('utf8').slice(0, MAX_LINE);
    if (line.trim() !== '') {
      const tagged = parseTaggedLine(line);
      const raw: RawLine = { seq: baseOffset + start, text: tagged.text };
      if (tagged.channel !== undefined) raw.channel = tagged.channel;
      raws.push(raw);
    }
    start = nl + 1;
  }
  return linesToEvents(raws, 'server', ts);
}

function fileId(st: BigIntStats): string {
  return st.ino !== 0n ? st.ino.toString() : `${st.birthtimeMs}`;
}

async function statOrNull(path: string): Promise<BigIntStats | null> {
  try {
    return await stat(path, { bigint: true });
  } catch {
    return null;
  }
}

async function readRange(path: string, start: number, len: number): Promise<Buffer> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const { bytesRead } = await fh.read(buf, got, len - got, start + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return buf.subarray(0, got);
  } finally {
    await fh.close();
  }
}

interface Scan {
  events: LogEvent[];
  /** Absolute offset just after the last consumed '\n'. */
  end: number;
  /** True when bytes remain unread because of the per-call chunk cap. */
  more: boolean;
}

export class ServerLogTail {
  private readonly logPath: string;
  private readonly tailBytes: number;

  constructor(opts: { logPath: string; tailBytes?: number }) {
    this.logPath = opts.logPath;
    this.tailBytes = opts.tailBytes ?? 65536;
  }

  async head(): Promise<FileCursor> {
    const st = await statOrNull(this.logPath);
    if (!st) return { path: this.logPath, offset: 0 };
    const size = Number(st.size);
    const id = fileId(st);
    const start = Math.max(0, size - this.tailBytes);
    const buf = await readRange(this.logPath, start, size - start);
    const idx = buf.lastIndexOf(0x0a);
    const offset = idx >= 0 ? start + idx + 1 : start === 0 ? 0 : size;
    return { path: this.logPath, offset, id };
  }

  async readSince(cursor: FileCursor | undefined, opts?: ReadOptions): Promise<ReadResult<FileCursor>> {
    const limit = clampLimit(opts?.limit);
    const st = await statOrNull(this.logPath);
    if (!st) {
      // A rotated-away cursor file may still exist, but without the live file there is nothing to anchor on.
      return {
        events: [],
        next: cursor ?? { path: this.logPath, offset: 0 },
        hasMore: false,
        note: `file not found: ${this.logPath}`,
      };
    }
    const id = fileId(st);
    const size = Number(st.size);
    if (!cursor) return this.readTail(id, size, limit, opts);

    const rotated = cursor.path !== this.logPath || (cursor.id !== undefined && cursor.id !== id) || size < cursor.offset;
    if (!rotated) return this.readLive(cursor.offset, id, limit, opts, []);
    return this.readRotated(cursor, id, limit, opts);
  }

  private async scan(path: string, offset: number, size?: number): Promise<Scan> {
    const st = size === undefined ? await statOrNull(path) : null;
    const total = size ?? (st ? Number(st.size) : 0);
    const want = Math.min(Math.max(0, total - offset), MAX_CHUNK);
    if (want === 0) return { events: [], end: offset, more: false };
    const buf = await readRange(path, offset, want);
    let cut = buf.lastIndexOf(0x0a) + 1;
    if (cut === 0 && buf.length >= MAX_CHUNK) cut = buf.length; // pathological single huge line
    return {
      events: parseServerChunk(buf.subarray(0, cut), offset, Date.now()),
      end: offset + cut,
      more: offset + cut < total && cut > 0 && want === MAX_CHUNK,
    };
  }

  private async readTail(id: string, size: number, limit: number, opts?: ReadOptions): Promise<ReadResult<FileCursor>> {
    const start = Math.max(0, size - this.tailBytes);
    // Begin one byte early so we can tell whether `start` is a line boundary.
    const from = start > 0 ? start - 1 : 0;
    const buf = await readRange(this.logPath, from, size - from);
    let skip = 0;
    if (start > 0) {
      const nl = buf.indexOf(0x0a);
      skip = nl >= 0 ? nl + 1 : buf.length;
    }
    const rest = buf.subarray(skip);
    const cut = rest.lastIndexOf(0x0a) + 1;
    const base = from + skip;
    const events = parseServerChunk(rest.subarray(0, cut), base, Date.now());
    const matched = events.filter((e) => matchesFilter(e, opts));
    return {
      events: matched.slice(-limit),
      next: { path: this.logPath, offset: base + cut, id },
      hasMore: false,
    };
  }

  /** Reads the live file from `offset`, honoring `limit` minus what earlier files already returned. */
  private async readLive(
    offset: number,
    id: string,
    limit: number,
    opts: ReadOptions | undefined,
    prior: LogEvent[],
    extra?: { note?: string; skipped?: number },
  ): Promise<ReadResult<FileCursor>> {
    const room = limit - prior.length;
    const s = await this.scan(this.logPath, offset);
    const matched = s.events.filter((e) => matchesFilter(e, opts));
    const out: ReadResult<FileCursor> = { events: [], next: { path: this.logPath, offset: s.end, id }, hasMore: s.more };
    if (matched.length > room) {
      out.events = prior.concat(matched.slice(0, room));
      const edge = matched[room];
      out.next = { path: this.logPath, offset: edge ? edge.seq : s.end, id };
      out.hasMore = true;
    } else {
      out.events = prior.concat(matched);
    }
    if (extra?.note) out.note = extra.note;
    if (extra?.skipped) out.skipped = extra.skipped;
    return out;
  }

  /** Only fxserver*.log files that sit directly in the live log's directory (symlinks resolved) may be opened from a cursor. */
  private async validRotatedPath(p: unknown): Promise<boolean> {
    if (typeof p !== 'string' || p === '' || p.length > 1024 || !/^fxserver.*\.log$/i.test(basename(p))) return false;
    try {
      const real = await realpath(p);
      const dir = await realpath(dirname(this.logPath));
      return /^fxserver.*\.log$/i.test(basename(real)) && dirname(real).toLowerCase() === dir.toLowerCase();
    } catch {
      return false;
    }
  }

  private async findRotated(cursor: FileCursor): Promise<string | null> {
    if (cursor.id === undefined) return null;
    if (cursor.path !== this.logPath && (await this.validRotatedPath(cursor.path))) {
      const st = await statOrNull(cursor.path);
      if (st && fileId(st) === cursor.id) return cursor.path;
    }
    const dir = dirname(this.logPath);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return null;
    }
    for (const name of names) {
      if (!/^fxserver_.*\.log$/i.test(name)) continue;
      const p = join(dir, name);
      const st = await statOrNull(p);
      if (st && fileId(st) === cursor.id) return p;
    }
    return null;
  }

  private async readRotated(cursor: FileCursor, id: string, limit: number, opts?: ReadOptions): Promise<ReadResult<FileCursor>> {
    const note = 'log rotated';
    const oldPath = await this.findRotated(cursor);
    if (!oldPath) {
      return this.readLive(0, id, limit, opts, [], {
        note: `${note}; unread tail of previous file lost`,
        skipped: 1,
      });
    }
    const s = await this.scan(oldPath, cursor.offset);
    const matched = s.events.filter((e) => matchesFilter(e, opts));
    if (matched.length > limit) {
      const edge = matched[limit];
      return {
        events: matched.slice(0, limit),
        next: { path: oldPath, offset: edge ? edge.seq : s.end, id: cursor.id as string },
        hasMore: true,
        note,
      };
    }
    if (s.more) {
      return { events: matched, next: { path: oldPath, offset: s.end, id: cursor.id as string }, hasMore: true, note };
    }
    return this.readLive(0, id, limit, opts, matched, { note });
  }
}
