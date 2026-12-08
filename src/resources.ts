import { promises as fs } from 'node:fs';
import path from 'node:path';
import luaparse from 'luaparse';
import type { FindResult, ManifestSummary, ResolvedLocation, ResourceInfo } from './types.js';
import { FivemMcpError } from './errors.js';
import { sanitizeUntrusted } from './util.js';

/** find_resource shows code context only for source files: never server.cfg, .env, keys or databases. */
const READABLE_EXT = new Set(['.lua', '.js', '.mjs', '.cjs', '.ts', '.html', '.htm', '.css']);

const SKIP_DIRS = new Set(['node_modules', '.git', 'stream']);

// ---------------------------------------------------------------------------
// Manifest parsing
// ---------------------------------------------------------------------------

const LIST_KEYS: Record<string, 'clientScripts' | 'serverScripts' | 'sharedScripts' | 'files' | 'dependencies' | 'games'> = {
  client_script: 'clientScripts',
  client_scripts: 'clientScripts',
  server_script: 'serverScripts',
  server_scripts: 'serverScripts',
  shared_script: 'sharedScripts',
  shared_scripts: 'sharedScripts',
  file: 'files',
  files: 'files',
  dependency: 'dependencies',
  dependencies: 'dependencies',
  game: 'games',
  games: 'games',
};

function emptyManifest(kind: ManifestSummary['kind']): ManifestSummary {
  return {
    kind,
    games: [],
    lua54: false,
    clientScripts: [],
    serverScripts: [],
    sharedScripts: [],
    files: [],
    dependencies: [],
  };
}

