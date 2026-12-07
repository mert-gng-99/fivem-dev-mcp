// status, restart_and_verify, resource_control, server_command
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import { guardCommandCtx, runConsole } from '../console.js';
import type { AppContext } from '../context.js';
import { FivemMcpError } from '../errors.js';
import { restartAndVerify } from '../restart.js';
import type { Issue } from '../restart.js';
import { frameworkLine, getStatus } from '../status.js';
import { defineTool, json, ok, sanitizeDeep, untrustedBlock } from './common.js';

const resourceName = z.string().regex(/^[\w.-]+$/, 'resource name: letters, digits, _ . -');

/**
 * Issues of other resources (duplicate folders, missing manifests and the like that "refresh" prints on every run)
 * as a count and the first 3 lines, errors first. They repeat on every restart and are rarely about the change.
 */
export function summarizeUnrelated(list: Issue[]): { total: number; errors: number; warnings: number; first: string[]; more: string } | [] {
  if (list.length === 0) return [];
  const errors = list.filter((i) => i.level === 'error');
  const ordered = [...errors, ...list.filter((i) => i.level !== 'error')];
  return {
    total: list.length,
    errors: errors.length,
    warnings: list.length - errors.length,
    first: ordered.slice(0, 3).map((i) => `${i.level}${i.resource ? ` ${i.resource}` : ''}: ${i.text.replace(/\s+/g, ' ').slice(0, 160)}`),
    more: 'pass verbose true to list them all',
  };
}

export function registerServerTools(server: McpServer, ctx: AppContext): void {
  defineTool(
    server,
    ctx,
    'status',
    {
      title: 'Environment status',
      description:
        'Call first in a session, or when another tool reports that something is unreachable. Shows whether FXServer is up, ' +
        'RCON, the mcp_bridge resource, the F8 console (devcon) connection, player count, log files, and a "missing" list of ' +
        'setup steps the user still has to do.',
      input: z.object({}),
      readOnly: true,
    },
    async () => {
      const s = await getStatus(ctx);
      const head = s.missing.length === 0 ? 'All channels ready.' : `Missing prerequisites:\n- ${s.missing.join('\n- ')}`;
      const warn = s.warnings.length > 0 ? `\n\nSecurity warnings:\n- ${s.warnings.join('\n- ')}` : '';
      const fw = frameworkLine(s.bridge);
      return ok(`${head}${warn}${fw ? `\n\n${fw}` : ''}\n\n${json(s)}`);
    },
  );

  defineTool(
    server,
    ctx,
    'restart_and_verify',
    {
      title: 'Restart a resource and verify it',
      description:
        'Use after every edit to a resource. Lua syntax pre-check (no restart if it fails), then refresh + ensure via RCON ' +
        '(bridge fallback), waits for "Started resource", lets logs settle (txAdmin flushes fxserver.log every ~5 s), and ' +
        'returns PASS/FAIL/TIMEOUT with this resource\'s errors resolved to file:line plus code context. Errors of other ' +
        'resources are counted separately as "unrelated" (a count and the first 3 lines, verbose true for all). If the game is not connected the verdict covers the server side only. ' +
        'PASS means the resource started without errors. Code in event handlers and key handlers only runs when the event fires, so trigger it (press_key, nui_click, exec_lua) to test it. ' +
        'Protected resources (config.protectedResources) are refused unless force=true; the bridge itself is always refused.',
      input: z.object({
        resource: resourceName.describe('Resource folder name, e.g. "qb-garages"'),
        timeoutMs: z.number().int().min(1000).max(120000).optional().describe('Max wait for the start signal. Default 20000'),
        settleMs: z.number().int().min(0).max(60000).optional().describe('Quiet period after start. Default 6000 (log flush is 5 s)'),
        runTests: z.boolean().optional().describe('Run the resource\'s MCPTest tests via the bridge after a PASS'),
        force: z.boolean().optional().describe('Allow a protected resource (never the bridge)'),
        verbose: z.boolean().optional().describe('List every unrelated issue in full. Default false: a count and the first 3 lines'),
      }),
      destructive: true,
    },
    async (a) => {
      const r = await restartAndVerify(ctx, {
        resource: a.resource,
        ...(a.timeoutMs !== undefined ? { timeoutMs: a.timeoutMs } : {}),
        ...(a.settleMs !== undefined ? { settleMs: a.settleMs } : {}),
        ...(a.runTests !== undefined ? { runTests: a.runTests } : {}),
        ...(a.force !== undefined ? { force: a.force } : {}),
      });
      const head =
        `${r.status}: ${r.resource} ` +
        (r.started ? `started (signal via ${r.startSignal})` : 'not started') +
        `, ${r.errors.length + (r.omitted?.errors ?? 0)} error(s), ${r.warnings.length + (r.omitted?.warnings ?? 0)} warning(s), ` +
        `${r.unrelated.length} unrelated. ${r.coverage}`;
      const shown = a.verbose === true ? r : { ...r, unrelated: summarizeUnrelated(r.unrelated) };
      return ok(`${head}\n\n${untrustedBlock('restart_and_verify result (log excerpts inside)', json(sanitizeDeep(shown)), 4200)}`);
    },
  );

  defineTool(
    server,
    ctx,
    'resource_control',
    {
      title: 'Start/stop/restart a resource',
      description:
        'Plain lifecycle control without verification (use restart_and_verify to check for errors). action "refresh" ' +
        'rescans resource folders (needed after adding a new resource). Protected resources need force=true for stop/restart/ensure.',
      input: z.object({
        action: z.enum(['start', 'stop', 'restart', 'ensure', 'refresh']),
        resource: resourceName.optional().describe('Required except for refresh'),
        force: z.boolean().optional(),
      }),
      destructive: true,
    },
    async (a) => {
      if (a.action !== 'refresh' && !a.resource) throw new FivemMcpError('BAD_ARGS', `"resource" is required for ${a.action}`);
      const command = a.action === 'refresh' ? 'refresh' : `${a.action} ${a.resource}`;
      await guardCommandCtx(ctx, command, a.force ?? false);
      const r = await runConsole(ctx, command);
      return ok(`${command} via ${r.via}${r.fallbackReason ? ` (RCON unavailable: ${r.fallbackReason})` : ''}${r.note ? ` (${r.note})` : ''}\n${r.output ? untrustedBlock('console output', r.output) : '(no output)'}`);
    },
  );

  defineTool(
    server,
    ctx,
    'server_command',
    {
      title: 'Run a server console command',
      description:
        'Runs one FXServer console command (like typing into the txAdmin live console) and returns its output. ' +
        'Uses RCON (limit: 5 quick commands, then 1 per 5 s) and falls back to the bridge. Not for Lua: use exec_lua. ' +
        'Stopping protected resources and "quit" need force=true.',
      input: z.object({
        command: z.string().min(1).max(1000).describe('e.g. "status", "refresh", "say hi"'),
        force: z.boolean().optional(),
      }),
      destructive: true,
    },
    async (a) => {
      if (/[\r\n\0]/.test(a.command)) throw new FivemMcpError('BAD_ARGS', 'command must be one line');
      await guardCommandCtx(ctx, a.command, a.force ?? false);
      const r = await runConsole(ctx, a.command);
      return ok(`via ${r.via}${r.fallbackReason ? ` (RCON unavailable: ${r.fallbackReason})` : ''}${r.note ? ` (${r.note})` : ''}\n${r.output ? untrustedBlock('console output', r.output) : '(no output)'}`);
    },
  );
}
