import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerLogTail, parseServerChunk } from '../src/serverLog.js';

const sample = readFileSync(new URL('./fixtures/fxserver.sample.log', import.meta.url), 'utf8');
let dir: string;
let log: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fxlog-'));
  log = join(dir, 'fxserver.log');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('parseServerChunk', () => {
  const events = parseServerChunk(sample, 0, 1);

  it('parses channels and resources', () => {
    const started = events.find((e) => e.text === 'Started resource qb-core');
    expect(started).toMatchObject({ channel: 'resources', resource: 'qb-core', level: 'info', source: 'server' });
    expect(events.find((e) => e.text.startsWith('Stopping resource'))?.resource).toBe('demo_pawn_shop');
    expect(events.find((e) => e.text.startsWith("Couldn't start"))).toMatchObject({ level: 'error', resource: 'demo_housing' });
  });

  it('takes the full resource name from the @path and attaches trace', () => {
    const err = events.find((e) => e.file === '@demo_dead_track/data/config.lua');
    expect(err).toMatchObject({ level: 'error', resource: 'demo_dead_track', line: 106, channel: 'script:demo_dead_tra' });
    expect(err?.trace).toEqual(['> fn (@demo_dead_track/data/config.lua:106)']);
    const multi = events.find((e) => e.file === '@demo_pawn_shop/server/main.lua');
    expect(multi?.trace?.length).toBe(3);
    expect(multi?.trace?.[2]).toContain('---');
  });

  it('flags warnings and strips color codes', () => {
    expect(events.find((e) => e.text.includes('beta-wiki'))?.level).toBe('warn');
    const color = events.find((e) => e.text.includes('ünicode'));
    expect(color?.text).toBe('[qb-core] Ğüşiçö ünicode satırı');
  });

  it('uses utf8 byte offsets for seq', () => {
    const buf = Buffer.from(sample, 'utf8');
    for (const e of events) {
      const lineStart = buf.subarray(e.seq, e.seq + 1).toString();
      expect(buf[e.seq - 1] === 0x0a || e.seq === 0).toBe(true);
      expect(lineStart.length).toBeGreaterThan(0);
    }
    expect(events.some((e) => e.text.includes('ünicode'))).toBe(true);
    const last = events[events.length - 1];
    expect(buf.subarray(last!.seq).toString().includes('ünicode')).toBe(true);
  });
});

describe('parseServerChunk byte offsets', () => {
  it('uses raw byte positions even with invalid UTF-8 (CP1254 text)', () => {
    const buf = Buffer.concat([
      Buffer.from('[script:x] a'),
      Buffer.from([0xe7]), // "ç" in CP1254: invalid UTF-8, decodes to 3-byte U+FFFD
      Buffer.from('b\n[script:x] next line\n'),
    ]);
    const ev = parseServerChunk(buf, 100, 0);
    expect(ev.map((e) => e.seq)).toEqual([100, 100 + buf.indexOf(0x0a) + 1]);
  });

  it('pages exactly across a line with invalid UTF-8', async () => {
    writeFileSync(log, Buffer.concat([Buffer.from('[script:x] one'), Buffer.from([0xe7, 0xfd]), Buffer.from('\n[script:x] two\n[script:x] three\n')]));
    const t = new ServerLogTail({ logPath: log });
    const r1 = await t.readSince({ path: log, offset: 0 }, { limit: 1 });
    expect(r1.hasMore).toBe(true);
    const r2 = await t.readSince(r1.next, { limit: 1 });
    expect(r2.events.map((e) => e.text)).toEqual(['two']);
  });
});