/** Blank CfxLua backtick hashes and block comments (same length, newlines kept), skipping strings and Lua comments. */
function neutralize(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  const blank = (t: string) => t.replace(/[^\n]/g, ' ');
  while (i < n) {
    const c = source[i]!;
    const two = source.substr(i, 2);
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (two === '--') {
      const lb = /^--\[(=*)\[/.exec(source.slice(i, i + 40));
      let j: number;
      if (lb) {
        const close = `]${lb[1]}]`;
        const e = source.indexOf(close, i + lb[0].length);
        j = e === -1 ? n : e + close.length;
      } else {
        const e = source.indexOf('\n', i);
        j = e === -1 ? n : e;
      }
      out += source.slice(i, j);
      i = j;
    } else if (two === '/*') {
      const e = source.indexOf('*/', i + 2);
      const j = e === -1 ? n : e + 2;
      out += blank(source.slice(i, j));
      i = j;
    } else if (c === '`') {
      const e = source.indexOf('`', i + 1);
      if (e === -1 || source.slice(i, e).includes('\n')) {
        out += c;
        i++;
      } else {
        out += '0'.padEnd(e + 1 - i, ' ');
        i = e + 1;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function strValue(node: any): string | undefined {
  if (!node) return undefined;
  if (node.type === 'StringLiteral') {
    if (typeof node.value === 'string') return node.value;
    const raw = String(node.raw ?? '');
    return raw.replace(/^(['"])([\s\S]*)\1$/, '$2');
  }
  return undefined;
}

function collectStrings(node: any, out: string[]): void {
  const s = strValue(node);
  if (s !== undefined) {
    out.push(s);
    return;
  }
  if (node?.type === 'TableConstructorExpression') {
    for (const f of node.fields ?? []) collectStrings(f.value, out);
  }
}

function applyKey(m: ManifestSummary, key: string, values: string[], raw: boolean): void {
  const list = LIST_KEYS[key];
  if (list) {
    m[list].push(...values);
    return;
  }
  const first = values[0];
  if (first === undefined) return;
  if (key === 'fx_version') m.fxVersion = first;
  else if (key === 'lua54') m.lua54 = first.toLowerCase() === 'yes' || first.toLowerCase() === 'true';
  else if (key === 'ui_page') m.uiPage = first;
  void raw;
}

function walk(node: any, visit: (n: any) => void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) walk(n, visit);
    return;
  }
  if (typeof node.type === 'string') visit(node);
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'range') continue;
    const v = node[k];
    if (v && typeof v === 'object') walk(v, visit);
  }
}

/** Best-effort line regex used when luaparse fails. */
function regexFallback(source: string, m: ManifestSummary): void {
  const keys = Object.keys(LIST_KEYS).concat(['fx_version', 'lua54', 'ui_page']);
  for (const key of keys) {
    const re = new RegExp(`(?:^|\\n)\\s*${key}\\b\\s*(?:\\(|\\{)?\\s*([^\\n]*?)(?:\\n|$)`, 'g');
    let mt: RegExpExecArray | null;
    while ((mt = re.exec(source))) {
      const vals: string[] = [];
      let rest = mt[1] ?? '';
      // multi-line tables: grab until closing brace
      if (/\{\s*$/.test(source.slice(mt.index, mt.index + mt[0].length)) || mt[0].includes('{')) {
        const start = mt.index + mt[0].indexOf('{');
        const end = source.indexOf('}', start);
        rest = source.slice(start, end === -1 ? undefined : end);
      }
      for (const s of rest.matchAll(/(['"])((?:(?!\1).)*)\1/g)) if (s[2] !== undefined) vals.push(s[2]);
      applyKey(m, key, vals, true);
    }
  }
}

export function parseManifest(source: string, kind: 'fxmanifest' | '__resource'): ManifestSummary {
  const m = emptyManifest(kind);
  const code = neutralize(source);
  let ast: any;
  try {
    ast = luaparse.parse(code, { luaVersion: '5.3' });
  } catch (err) {
    m.parseError = String((err as Error).message ?? err).replace(/^\[\d+:\d+\]\s*/, '');
    regexFallback(source, m);
    return m;
  }
  walk(ast.body, (n) => {
    if (n.type !== 'CallStatement') return;
    const expr = n.expression;
    if (!expr || expr.base?.type !== 'Identifier') return;
    const key: string = expr.base.name;
    const values: string[] = [];
    if (expr.type === 'StringCallExpression') collectStrings(expr.argument, values);
    else if (expr.type === 'TableCallExpression') collectStrings(expr.arguments, values);
    else if (expr.type === 'CallExpression') for (const a of expr.arguments ?? []) collectStrings(a, values);
    else return;
    applyKey(m, key, values, false);
  });
  return m;
}

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

async function isDir(dir: string, ent: import('node:fs').Dirent): Promise<boolean> {
  if (ent.isDirectory()) return true;
  if (ent.isSymbolicLink()) {
    try {
      return (await fs.stat(path.join(dir, ent.name))).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

async function exists(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

const RESCAN_MIN_MS = 1000;

async function dirExists(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export class ResourceIndex {
  private readonly resourcesDir: string;
  private readonly deepScanDepth: number;
  private all: ResourceInfo[] | null = null;
  private scanning: Promise<void> | null = null;
  private scannedAt = 0;

  private readonly rescanMinMs: number;
  /** Manifest file stamp (path, mtime, size) per resource dir, as of the last parse. */
  private readonly stamps = new Map<string, string>();

  constructor(opts: { resourcesDir: string; deepScanDepth?: number; rescanMinMs?: number }) {
    this.resourcesDir = opts.resourcesDir;
    this.rescanMinMs = opts.rescanMinMs ?? RESCAN_MIN_MS;
    this.deepScanDepth = opts.deepScanDepth ?? 8;
  }

  scan(): Promise<void> {
    const p = (async () => {
      const found: ResourceInfo[] = [];
      await this.walkDir(this.resourcesDir, [], true, this.deepScanDepth, found);
      this.all = found;
      this.scannedAt = Date.now();
    })();
    this.scanning = p.finally(() => {
      if (this.scanning === p || this.scanning) this.scanning = null;
    });
    return this.scanning;
  }

  private async ensure(): Promise<ResourceInfo[]> {
    if (this.scanning) await this.scanning;
    if (!this.all) await this.scan();
    return this.all ?? [];
  }

  private async walkDir(dir: string, cats: string[], loadable: boolean, budget: number, out: ResourceInfo[]): Promise<void> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name) || !(await isDir(dir, ent))) continue;
      const sub = path.join(dir, ent.name);
      if (ent.name.startsWith('[')) {
        // Category: FXServer recurses into it. Outside loadable mode we still look (deep scan).
        if (loadable || budget > 0) {
          await this.walkDir(sub, [...cats, ent.name], loadable, loadable ? budget : budget - 1, out);
        }
        continue;
      }
      const manifest = await this.readManifest(sub);
      if (manifest) {
        out.push({ name: ent.name, dir: sub, categories: cats, loadable, manifest });
        continue; // never descend into a resource
      }
      // Plain directory without manifest: FXServer ignores it; deep-scan for information only.
      const nextBudget = loadable ? this.deepScanDepth - 1 : budget - 1;
      if (nextBudget >= 0) await this.walkDir(sub, cats, false, nextBudget, out);
    }
  }

  private async readManifest(dir: string): Promise<ManifestSummary | null> {
    for (const [file, kind] of [
      ['fxmanifest.lua', 'fxmanifest'],
      ['__resource.lua', '__resource'],
    ] as const) {
      const p = path.join(dir, file);
      if (!(await exists(p))) continue;
      try {
        const stamp = await this.stampOf(p);
        const m = parseManifest(await fs.readFile(p, 'utf8'), kind);
        if (stamp) this.stamps.set(dir, stamp);
        return m;
      } catch (err) {
        const m = emptyManifest(kind);
        m.parseError = `read failed: ${(err as Error).message}`;
        return m;
      }
    }
    return null;
  }

  private async stampOf(p: string): Promise<string | undefined> {
    try {
      const st = await fs.stat(p);
      return `${p}|${st.mtimeMs}|${st.size}`;
    } catch {
      return undefined;
    }
  }

  /**
   * Re-reads the manifest of one resource when its file changed since the last parse (path, mtime or size), so an edit
   * made during this session is seen by the next restart. Updates the cached entry and returns the current summary.
   */
  async refreshManifest(info: ResourceInfo): Promise<ManifestSummary> {
    let current: string | undefined;
    for (const file of ['fxmanifest.lua', '__resource.lua']) {
      const p = path.join(info.dir, file);
      if (await exists(p)) {
        current = await this.stampOf(p);
        break;
      }
    }
    if (current !== undefined && this.stamps.get(info.dir) === current) return info.manifest;
    const fresh = await this.readManifest(info.dir);
    if (fresh) info.manifest = fresh;
    else {
      // The manifest is gone: keep nothing that could look like a plain server-only resource.
      this.stamps.delete(info.dir);
      const m = emptyManifest('fxmanifest');
      m.parseError = 'manifest not found on re-read';
      info.manifest = m;
    }
    return info.manifest;
  }

  /** Every resource found, including non-loadable copies (for diagnostics). */
  async listAll(): Promise<ResourceInfo[]> {
    return [...(await this.ensure())];
  }

  async list(): Promise<ResourceInfo[]> {
    const all = await this.ensure();
    return all.filter((r) => r.loadable).sort((a, b) => a.name.localeCompare(b.name));
  }

  private async lookup(name: string): Promise<ResourceInfo[]> {
    const all = await this.ensure();
    const hits = all.filter((r) => r.name === name);
    if (hits.length > 0) return hits;
    const lower = name.toLowerCase();
    return all.filter((r) => r.name.toLowerCase() === lower);
  }

  /** Rescans once when the name is unknown or a known copy is gone (new or moved resource). */
  async find(name: string): Promise<FindResult> {
    let hits = await this.lookup(name);
    const gone = await Promise.all(hits.map(async (r) => !(await dirExists(r.dir))));
    // Throttled so repeated lookups of a name that does not exist do not rescan every time.
    if ((hits.length === 0 || gone.some(Boolean)) && Date.now() - this.scannedAt >= this.rescanMinMs) {
      await this.scan();
      hits = await this.lookup(name);
    }
    const sorted = [...hits.filter((r) => r.loadable), ...hits.filter((r) => !r.loadable)];
    const loadable = sorted.filter((r) => r.loadable);
    const result: FindResult = {
      name,
      primary: loadable.length === 1 ? (loadable[0] ?? null) : null,
      all: sorted,
    };
    if (sorted.length > 1) {
      const lines = sorted.map((r) => `  ${r.dir} (${r.loadable ? 'loadable' : 'not loadable'})`).join('\n');
      let msg = `resource "${name}" exists in ${sorted.length} places:\n${lines}`;
      if (loadable.length > 1) msg += '\nambiguous: FXServer will warn and load only one';
      else if (loadable.length === 1) msg += '\nFXServer loads only the loadable copy';
      result.duplicateWarning = msg;
    }
    return result;
  }

  async resolveLocation(ref: string, line?: number, contextLines = 3): Promise<ResolvedLocation> {
    let spec = ref.trim().replace(/^@/, '').replace(/\\/g, '/');
    let refLine: number | undefined;
    const lm = /^(.*):(\d+)$/.exec(spec);
    if (lm) {
      spec = lm[1] ?? spec;
      refLine = Number(lm[2]);
    }
    const slash = spec.indexOf('/');
    if (slash <= 0 || slash === spec.length - 1) {
      throw new FivemMcpError('BAD_REF', `bad location ref "${ref}": expected "@resource/path.lua[:line]"`);
    }
    const resName = spec.slice(0, slash);
    const rel = spec.slice(slash + 1);
    const found = await this.find(resName);
    const res = found.primary ?? found.all[0];
    if (!res) throw new FivemMcpError('RESOURCE_NOT_FOUND', `resource "${resName}" not found`);

    const absPath = path.resolve(res.dir, rel);
    const back = path.relative(res.dir, absPath);
    if (back === '' || back.startsWith('..') || path.isAbsolute(back)) {
      throw new FivemMcpError('BAD_REF', `path escapes resource directory: ${ref}`);
    }
    if (!READABLE_EXT.has(path.extname(absPath).toLowerCase())) {
      throw new FivemMcpError('BAD_REF', `file type not readable through find_resource (only ${[...READABLE_EXT].join(' ')}): ${ref}`);
    }

    let target = line ?? refLine ?? 1;
    // Symlinks and junctions inside a resource can point anywhere: judge the real location.
    let realFile: string;
    try {
      const realDir = await fs.realpath(res.dir);
      realFile = await fs.realpath(absPath);
      const realBack = path.relative(realDir.toLowerCase(), realFile.toLowerCase());
      if (realBack === '' || realBack.startsWith('..') || path.isAbsolute(realBack) || !READABLE_EXT.has(path.extname(realFile).toLowerCase())) {
        throw new FivemMcpError('BAD_REF', `path escapes resource directory: ${ref}`);
      }
    } catch (e) {
      if (e instanceof FivemMcpError) throw e;
      return { absPath, line: target, context: [], resource: res.name, exists: false };
    }
    let text: string;
    try {
      text = await fs.readFile(realFile, 'utf8');
    } catch {
      return { absPath, line: target, context: [], resource: res.name, exists: false };
    }
    const lines = text.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    target = Math.min(Math.max(1, Math.floor(target)), Math.max(1, lines.length));
    const from = Math.max(1, target - contextLines);
    const to = Math.min(lines.length, target + contextLines);
    const context: string[] = [];
    for (let n = from; n <= to; n++) {
      context.push(`${n === target ? '>' : ' '}${n.toString().padStart(5)}| ${sanitizeUntrusted(lines[n - 1] ?? '', 400)}`);
    }
    return { absPath, line: target, context, resource: res.name, exists: true };
  }
}

/** The current manifest of a resource: re-read when its file changed. Falls back to the cached summary for stand-in indexes. */
export async function currentManifest(index: Pick<ResourceIndex, 'refreshManifest'> | undefined, info: ResourceInfo): Promise<ManifestSummary> {
  if (typeof index?.refreshManifest !== 'function') return info.manifest;
  return index.refreshManifest(info);
}
