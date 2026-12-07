import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NativeIndex, toLuaName } from '../src/natives.js';
import { FivemMcpError } from '../src/errors.js';

const FIXTURE_GTA = readFileSync(join(import.meta.dirname, 'fixtures', 'natives.json'), 'utf8');
const FIXTURE_CFX = readFileSync(join(import.meta.dirname, 'fixtures', 'natives_cfx.json'), 'utf8');

function fakeFetch(calls: string[], fail = false): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (fail) throw new TypeError('fetch failed');
    const body = url.endsWith('natives_cfx.json') ? FIXTURE_CFX : FIXTURE_GTA;
    return new Response(body, { status: 200 });
  }) as typeof fetch;
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'natives-test-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('toLuaName', () => {
  it('converts UPPER_SNAKE to PascalCase', () => {
    expect(toLuaName('GET_PLAYER_PED', '0x43A66C31C68491C0')).toBe('GetPlayerPed');
    expect(toLuaName('GET_ENTITY_COORDS', '0x9E1E0BCD8FDF26B5')).toBe('GetEntityCoords');
  });
  it('uses N_<hash> for empty or _0x names', () => {
    expect(toLuaName('', '0xE8E3FCF72EAC0EF8')).toBe('N_0xe8e3fcf72eac0ef8');
    expect(toLuaName('_0xABC', '0xABC')).toBe('N_0xabc');
  });
});

describe('NativeIndex load', () => {
  it('throws NATIVES_NOT_LOADED before load', () => {
    const idx = new NativeIndex({ cacheDir: dir, fetchImpl: fakeFetch([]) });
    expect(() => idx.search('ped')).toThrow(FivemMcpError);
    try {
      idx.search('ped');
    } catch (e) {
      expect((e as FivemMcpError).code).toBe('NATIVES_NOT_LOADED');
    }
  });

  it('downloads into the cache dir and reports counts', async () => {
    const calls: string[] = [];
    const idx = new NativeIndex({ cacheDir: join(dir, 'cache'), fetchImpl: fakeFetch(calls) });
    const r = await idx.load();
    expect(calls).toHaveLength(2);
    expect(r).toEqual({ count: 6, fromCache: false, ageDays: 0 });
    expect(await readFile(join(dir, 'cache', 'natives.json'), 'utf8')).toBe(FIXTURE_GTA);
    expect(await readFile(join(dir, 'cache', 'natives_cfx.json'), 'utf8')).toBe(FIXTURE_CFX);
  });

  it('cache hit does not fetch', async () => {
    await writeFile(join(dir, 'natives.json'), FIXTURE_GTA);
    await writeFile(join(dir, 'natives_cfx.json'), FIXTURE_CFX);
    const calls: string[] = [];
    const idx = new NativeIndex({ cacheDir: dir, fetchImpl: fakeFetch(calls) });
    const r = await idx.load();
    expect(calls).toHaveLength(0);
    expect(r.fromCache).toBe(true);
    expect(r.count).toBe(6);
  });

  it('refetches an expired cache', async () => {
    await writeFile(join(dir, 'natives.json'), FIXTURE_GTA);
    await writeFile(join(dir, 'natives_cfx.json'), FIXTURE_CFX);
    const old = new Date(Date.now() - 31 * 86_400_000);
    await utimes(join(dir, 'natives.json'), old, old);
    await utimes(join(dir, 'natives_cfx.json'), old, old);
    const calls: string[] = [];
    const idx = new NativeIndex({ cacheDir: dir, fetchImpl: fakeFetch(calls), maxAgeDays: 30 });
    const r = await idx.load();
    expect(calls).toHaveLength(2);
    expect(r.fromCache).toBe(false);
  });

  it('falls back to a stale cache when the download fails', async () => {
    await writeFile(join(dir, 'natives.json'), FIXTURE_GTA);
    await writeFile(join(dir, 'natives_cfx.json'), FIXTURE_CFX);
    const old = new Date(Date.now() - 90 * 86_400_000);
    await utimes(join(dir, 'natives.json'), old, old);
    await utimes(join(dir, 'natives_cfx.json'), old, old);
    const idx = new NativeIndex({ cacheDir: dir, fetchImpl: fakeFetch([], true) });
    const r = await idx.load();
    expect(r.fromCache).toBe(true);
    expect(r.ageDays).toBeGreaterThan(30);
    expect(idx.get('GET_PLAYER_PED')).toBeDefined();
  });

  it('throws NATIVES_UNAVAILABLE when download fails and nothing is cached', async () => {
    const idx = new NativeIndex({ cacheDir: dir, fetchImpl: fakeFetch([], true) });
    await expect(idx.load()).rejects.toMatchObject({ code: 'NATIVES_UNAVAILABLE' });
  });

  it('refuses to download when allowDownload is false and no cache exists', async () => {
    const calls: string[] = [];
    const idx = new NativeIndex({ cacheDir: dir, fetchImpl: fakeFetch(calls) });
    await expect(idx.load({ allowDownload: false })).rejects.toMatchObject({ code: 'NATIVES_UNAVAILABLE' });
    expect(calls).toHaveLength(0);
  });
});

