import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClientLogTail, parseClientLine } from '../src/clientLog.js';

const L = (ms: number, ch: string, text: string): string =>
  `[${String(ms).padStart(9)}] [${ch.padStart(14)}] ${'MainThrd'.padStart(24)}/ ${text}\n`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'clientlog-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function mk(name: string, content: string, mtimeSec: number): string {
  const p = join(dir, name);
  writeFileSync(p, content);
  utimesSync(p, mtimeSec, mtimeSec);
  return p;
}

describe('parseClientLine', () => {
  it('parses the real format', () => {
    const r = parseClientLine('[     42750] [   ROSLauncher]                 2924/ SC JS message: hi there');
    expect(r).toEqual({ ms: 42750, channel: 'ROSLauncher', thread: '2924', text: 'SC JS message: hi there' });
  });
  it('treats other lines as plain text', () => {
    expect(parseClientLine('  stack traceback:')).toEqual({ text: '  stack traceback:' });
  });
});

describe('ClientLogTail', () => {
  it('picks the newest file by mtime', async () => {
    mk('CitizenFX_log_2026-01-01T000000.log', 'a\n', 1000);
    const b = mk('CitizenFX_log_2025-01-01T000000.log', 'b\n', 2000);
    mk('other.log', 'x\n', 3000);
    const t = new ClientLogTail({ logDir: dir });
    expect(await t.latestFile()).toBe(b);
  });

  it('reports no client log for a missing or empty dir', async () => {
    const t = new ClientLogTail({ logDir: join(dir, 'nope') });
    expect(await t.latestFile()).toBeNull();
    expect(await t.head()).toBeNull();
    const r = await t.readSince(undefined);
    expect(r.events).toEqual([]);
    expect(r.note).toBe('no client log');
    const t2 = new ClientLogTail({ logDir: dir });
    expect((await t2.readSince(undefined)).note).toBe('no client log');
  });

  it('tails, keeps a partial line for the next call, and handles continuations', async () => {
    const p = mk('CitizenFX_log_a.log', L(1, 'b3570_GTAProce', 'hello') + L(2, 'b3570_GTAProce', 'multi') + 'second line\nthird line\n', 1000);
    const t = new ClientLogTail({ logDir: dir });
    const r1 = await t.readSince({ path: p, offset: 0 });
    expect(r1.events.map((e) => e.text)).toEqual(['hello', 'multi\nsecond line\nthird line']);
    expect(r1.events[0]).toMatchObject({ source: 'client', channel: 'b3570_GTAProce', seq: 0, level: 'info' });
    expect(r1.events[1]?.seq).toBe(Buffer.byteLength(L(1, 'b3570_GTAProce', 'hello')));

    appendFileSync(p, '[       3] [   ROSLauncher]  ');
    const r2 = await t.readSince(r1.next);
    expect(r2.events).toEqual([]);
    expect(r2.next.offset).toBe(r1.next.offset);

    appendFileSync(p, '      1/ done\n');
    const r3 = await t.readSince(r2.next);
    expect(r3.events.map((e) => e.text)).toEqual(['done']);
    expect(r3.events[0]?.channel).toBe('ROSLauncher');
  });

  it('parses SCRIPT ERROR with trace lines from continuations', async () => {
    const p = mk(
      'CitizenFX_log_a.log',
      L(1, 'b3570_GTAProce', '^1SCRIPT ERROR: @myres/client/main.lua:12: boom') + '> fn (@myres/client/main.lua:12)\nstack traceback:\n\t[C]: in ?\n' + L(2, 'b3570_GTAProce', 'next'),
      1000,
    );
    const t = new ClientLogTail({ logDir: dir });
    const r = await t.readSince({ path: p, offset: 0 });
    expect(r.events).toHaveLength(2);
    expect(r.events[0]).toMatchObject({ level: 'error', resource: 'myres', file: '@myres/client/main.lua', line: 12 });
    expect(r.events[0]?.trace).toEqual(['> fn (@myres/client/main.lua:12)', 'stack traceback:', '\t[C]: in ?']);
  });

  it('applies limit with hasMore and filters', async () => {
    const lines = Array.from({ length: 10 }, (_, i) => L(i, 'ch', i === 7 ? 'Warning: odd' : `line ${i}`)).join('');
    const p = mk('CitizenFX_log_a.log', lines, 1000);
    const t = new ClientLogTail({ logDir: dir });
    const r1 = await t.readSince({ path: p, offset: 0 }, { limit: 4 });
    expect(r1.events.map((e) => e.text)).toEqual(['line 0', 'line 1', 'line 2', 'line 3']);
    expect(r1.hasMore).toBe(true);
    const r2 = await t.readSince(r1.next, { limit: 100 });
    expect(r2.events).toHaveLength(6);
    expect(r2.hasMore).toBe(false);
    const w = await t.readSince({ path: p, offset: 0 }, { minLevel: 'warn' });
    expect(w.events.map((e) => e.text)).toEqual(['Warning: odd']);
  });

  it('with no cursor returns the last events of the tail window; head points at EOF', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => L(i, 'ch', `row ${i}`)).join('');
    const p = mk('CitizenFX_log_a.log', lines, 1000);
    const t = new ClientLogTail({ logDir: dir, tailBytes: 500 });
    const r = await t.readSince(undefined, { limit: 3 });
    expect(r.events.map((e) => e.text)).toEqual(['row 47', 'row 48', 'row 49']);
    expect(r.next.offset).toBe(Buffer.byteLength(lines));
    expect(r.hasMore).toBe(false);
    const h = await t.head();
    expect(h?.path).toBe(p);
    expect(h?.offset).toBe(Buffer.byteLength(lines));
  });

  it('switches to a newer file after finishing the old one', async () => {
    const a = mk('CitizenFX_log_a.log', L(1, 'ch', 'old 1') + L(2, 'ch', 'old 2'), 1000);
    const t = new ClientLogTail({ logDir: dir });
    const first = await t.readSince({ path: a, offset: 0 }, { limit: 1 });
    expect(first.events.map((e) => e.text)).toEqual(['old 1']);

    appendFileSync(a, L(3, 'ch', 'old 3'));
    utimesSync(a, 1000, 1000);
    const b = mk('CitizenFX_log_b.log', L(1, 'ch', 'new 1'), 2000);
    const r = await t.readSince(first.next);
    expect(r.events.map((e) => e.text)).toEqual(['old 2', 'old 3', 'new 1']);
    expect(r.note).toContain('switched to CitizenFX_log_b.log');
    expect(r.next.path).toBe(b);
    expect(r.hasMore).toBe(false);

    const again = await t.readSince(r.next);
    expect(again.events).toEqual([]);
    expect(again.note).toBeUndefined();
  });

  it('switches when the old file is gone', async () => {
    const a = join(dir, 'CitizenFX_log_gone.log');
    mk('CitizenFX_log_b.log', L(1, 'ch', 'fresh'), 2000);
    const t = new ClientLogTail({ logDir: dir });
    const r = await t.readSince({ path: a, offset: 99 });
    expect(r.events.map((e) => e.text)).toEqual(['fresh']);
    expect(r.note).toContain('switched to');
  });

  it('restarts from the beginning when the same file shrinks', async () => {
    const p = mk('CitizenFX_log_a.log', L(1, 'ch', 'one') + L(2, 'ch', 'two'), 1000);
    const t = new ClientLogTail({ logDir: dir });
    const r = await t.readSince({ path: p, offset: 5000 });
    expect(r.events.map((e) => e.text)).toEqual(['one', 'two']);
    expect(r.note).toContain('truncated');
  });

  it('decodes UTF-8 and keeps byte offsets', async () => {
    const l1 = L(1, 'ch', 'çay şeker');
    const p = mk('CitizenFX_log_a.log', l1 + L(2, 'ch', 'x'), 1000);
    const t = new ClientLogTail({ logDir: dir });
    const r = await t.readSince({ path: p, offset: 0 });
    expect(r.events[0]?.text).toBe('çay şeker');
    expect(r.events[1]?.seq).toBe(Buffer.byteLength(l1));
  });

  it('stitches separate traceback lines into the SCRIPT ERROR (real client log shape)', async () => {
    mk(
      'CitizenFX_log_a.log',
      L(1, 'b3258_GTAProce', '^1SCRIPT ERROR: @res/client/main.lua:148: attempt to index a nil value (global QBX)^7') +
        L(2, 'b3258_GTAProce', '^3> ref^7 (^5@qb-apartments/client/main.lua^7:576)') +
        L(3, 'b3258_GTAProce', '^3> handler^7 (^5@qb-core/client/events.lua^7:224)') +
        L(4, 'b3258_GTAProce', 'something else'),
      1000,
    );
    const r = await new ClientLogTail({ logDir: dir }).readSince(undefined);
    expect(r.events).toHaveLength(2);
    expect(r.events[0]!.level).toBe('error');
    expect(r.events[0]!.trace).toEqual(['> ref (@qb-apartments/client/main.lua:576)', '> handler (@qb-core/client/events.lua:224)']);
  });

  it('finds the log of a sibling install (FiveM relaunches itself from another folder on build switch)', async () => {
    const main = join(dir, 'FiveM', 'FiveM.app', 'logs');
    const other = join(dir, 'Other', 'FiveM.app', 'logs');
    mkdirSync(main, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(join(main, 'CitizenFX_log_old.log'), 'a\n');
    utimesSync(join(main, 'CitizenFX_log_old.log'), 1000, 1000);
    writeFileSync(join(other, 'CitizenFX_log_new.log'), 'b\n');
    utimesSync(join(other, 'CitizenFX_log_new.log'), 2000, 2000);
    expect(await new ClientLogTail({ logDir: main }).latestFile()).toBe(join(other, 'CitizenFX_log_new.log'));
  });
});
