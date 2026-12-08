// Server console commands: RCON first, bridge ExecuteCommand as fallback. Guards protected resources.
import type { AppContext } from './context.js';
import { BridgeError, FivemMcpError, RconError } from './errors.js';
import { explainError } from './explain.js';
import type { Config } from './types.js';

export interface ConsoleResult {
  via: 'rcon' | 'bridge';
  output: string;
  /** Why RCON was skipped, when the bridge was used. */
  fallbackReason?: string;
  /** Something the caller should tell the user (e.g. a timed-out command that was not re-sent). */
  note?: string;
}

const LIFECYCLE = new Set(['stop', 'start', 'restart', 'ensure', 'refresh']);

/** Console verbs that rewrite config, ACLs, listeners or read secrets. Shared with the bridge (same list in Lua). */
export const DANGEROUS_CONSOLE = {
  verbs: [
    'exec', 'set', 'sets', 'setr', 'seta', 'setu', 'toggle', 'vstr', 'add_ace', 'remove_ace', 'add_principal',
    'remove_principal', 'endpoint_add_tcp', 'endpoint_add_udp', 'load_server_cfg', 'quit',
  ],
  prefixes: ['rcon_', 'sv_', 'txa'],
  secretName: /password|token|secret|licensekey|apikey|connection_string/i,
  bridgePrefix: 'mcp_bridge_',
} as const;

/** Splits like FXServer: ';' and line breaks separate commands, double quotes group (and are removed), single quotes stay. */
export function tokenizeConsole(command: string): string[][] {
  const out: string[][] = [];
  for (const seg of command.split(/[;\r\n]/)) {
    const tokens: string[] = [];
    let cur = '';
    let has = false;
    let inQuote = false;
    for (const ch of seg) {
      if (ch === '"') {
        inQuote = !inQuote;
        has = true;
      } else if (!inQuote && /\s/.test(ch)) {
        if (has) tokens.push(cur);
        cur = '';
        has = false;
      } else {
        cur += ch;
        has = true;
      }
    }
    if (has) tokens.push(cur);
    if (tokens.length > 0) out.push(tokens.map((t, i) => (i === 0 ? t.toLowerCase() : t)));
  }
  return out;
}

function dangerousName(name: string): boolean {
  const n = name.toLowerCase();
  return (
    DANGEROUS_CONSOLE.verbs.includes(n as never) ||
    DANGEROUS_CONSOLE.prefixes.some((p) => n.startsWith(p)) ||
    DANGEROUS_CONSOLE.secretName.test(n) ||
    n.startsWith(DANGEROUS_CONSOLE.bridgePrefix)
  );
}

/**
 * Throws PROTECTED when `command` is not safe to run. The bridge resource and the category folder holding it can never be
 * stopped/restarted. Other [category] targets, protected resources and `quit` need `force`. Verbs that change config/ACLs/
 * listeners or touch secret convars are refused even with force (config.allowDangerousConsole opens them, except quit).
 * `bridgeCategories` are the bracket folders that contain the bridge (from the resources index).
 */
