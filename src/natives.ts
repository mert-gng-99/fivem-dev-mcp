// FiveM native function index (gta5 + cfx), cached on disk and searched in memory.
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FivemMcpError } from './errors.js';
import type { NativeInfo, NativeParam, NativeSearchOptions } from './types.js';

const DAY_MS = 86_400_000;
const DESCRIPTION_MAX = 500;
const FETCH_TIMEOUT_MS = 60_000;

interface SourceDef {
  game: 'gta5' | 'cfx';
  file: string;
  url: string;
  defaultApiset: string;
}

const SOURCES: readonly SourceDef[] = [
  { game: 'gta5', file: 'natives.json', url: 'https://runtime.fivem.net/doc/natives.json', defaultApiset: 'client' },
  { game: 'cfx', file: 'natives_cfx.json', url: 'https://runtime.fivem.net/doc/natives_cfx.json', defaultApiset: 'shared' },
];

export interface NativeIndexOptions {
  cacheDir: string;
  fetchImpl?: typeof fetch;
  maxAgeDays?: number;
}

/** Lua/JS global name: GET_PLAYER_PED -> GetPlayerPed; unnamed natives -> N_0x<hash>. */
export function toLuaName(name: string, hash: string): string {
  if (!name || name.startsWith('_0x')) return 'N_' + hash.toLowerCase();
  return name
    .split('_')
    .filter((p) => p.length > 0)
    .map((p) => p[0]!.toUpperCase() + p.slice(1).toLowerCase())
    .join('');
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Converts one source document ({NAMESPACE: {"0xHASH": entry}}) into NativeInfo records. */
function parseNatives(doc: unknown, def: SourceDef): NativeInfo[] {
  if (!isObject(doc)) throw new Error(`${def.file}: top level is not an object`);
  const out: NativeInfo[] = [];
  for (const [namespace, group] of Object.entries(doc)) {
    if (!isObject(group)) continue;
    for (const [hash, raw] of Object.entries(group)) {
      if (!isObject(raw) || typeof raw['name'] !== 'string') continue;
      const name = raw['name'];
      const params: NativeParam[] = [];
      if (Array.isArray(raw['params'])) {
        for (const p of raw['params']) {
          if (!isObject(p)) continue;
          const param: NativeParam = { name: String(p['name'] ?? ''), type: String(p['type'] ?? '') };
          if (typeof p['description'] === 'string' && p['description'] !== '') param.description = p['description'];
          params.push(param);
        }
      }
      const description = typeof raw['description'] === 'string' ? raw['description'].trim().slice(0, DESCRIPTION_MAX) : '';
      const info: NativeInfo = {
        hash,
        name,
        luaName: toLuaName(name, hash),
        namespace,
        params,
        returnType: typeof raw['results'] === 'string' && raw['results'] !== '' ? raw['results'] : 'void',
        apiset: typeof raw['apiset'] === 'string' && raw['apiset'] !== '' ? raw['apiset'] : def.defaultApiset,
        game: def.game,
      };
      if (description !== '') info.description = description;
      out.push(info);
    }
  }
  return out;
}

/** Whether a native with `native` apiset answers a query for `requested`. 'shared' natives match client and server. */
function apisetMatches(native: string, requested: string): boolean {
  if (requested === 'shared') return native === 'shared';
  return native === requested || native === 'shared';
}

/** Ranking tier for one native; 0 when nothing matches. `q` is lowercased and trimmed. */
function scoreNative(n: NativeInfo, q: string, underscoreless: boolean): number {
  const name = n.name.toLowerCase();
  const luaName = n.luaName.toLowerCase();
  const hash = n.hash.toLowerCase();
  const nameNoUs = name.replace(/_/g, '');
  const ns = n.namespace.toLowerCase();

  if (name === q || luaName === q || hash === q || (underscoreless && nameNoUs === q)) return 100;
  if (
    name.startsWith(q) ||
    luaName.startsWith(q) ||
    hash.startsWith(q) ||
    (underscoreless && nameNoUs.startsWith(q))
  )
    return 50;
  if (name.includes(q) || luaName.includes(q) || (underscoreless && nameNoUs.includes(q))) return 20;
  if (ns === q) return 15;
  if (ns.includes(q)) return 10;
  if (n.description !== undefined && n.description.toLowerCase().includes(q)) return 5;
  return 0;
}

export class NativeIndex {
  private readonly cacheDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxAgeDays: number;
  private natives: NativeInfo[] | null = null;

  constructor(opts: NativeIndexOptions) {
    this.cacheDir = opts.cacheDir;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.maxAgeDays = opts.maxAgeDays ?? 30;
  }

  /**
   * Loads both native sources. Uses the cache when it is fresh; downloads when it is missing,
   * stale or forced; falls back to a stale cache when the download fails.
   */
  async load(opts: { allowDownload?: boolean; force?: boolean } = {}): Promise<{ count: number; fromCache: boolean; ageDays: number }> {
    const allowDownload = opts.allowDownload ?? true;
    const force = opts.force ?? false;
    await mkdir(this.cacheDir, { recursive: true });

    const all: NativeInfo[] = [];
    let allFromCache = true;
    let maxAgeDays = 0;

    for (const def of SOURCES) {
      const path = join(this.cacheDir, def.file);
      const cached = await this.readCache(path);
      const cacheAgeDays = cached ? (Date.now() - cached.mtimeMs) / DAY_MS : Infinity;
      const fresh = cached !== null && cacheAgeDays <= this.maxAgeDays;

      let doc: unknown;
      if (cached && fresh && !force) {
        doc = cached.data;
        maxAgeDays = Math.max(maxAgeDays, cacheAgeDays);
      } else if (allowDownload) {
        try {
          const text = await this.download(def);
          doc = JSON.parse(text) as unknown;
          parseNatives(doc, def); // validate shape before overwriting the cache
          await writeFile(path, text, 'utf8');
          allFromCache = false;
        } catch (err) {
          if (!cached) {
            throw new FivemMcpError('NATIVES_UNAVAILABLE', `cannot load ${def.file}: ${errMessage(err)}`);
          }
          doc = cached.data;
          maxAgeDays = Math.max(maxAgeDays, cacheAgeDays);
        }
      } else if (cached) {
        doc = cached.data;
        maxAgeDays = Math.max(maxAgeDays, cacheAgeDays);
      } else {
        throw new FivemMcpError('NATIVES_UNAVAILABLE', `${def.file} not cached and download disabled`);
      }

      try {
        all.push(...parseNatives(doc, def));
      } catch (err) {
        throw new FivemMcpError('NATIVES_UNAVAILABLE', `cached ${def.file} is invalid: ${errMessage(err)}`);
      }
    }

    this.natives = all;
    return { count: all.length, fromCache: allFromCache, ageDays: Math.round(maxAgeDays * 10) / 10 };
  }

  /** Ranked search over name, luaName, hash, namespace and description. Throws before load(). */
  search(query: string, opts: NativeSearchOptions = {}): NativeInfo[] {
    const natives = this.requireLoaded();
    const q = query.trim().toLowerCase();
    if (q === '') return [];
    const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 20)));
    const underscoreless = !q.includes('_');

    const scored: { n: NativeInfo; score: number }[] = [];
    for (const n of natives) {
      if (opts.apiset && !apisetMatches(n.apiset, opts.apiset)) continue;
      const score = scoreNative(n, q, underscoreless);
      if (score > 0) scored.push({ n, score });
    }
    scored.sort((a, b) => b.score - a.score || (a.n.name < b.n.name ? -1 : a.n.name > b.n.name ? 1 : 0));
    return scored.slice(0, limit).map((s) => s.n);
  }

  /** Exact lookup by name, luaName or hash (case-insensitive). Throws before load(). */
  get(nameOrHash: string): NativeInfo | undefined {
    const natives = this.requireLoaded();
    const k = nameOrHash.trim().toLowerCase();
    return natives.find(
      (n) => n.hash.toLowerCase() === k || n.name.toLowerCase() === k || n.luaName.toLowerCase() === k,
    );
  }

  private requireLoaded(): NativeInfo[] {
    if (this.natives === null) throw new FivemMcpError('NATIVES_NOT_LOADED', 'native index not loaded; call load() first');
    return this.natives;
  }

  private async readCache(path: string): Promise<{ data: unknown; mtimeMs: number } | null> {
    try {
      const [text, info] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
      return { data: JSON.parse(text) as unknown, mtimeMs: info.mtimeMs };
    } catch {
      return null; // missing or corrupt cache counts as absent
    }
  }

  private async download(def: SourceDef): Promise<string> {
    const res = await this.fetchImpl(def.url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${def.url}`);
    return res.text();
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
