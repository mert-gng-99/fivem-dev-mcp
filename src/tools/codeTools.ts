// find_resource, lua_check, search_native
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { AppContext } from '../context.js';
import { FivemMcpError } from '../errors.js';
import { checkLuaFiles } from '../luaCheck.js';
import { listLuaFiles } from '../restart.js';
import type { NativeInfo, ResourceInfo } from '../types.js';
import { sanitizeUntrusted } from '../util.js';
import { defineTool, json, ok, sanitizeDeep } from './common.js';

function brief(r: ResourceInfo): Record<string, unknown> {
  const m = r.manifest;
  return {
    dir: r.dir,
    categories: r.categories.join('/'),
    loadable: r.loadable,
    manifest: {
      kind: m.kind,
      fxVersion: m.fxVersion,
      lua54: m.lua54,
      client: m.clientScripts,
      server: m.serverScripts,
      shared: m.sharedScripts,
      dependencies: m.dependencies,
      uiPage: m.uiPage,
      ...(m.parseError ? { parseError: m.parseError } : {}),
    },
  };
}

function nativeLine(n: NativeInfo): string {
  const params = n.params.map((p) => `${p.name}: ${p.type}`).join(', ');
  const desc = n.description ? ` | ${n.description.replace(/\s+/g, ' ').slice(0, 160)}` : '';
  return `${n.luaName}(${params}): ${n.returnType} [${n.apiset}, ${n.namespace}, ${n.hash}]${desc}`;
}

/** True when the real path of `p` (symlinks resolved) lies under resourcesDir or the project root. */
export async function underAllowedRoot(ctx: AppContext, p: string): Promise<boolean> {
  let real: string;
  try {
    real = (await realpath(p)).toLowerCase();
  } catch {
    return false;
  }
  for (const root of [ctx.config.resourcesDir, ctx.config.projectRoot]) {
    const r = await realpath(root).then((x) => x.toLowerCase(), () => null);
    if (!r) continue;
    const rel = relative(r, real);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return true;
  }
  return false;
}