export function guardCommand(config: Config, command: string, force = false, bridgeCategories: string[] = []): void {
  const prot = new Set(config.protectedResources.map((r) => r.toLowerCase()));
  const bridge = config.bridgeResourceName.toLowerCase();
  const bridgeCats = new Set(bridgeCategories.map((c) => c.toLowerCase()));
  for (const tokens of tokenizeConsole(command)) {
    const verb = tokens[0] ?? '';
    const args = tokens.slice(1);
    if (verb === 'quit') {
      if (!force) throw new FivemMcpError('PROTECTED', 'Refusing "quit": it stops the whole server. Pass force=true if you really mean it.');
      continue;
    }
    if (!config.allowDangerousConsole && (dangerousName(verb) || (args[0] !== undefined && dangerousName(args[0]) && !LIFECYCLE.has(verb)))) {
      throw new FivemMcpError(
        'PROTECTED',
        `Refusing console command "${verb}": it changes server config, ACLs, listeners or reads secrets. force does not apply; the user must run it in txAdmin (or set allowDangerousConsole / FIVEM_ALLOW_DANGEROUS_CONSOLE=1).`,
      );
    }
    if (!LIFECYCLE.has(verb)) continue;
    for (const raw of args) {
      const target = raw.replace(/['`]/g, '').toLowerCase();
      if (target === bridge || bridgeCats.has(target)) {
        throw new FivemMcpError('PROTECTED', `Refusing to ${verb} ${raw}: it is, or contains, the MCP bridge itself (force does not apply).`);
      }
      if (target.startsWith('[') && !force) {
        throw new FivemMcpError('PROTECTED', `Refusing to ${verb} category ${raw}: it affects many resources. Pass force=true if intended.`);
      }
      if (prot.has(target) && !force && verb !== 'start') {
        throw new FivemMcpError(
          'PROTECTED',
          `Refusing to ${verb} protected resource ${raw} (config.protectedResources). Restarting it breaks dependent resources; pass force=true if intended.`,
        );
      }
    }
  }
}

/** Like guardCommand, but looks up the bracket folders that contain the bridge in the resources index. */
export async function guardCommandCtx(ctx: AppContext, command: string, force = false): Promise<void> {
  let cats: string[] = [];
  try {
    const f = await ctx.resources.find(ctx.config.bridgeResourceName);
    cats = f.all.flatMap((r) => r.categories);
  } catch {
    // index unavailable: category targets still need force
  }
  guardCommand(ctx.config, command, force, cats);
}

function rconUnusable(e: unknown): boolean {
  return e instanceof RconError && ['NO_PASSWORD', 'SERVER_RCON_DISABLED', 'BAD_PASSWORD', 'INVALID_PASSWORD', 'TIMEOUT', 'QUEUE_FULL'].includes(e.code);
}

/** Verbs whose effect must not happen twice (a timed-out RCON command may still have run). */
const SIDE_EFFECT = new Set(['stop', 'start', 'restart', 'ensure', 'quit']);
/** refresh rescans every resource folder: slow on big servers. */
const SLOW_RCON_MS = 15000;

/** FXServer's answer when a resource calls ExecuteCommand for a command its ace does not allow. */
const ACCESS_DENIED = /Access denied for command/i;
/** Verbs the server refused to the bridge in this process. */
const bridgeDenied = new Set<string>();
export function resetBridgeDenied(): void {
  bridgeDenied.clear();
}

/**
 * After an RCON reply timed out, the server most likely dropped the command under its own limit (5 quick commands, then
 * 1 every 5 s, shared by every RCON client: other MCP processes and txAdmin count too). For this long the RCON channel is
 * treated as busy, so a caller that can avoid the wait (restart_and_verify) sends its next command through the bridge.
 */
export const RCON_SUSPECT_MS = 10_000;
const rconSuspectUntil = new WeakMap<object, number>();
function rconSuspect(ctx: AppContext): boolean {
  return (rconSuspectUntil.get(ctx.rcon as object) ?? 0) > Date.now();
}

/** Runs one console command. Throws an Error whose message covers both channels when neither works. */
export async function runConsole(ctx: AppContext, command: string, captureMs = 500, avoidRconWait = false): Promise<ConsoleResult> {
  let rconErr: unknown;
  const verb = tokenizeConsole(command)[0]?.[0] ?? '';
  // RCON allows 5 quick commands, then 1 every 5 s. Live, quick failing restarts (refresh and ensure each) used them up
  // and the next restart spent 9 s in the queue. When RCON would have to wait, the bridge runs the command at once.
  // The server must allow the bridge resource to run the command (ace command.<verb>). Live, it did not ("Access denied
  // for command ensure"), and the start never came: then RCON is used and the bridge is not asked again.
  const suspect = rconSuspect(ctx);
  if (avoidRconWait && ctx.config.bridgeToken && !bridgeDenied.has(verb) && (suspect || (ctx.rcon as { readyNow?: () => boolean }).readyNow?.() === false)) {
    try {
      const r = await ctx.bridge.command({ command, captureMs });
      const output = r.output.join('\n');
      if (!ACCESS_DENIED.test(output)) {
        return {
          via: 'bridge',
          output,
          fallbackReason: suspect
            ? 'an RCON reply timed out moments ago (the server limit of 5 quick commands is shared by every RCON client), the bridge ran it without waiting'
            : 'RCON was rate limited (5 quick commands, then 1 every 5 s), the bridge ran it without waiting',
        };
      }
      bridgeDenied.add(verb);
    } catch (e) {
      const sideEffect = tokenizeConsole(command).some((t) => SIDE_EFFECT.has(t[0] ?? ''));
      // Refused or not reachable: nothing ran, so RCON may still send it. Anything else may have run: never twice.
      const notRun =
        e instanceof BridgeError &&
        (['UNREACHABLE', 'NOT_STARTED', 'NOT_CONFIGURED', 'UNAUTHORIZED', 'FORBIDDEN'].includes(e.code) || (e.code === 'REMOTE' && e.remoteCode !== 'timeout' && e.remoteCode !== 'internal'));
      if (!notRun && sideEffect) {
        return { via: 'bridge', output: '', note: `the bridge did not answer "${command}" in time; it was not re-sent through RCON (it may still be running)` };
      }
    }
  }
  try {
    return { via: 'rcon', output: await ctx.rcon.send(command, verb === 'refresh' ? { timeoutMs: SLOW_RCON_MS } : {}) };
  } catch (e) {
    if (e instanceof RconError && e.code === 'TIMEOUT') rconSuspectUntil.set(ctx.rcon as object, Date.now() + RCON_SUSPECT_MS);
    if (!rconUnusable(e)) throw e;
    const sideEffect = tokenizeConsole(command).some((t) => SIDE_EFFECT.has(t[0] ?? ''));
    if (e instanceof RconError && e.code === 'TIMEOUT' && sideEffect) {
      // The server got the packet but answered late (or not at all): re-running through the bridge could
      // restart the resource twice. Report no output; callers watch the logs for the effect.
      return { via: 'rcon', output: '', note: `RCON reply timed out; "${command}" was not re-sent (it may still be running)` };
    }
    rconErr = e;
  }
  try {
    const r = await ctx.bridge.command({ command, captureMs });
    const output = r.output.join('\n');
    if (ACCESS_DENIED.test(output)) {
      throw new FivemMcpError(
        'NO_CHANNEL',
        `RCON could not run "${command}" (${explainError(rconErr, ctx.config)}) and the server does not allow the bridge resource to run it (ace command.${verb}). Fix RCON or add the ace.`,
      );
    }
    return { via: 'bridge', output, fallbackReason: explainError(rconErr, ctx.config) };
  } catch (e) {
    if (e instanceof FivemMcpError && e.code === 'NO_CHANNEL') throw e;
    if (e instanceof BridgeError && e.code === 'REMOTE') throw e;
    const both =
      `Neither RCON nor the bridge could run "${command}".\n` +
      `RCON: ${explainError(rconErr, ctx.config)}\n` +
      `Bridge: ${explainError(e, ctx.config)}`;
    throw new FivemMcpError('NO_CHANNEL', both);
  }
}
