// status, restart_and_verify, resource_control, server_command
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import { guardCommandCtx, runConsole } from '../console.js';
import type { AppContext } from '../context.js';
import { FivemMcpError } from '../errors.js';
import { fastProvenFresh, startCanary } from '../lateErrors.js';
import { pendingWindowOf, restartAndVerify } from '../restart.js';
import { getStatus, renderStatus } from '../status.js';
import { clipOutput, defineTool, json, ok, untrustedBlock } from './common.js';
import { executeScenario, prepareThen, thenShape } from './scenarioTools.js';
import { renderRestart } from './restartRender.js';

const resourceName = z.string().regex(/^[\w.-]+$/, 'resource name: letters, digits, _ . -');

export { summarizeUnrelated } from './restartRender.js';

export function registerServerTools(server: McpServer, ctx: AppContext): void {
  defineTool(
    server,
    ctx,
    'status',
    {
      title: 'Environment status',
      description:
        'Call first in a session, or when another tool reports that something is unreachable. Shows whether FXServer is up, ' +
        'RCON, the mcp_bridge resource, the client log and the F8 socket mode, player count, log files, and a "missing" list of ' +
        'setup steps the user still has to do.',
      input: z.object({ verbose: z.boolean().optional().describe('Print the full report (paths, notes). Default false: a short block') }),
      readOnly: true,
    },
    async (a) => {
      // The canary proof needs a few seconds to reach fxserver.log: start it with the status call, so a restart that
      // follows a few seconds later already has it. A proof held from an earlier run of the bridge is dropped first
      // (server or mcp_bridge restarted since), so a new canary is asked for at once.
      await fastProvenFresh(ctx).catch(() => false);
      startCanary(ctx);
      const s = await getStatus(ctx);
      return ok(renderStatus(s, a.verbose === true));
    },
  );

  defineTool(
    server,
    ctx,
    'restart_and_verify',
    {
      title: 'Restart a resource and verify it',
      description:
        'Use after every edit to a resource. It includes the Lua syntax check (no separate lua_check call, no restart if it fails), then refresh and ensure via RCON ' +
        '(bridge fallback), waits for "Started resource", lets the logs settle and returns PASS, FAIL or TIMEOUT with the errors of this resource resolved to file:line plus code context. ' +
        'Errors of other resources are counted as "unrelated" (verbose true lists them all). Without a client log or a player in game the verdict covers the server side only (PASS_SERVER_ONLY when the resource has client code). ' +
        'The result names the log window it watched and its timings. A short window is used only after an earlier restart proved the bridge channel, and never for a resource with server JS. thorough true forces the full one. ' +
        'With a player in game a PASS also needs the client to report its start of the resource, else INCOMPLETE. A FAIL ends early once an error of the new instance is certain, and a start that hangs after "Starting" is reported before the timeout. Errors that arrive after the result show at the top of the next verifying tool result. ' +
        'then runs a scenario (a saved name or inline steps, see run_scenario) right after a PASS, so edit, restart and test is one call (a first restart step of the same resource reuses this restart). With then this tool also sends input to the game (keys, NUI clicks and typing, teleports) and reads the player, under the same dev gate, input lock and rate limit as the input tools. ' +
        'PASS means the resource started without errors. Code in event handlers and key handlers only runs when the event fires, so trigger it (press_key, nui_click, exec_lua) to test it. ' +
        'Protected resources (config.protectedResources) are refused unless force=true, the bridge itself is always refused.',
      input: z.object({
        resource: resourceName.describe('Resource folder name, e.g. "qb-garages"'),
        timeoutMs: z.number().int().min(1000).max(120000).optional().describe('Max wait for the start signal. Default 20000'),
        settleMs: z.number().int().min(0).max(60000).optional().describe('Quiet period after start. Default 6000 (log flush is 5 s)'),
        runTests: z.boolean().optional().describe('Run the resource\'s MCPTest tests via the bridge after a PASS'),
        thorough: z.boolean().optional().describe('Force the full quiet window (settleMs) even when the session self-check would allow the shorter bridge-based one. The result always names the window it watched'),
        force: z.boolean().optional().describe('Allow a protected resource (never the bridge)'),
        verbose: z.boolean().optional().describe('List every unrelated issue in full. Default false: a count and the first 3 lines'),
        then: thenShape.optional().describe('Run a scenario right after a PASS: {"scenario":"saved name"} or {"steps":[...]} (same steps as run_scenario). Skipped when the restart is not a PASS. Checked before the restart'),
      }),
      destructive: true,
    },
    async (a) => {
      // A scenario that cannot run is found before anything is restarted.
      const then = a.then ? await prepareThen(ctx, a.resource, a.then) : undefined;
      const r = await restartAndVerify(ctx, {
        resource: a.resource,
        ...(a.timeoutMs !== undefined ? { timeoutMs: a.timeoutMs } : {}),
        ...(a.settleMs !== undefined ? { settleMs: a.settleMs } : {}),
        ...(a.runTests !== undefined ? { runTests: a.runTests } : {}),
        ...(a.thorough !== undefined ? { thorough: a.thorough } : {}),
        ...(a.force !== undefined ? { force: a.force } : {}),
        // With a scenario behind it the restart may return once the start is confirmed: the rest of its log window runs
        // alongside the scenario and is judged before the verdict.
        ...(then && a.runTests !== true ? { deferWindow: true } : {}),
      });
      if (!then) return ok(renderRestart(r, a.verbose === true));
      if (r.status !== 'PASS') return ok(`${renderRestart(r, a.verbose === true)}\n\nthen: skipped, the restart status is ${r.status}. The scenario runs only after a PASS.`);
      // A first scenario step that restarts the same resource reuses this restart instead of a second one.
      const s = await executeScenario(ctx, then, { priorRestart: r, ...(a.then?.screenshotOnFail !== undefined ? { screenshotOnFail: a.then.screenshotOnFail } : {}) });
      // The window of an early restart is complete by now unless the scenario budget ran out first: show the final result.
      const pw = pendingWindowOf(r);
      let finalRestart = r;
      let note = '';
      if (pw) {
        if (pw.result === undefined && pw.error === undefined) await pw.done.catch(() => undefined);
        if (pw.result) finalRestart = pw.result;
        else note = '\n\nThe log window of the restart could not be completed, so its verdict is not final.';
      }
      const text = renderRestart(finalRestart, a.verbose === true);
      const head = finalRestart.status === 'PASS' ? '' : `\n\nthe restart ended ${finalRestart.status} after the scenario had started (its log window ran alongside the scenario).`;
      return { content: [{ type: 'text' as const, text: clipOutput(`${text}${head}${note}\n\nthen: ${s.status}\n${s.text}`) }, ...s.images.map((i) => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType }))] };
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