describe('NativeIndex search and get', () => {
  let idx: NativeIndex;
  beforeEach(async () => {
    idx = new NativeIndex({ cacheDir: dir, fetchImpl: fakeFetch([]) });
    await idx.load();
  });

  it('maps entries to NativeInfo', () => {
    const n = idx.get('GET_PLAYER_PED');
    expect(n).toMatchObject({
      name: 'GET_PLAYER_PED',
      luaName: 'GetPlayerPed',
      namespace: 'PLAYER',
      returnType: 'Ped',
      apiset: 'client',
      game: 'gta5',
      description: 'Returns the ped handle of the given player.',
    });
    expect(n?.params).toEqual([{ name: 'playerId', type: 'Player', description: 'The player index.' }]);
    expect(idx.get('N_0xe8e3fcf72eac0ef8')?.luaName).toBe('N_0xe8e3fcf72eac0ef8');
    expect(idx.get('0x9e1e0bcd8fdf26b5')?.name).toBe('GET_ENTITY_COORDS');
    expect(idx.get('GetHashKey')?.apiset).toBe('shared');
    expect(idx.get('NOPE')).toBeUndefined();
  });

  it('ranks exact name above prefix above substring above description', () => {
    const r = idx.search('GET_PLAYER_PED');
    expect(r[0]?.name).toBe('GET_PLAYER_PED');
    expect(r.map((n) => n.name)).toEqual(['GET_PLAYER_PED', 'GET_PLAYER_PED_SCRIPT_INDEX']);

    // "player" is a substring of names (20) and of the namespace (PLAYER, 10).
    const p = idx.search('player').map((n) => n.name);
    expect(p[0]).toBe('GET_PLAYER_PED');
    expect(p).toContain('GET_PLAYER_PED_SCRIPT_INDEX');

    // Description-only match ranks lowest.
    expect(idx.search('hashes a string')[0]?.name).toBe('GET_HASH_KEY');
  });

  it('matches an underscore-less query against names and luaName', () => {
    expect(idx.search('getplayerped')[0]?.name).toBe('GET_PLAYER_PED');
    expect(idx.search('GetEntityCoords')[0]?.name).toBe('GET_ENTITY_COORDS');
  });

  it('matches hash prefix', () => {
    expect(idx.search('0x43A66C31')[0]?.name).toBe('GET_PLAYER_PED');
  });

  it('filters by apiset; shared matches both sides', () => {
    const server = idx.search('get', { apiset: 'server' }).map((n) => n.name);
    expect(server).toContain('GET_PLAYER_PED_SCRIPT_INDEX');
    expect(server).toContain('GET_HASH_KEY');
    expect(server).not.toContain('GET_PLAYER_PED');
    const client = idx.search('get', { apiset: 'client' }).map((n) => n.name);
    expect(client).toContain('GET_PLAYER_PED');
    expect(client).toContain('GET_HASH_KEY');
    expect(client).not.toContain('GET_PLAYER_PED_SCRIPT_INDEX');
  });

  it('respects limit (default 20, max 100) and returns [] for empty query', () => {
    expect(idx.search('get', { limit: 2 })).toHaveLength(2);
    expect(idx.search('   ')).toEqual([]);
    expect(idx.search('get', { limit: 1000 }).length).toBeLessThanOrEqual(100);
  });
});
