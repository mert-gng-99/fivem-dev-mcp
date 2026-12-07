import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkLuaFile, checkLuaFiles, checkLuaSource, preprocessCfxLua } from '../src/luaCheck.js';

const VALID_CFXLUA = [
  'local limit <const> = 10',
  'local hashed = `weapon_pistol`',
  'local count = 0',
  'count += 1',
  'count *= 2',
  'local name = "x"',
  'local player = nil',
  'local ped = player?.ped',
  'local item = player?["inv"]',
  '/* block',
  '   comment */',
  'local a, b in tbl',
  'print(limit, hashed, count, ped, item, a, b)',
  '',
].join('\n');

describe('preprocessCfxLua', () => {
  it('keeps line count and neutralizes extensions', () => {
    const { code, touchedLines } = preprocessCfxLua(VALID_CFXLUA);
    expect(code.split('\n')).toHaveLength(VALID_CFXLUA.split('\n').length);
    expect(code).not.toContain('`');
    expect(code).not.toContain('/*');
    expect(code).not.toContain('<const>');
    expect(code).not.toContain('?.');
    expect(code).toContain('count = count + 1');
    expect(code).toContain('count = count * 2');
    expect(code).toContain('local a, b = tbl.a, tbl.b');
    expect(touchedLines.has(1)).toBe(true);
    expect(touchedLines.has(6)).toBe(false); // plain line untouched
  });

  it('keeps the column of a backtick hash', () => {
    const { code } = preprocessCfxLua('x = `abc` + 1');
    expect(code).toBe('x = 0     + 1');
    expect(code.length).toBe('x = `abc` + 1'.length);
  });
});

describe('checkLuaSource', () => {
  it('accepts CfxLua extensions without diagnostics', () => {
    const r = checkLuaSource(VALID_CFXLUA, 'ok.lua');
    expect(r).toEqual({ file: 'ok.lua', ok: true, diagnostics: [] });
  });

  it('accepts plain valid Lua', () => {
    const r = checkLuaSource('local t = {1, 2}\nfor i, v in ipairs(t) do print(i, v) end\n', 'plain.lua');
    expect(r.ok).toBe(true);
    expect(r.diagnostics).toEqual([]);
  });

  it('reports a missing end at the exact position', () => {
    const src = 'local function f()\n  if true then\n    print(1)\n  \nend\n';
    const r = checkLuaSource(src, 'missing.lua');
    expect(r.ok).toBe(false);
    expect(r.diagnostics).toHaveLength(1);
    const d = r.diagnostics[0]!;
    expect(d).toMatchObject({ file: 'missing.lua', severity: 'error', code: 'syntax' });
    expect(d.message).not.toMatch(/^\[\d+:\d+\]/);
    expect(d.line).toBe(6);
    expect(d.column).toBe(1);
  });

  it('reports a stray ")" with 1-based column', () => {
    const r = checkLuaSource('local x = 1\nlocal y = 2)\n', 'stray.lua');
    expect(r.ok).toBe(false);
    expect(r.diagnostics[0]).toMatchObject({ line: 2, column: 12, severity: 'error', code: 'syntax' });
  });

  it('downgrades an error on a rewritten line to a cfxlua-unsupported warning', () => {
    // The hash is rewritten, but the doubled '=' is a real error on that touched line.
    const src = 'local ok = 1\nlocal v = `hash` = 1\n';
    const r = checkLuaSource(src, 'maybe.lua');
    expect(r.ok).toBe(true);
    expect(r.diagnostics).toHaveLength(1);
    expect(r.diagnostics[0]).toMatchObject({ line: 2, severity: 'warning', code: 'cfxlua-unsupported' });
  });

  it('keeps syntax errors on untouched lines as errors even in CfxLua files', () => {
    const src = 'local limit <const> = 1\nlocal a = )\n';
    const r = checkLuaSource(src, 'mixed.lua');
    expect(r.ok).toBe(false);
    expect(r.diagnostics[0]).toMatchObject({ line: 2, column: 11, severity: 'error', code: 'syntax' });
  });
});

describe('checkLuaFile / checkLuaFiles', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'luacheck-test-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads a file and checks it', async () => {
    const good = join(dir, 'good.lua');
    const bad = join(dir, 'bad.lua');
    await writeFile(good, VALID_CFXLUA, 'utf8');
    await writeFile(bad, 'if x then\n', 'utf8');
    const [g, b] = await checkLuaFiles([good, bad]);
    expect(g).toMatchObject({ file: good, ok: true });
    expect(b).toMatchObject({ file: bad, ok: false });
    expect(b?.diagnostics[0]).toMatchObject({ code: 'syntax', severity: 'error', line: 2 });
  });

  it('returns read-error for a missing file', async () => {
    const missing = join(dir, 'nope.lua');
    const r = await checkLuaFile(missing);
    expect(r.ok).toBe(false);
    expect(r.diagnostics).toHaveLength(1);
    expect(r.diagnostics[0]).toMatchObject({ file: missing, code: 'read-error', severity: 'error' });
  });
});