describe('ServerLogTail', () => {
  it('handles a missing file', async () => {
    const t = new ServerLogTail({ logPath: log });
    expect(await t.head()).toEqual({ path: log, offset: 0 });
    const r = await t.readSince(undefined);
    expect(r.events).toEqual([]);
    expect(r.note).toContain('file not found');
  });

  it('reads the tail without a cursor, then incrementally', async () => {
    writeFileSync(log, sample);
    const t = new ServerLogTail({ logPath: log });
    const r1 = await t.readSince(undefined, { limit: 3 });
    expect(r1.events.length).toBe(3);
    expect(r1.events[2]?.text).toContain('ünicode');
    appendFileSync(log, '[           resources] Started resource foo\n');
    const r2 = await t.readSince(r1.next);
    expect(r2.events.map((e) => e.text)).toEqual(['Started resource foo']);
    const r3 = await t.readSince(r2.next);
    expect(r3.events).toEqual([]);
    expect(r3.next.offset).toBe(r2.next.offset);
  });

  it('head gives since-now semantics', async () => {
    writeFileSync(log, sample);
    const t = new ServerLogTail({ logPath: log });
    const h = await t.head();
    appendFileSync(log, '[           resources] Started resource bar\n');
    const r = await t.readSince(h);
    expect(r.events.map((e) => e.resource)).toEqual(['bar']);
  });

  it('leaves a partial last line for the next call', async () => {
    writeFileSync(log, '[           resources] Started resource a\n[           resources] Started res');
    const t = new ServerLogTail({ logPath: log });
    const r1 = await t.readSince({ path: log, offset: 0 });
    expect(r1.events.length).toBe(1);
    appendFileSync(log, 'ource b\r\n');
    const r2 = await t.readSince(r1.next);
    expect(r2.events.map((e) => e.text)).toEqual(['Started resource b']);
  });

  it('applies limit with hasMore and resumes without loss', async () => {
    writeFileSync(log, sample);
    const t = new ServerLogTail({ logPath: log });
    const all = parseServerChunk(sample, 0, 0);
    const seen: number[] = [];
    let cur: Awaited<ReturnType<typeof t.readSince>>['next'] | undefined = { path: log, offset: 0 };
    for (let i = 0; i < 50; i++) {
      const r = await t.readSince(cur, { limit: 4 });
      seen.push(...r.events.map((e) => e.seq));
      cur = r.next;
      if (!r.hasMore) break;
    }
    expect(seen).toEqual(all.map((e) => e.seq));
  });

  it('filters by minLevel, resource and grep', async () => {
    writeFileSync(log, sample);
    const t = new ServerLogTail({ logPath: log });
    const start = { path: log, offset: 0 };
    const errs = await t.readSince(start, { minLevel: 'error' });
    expect(errs.events.every((e) => e.level === 'error')).toBe(true);
    expect(errs.events.length).toBe(4);
    const res = await t.readSince(start, { resource: 'DEMO_DEAD_TRACK' });
    expect(res.events.length).toBeGreaterThanOrEqual(2);
    expect(res.events.every((e) => e.resource === 'demo_dead_track')).toBe(true);
    const g = await t.readSince(start, { grep: 'registerhook' });
    expect(g.events.length).toBe(2);
    expect(g.next.offset).toBe(Buffer.byteLength(sample));
  });

  it('follows a rotation by rename and reads the old tail first', async () => {
    writeFileSync(log, '[           resources] Started resource one\n');
    const t = new ServerLogTail({ logPath: log });
    const h = await t.head();
    appendFileSync(log, '[           resources] Started resource two\n');
    renameSync(log, join(dir, 'fxserver_2026-10-19_00-00-00_1.log'));
    writeFileSync(log, '[           resources] Started resource three\n');
    const r = await t.readSince(h);
    expect(r.events.map((e) => e.resource)).toEqual(['two', 'three']);
    expect(r.note).toContain('log rotated');
    expect(r.skipped).toBeUndefined();
    expect(r.next.path).toBe(log);
  });

  it('continues in the old file when the limit stops mid rotation', async () => {
    writeFileSync(log, '');
    const t = new ServerLogTail({ logPath: log });
    const h = await t.head();
    appendFileSync(log, ['a', 'b', 'c'].map((n) => `[           resources] Started resource ${n}\n`).join(''));
    renameSync(log, join(dir, 'fxserver_x.log'));
    writeFileSync(log, '[           resources] Started resource d\n');
    const r1 = await t.readSince(h, { limit: 2 });
    expect(r1.events.map((e) => e.resource)).toEqual(['a', 'b']);
    expect(r1.hasMore).toBe(true);
    const r2 = await t.readSince(r1.next, { limit: 5 });
    expect(r2.events.map((e) => e.resource)).toEqual(['c', 'd']);
  });

  it('reports a lost tail when the old file is gone, and on truncation', async () => {
    writeFileSync(log, '[           resources] Started resource one\n');
    const t = new ServerLogTail({ logPath: log });
    const h = await t.head();
    rmSync(log);
    writeFileSync(log, '[           resources] Started resource x\n');
    const r = await t.readSince(h);
    expect(r.events.map((e) => e.resource)).toEqual(['x']);
    expect(r.skipped).toBe(1);
    expect(r.note).toContain('unread tail of previous file lost');

    writeFileSync(log, 'short\n');
    const r2 = await t.readSince({ path: log, offset: 9999, id: r.next.id as string });
    expect(r2.events.length).toBe(1);
    expect(r2.note).toContain('log rotated');
  });
});