export function registerCodeTools(server: McpServer, ctx: AppContext): void {
  defineTool(
    server,
    ctx,
    'find_resource',
    {
      title: 'Find a resource',
      description:
        'Locates resources in the server resources folder (nested [category] folders). Use before editing to get the real ' +
        'directory, its manifest scripts, and duplicate copies (FXServer loads only one). name = exact lookup, query = substring ' +
        'search, ref = "@resource/path.lua:12" to show code around a line from an error.',
      input: z.object({
        name: z.string().optional(),
        query: z.string().optional(),
        ref: z.string().optional(),
        rescan: z.boolean().optional().describe('Rescan the folder (after adding or moving resources)'),
      }),
      readOnly: true,
    },
    async (a) => {
      if (a.rescan) await ctx.resources.scan();
      if (a.ref) {
        const loc = await ctx.resources.resolveLocation(a.ref);
        return ok(loc.exists ? `${loc.absPath}:${loc.line}\n${loc.context.join('\n')}` : `file not found: ${loc.absPath}`);
      }
      if (a.name) {
        const f = await ctx.resources.find(a.name);
        if (f.all.length === 0) {
          throw new FivemMcpError('RESOURCE_NOT_FOUND', `resource "${a.name}" not found; try query for a substring search`);
        }
        return ok(
          json(sanitizeDeep({
            name: f.name,
            primary: f.primary ? brief(f.primary) : null,
            copies: f.all.length,
            ...(f.duplicateWarning ? { duplicateWarning: f.duplicateWarning } : {}),
            others: f.all.filter((r) => r !== f.primary).map((r) => ({ dir: r.dir, loadable: r.loadable })),
          })),
        );
      }
      if (a.query) {
        const q = a.query.toLowerCase();
        const hits = (await ctx.resources.list()).filter((r) => r.name.toLowerCase().includes(q));
        const lines = hits.slice(0, 50).map((r) => sanitizeUntrusted(`${r.name}  ${r.dir}`, 400));
        return ok(`${hits.length} loadable match(es)${hits.length > 50 ? ' (first 50)' : ''}\n${lines.join('\n')}`);
      }
      throw new FivemMcpError('BAD_ARGS', 'pass one of name, query or ref');
    },
  );

  defineTool(
    server,
    ctx,
    'lua_check',
    {
      title: 'Lua syntax check',
      description:
        'Fast offline syntax check (luaparse, with CfxLua extensions like backtick hashes, compound ops, safe navigation) of a ' +
        'resource or files. Use right after editing, before restart_and_verify. "warning" entries sit on CfxLua-rewritten lines ' +
        'and may be false positives; "error" entries are certain.',
      input: z.object({
        resource: z.string().optional().describe('Check every .lua file of this resource'),
        paths: z.array(z.string()).max(200).optional().describe('Absolute .lua files or folders'),
      }),
      readOnly: true,
    },
    async (a) => {
      const files: string[] = [];
      let base: string | undefined;
      if (a.resource) {
        const f = await ctx.resources.find(a.resource);
        const r = f.primary ?? f.all[0];
        if (!r) throw new FivemMcpError('RESOURCE_NOT_FOUND', `resource "${a.resource}" not found`);
        base = r.dir;
        files.push(...(await listLuaFiles(r.dir)));
      }
      for (const p of a.paths ?? []) {
        if (!isAbsolute(p)) throw new FivemMcpError('BAD_ARGS', `path must be absolute: ${p}`);
        const st = await stat(p).catch(() => null);
        if (!st) throw new FivemMcpError('BAD_ARGS', `not found: ${p}`);
        // Only code under the resources folder or this project may be read (parse errors quote source text).
        if (!(await underAllowedRoot(ctx, p))) {
          throw new FivemMcpError('BAD_ARGS', `path must be inside the resources folder (${ctx.config.resourcesDir}) or the project: ${p}`);
        }
        // Parse errors quote source tokens: never parse non-Lua files (server.cfg holds secrets).
        if (!st.isDirectory() && !p.toLowerCase().endsWith('.lua')) {
          throw new FivemMcpError('BAD_ARGS', `not a .lua file: ${p}`);
        }
        files.push(...(st.isDirectory() ? await listLuaFiles(p) : [p]));
      }
      if (files.length === 0) throw new FivemMcpError('BAD_ARGS', 'nothing to check: pass resource or paths with .lua files');
      const results = await checkLuaFiles(files);
      const bad = results.filter((r) => r.diagnostics.length > 0);
      const errors = results.filter((r) => !r.ok).length;
      const out: string[] = [`${errors === 0 ? 'OK' : 'ERRORS'}: ${files.length} file(s), ${errors} with errors, ${bad.length - errors} with warnings only`];
      for (const r of bad) {
        for (const d of r.diagnostics) {
          const name = base ? relative(base, d.file) : d.file;
          out.push(sanitizeUntrusted(`${d.severity.toUpperCase()} ${name}:${d.line}:${d.column} [${d.code}] ${d.message}`, 500));
        }
      }
      return ok(out.join('\n'));
    },
  );

  let loaded: Promise<unknown> | null = null;
  defineTool(
    server,
    ctx,
    'search_native',
    {
      title: 'Search FiveM natives',
      description:
        'Searches GTA V + CitizenFX natives by name, Lua name, hash, namespace or description. Use to confirm a native exists, ' +
        'its exact Lua name, parameters and whether it is client, server or shared before writing code. First call downloads ' +
        'the list (cached for 30 days).',
      input: z.object({
        query: z.string().min(1).describe('e.g. "GetPlayerPed", "vehicle door", "0x43A66C31C68491C0"'),
        apiset: z.enum(['client', 'server', 'shared']).optional(),
        limit: z.number().int().min(1).max(100).optional().describe('Default 20'),
      }),
      readOnly: true,
    },
    async (a) => {
      loaded ??= ctx.natives.load().catch((e: unknown) => {
        loaded = null;
        throw e;
      });
      await loaded;
      const hits = ctx.natives.search(a.query, {
        ...(a.apiset ? { apiset: a.apiset } : {}),
        limit: a.limit ?? 20,
      });
      if (hits.length === 0) return ok(`no native matches "${a.query}"`);
      return ok(hits.map(nativeLine).join('\n'));
    },
  );
}
