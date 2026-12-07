// restart_and_verify: pre-check Lua, restart through RCON/bridge, watch every log channel, report PASS/FAIL/TIMEOUT.
import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { AppContext } from './context.js';
import { guardCommandCtx, runConsole } from './console.js';
import { FivemMcpError } from './errors.js';
import { explainError } from './explain.js';
import type { ChannelState, HubEvent } from './events.js';
import { eventKey } from './events.js';
import { linesToEvents, parseTaggedLine, stitchContinuations } from './logParse.js';
import { checkLuaFiles } from './luaCheck.js';
import type { BridgeTestResponse, Cursor, CursorToken, LogEvent, LuaDiagnostic, ManifestSummary } from './types.js';
import { encodeCursor, sleep } from './util.js';

export interface RestartArgs {
  resource: string;
  /** Max wait for the start signal. Default 20000. */
  timeoutMs?: number;
  /** Quiet period after the start signal; covers txAdmin's 5 s flush. Default config.settleMs (6000). */
  settleMs?: number;
  runTests?: boolean;
  /** Allow restarting a protected resource (never the bridge). */
  force?: boolean;
  /** Poll interval. Default 500. */
  pollMs?: number;
}

export interface Issue {
  source: string;
  level: string;
  text: string;
  resource?: string;
  file?: string;
  line?: number;
  trace?: string[];
  location?: { absPath: string; line: number; context: string[] };
}

export interface RestartResult {
  status: 'PASS' | 'FAIL' | 'TIMEOUT';
  resource: string;
  resourceDir?: string;
  started: boolean;
  startSignal?: string;
  restartVia?: 'rcon' | 'bridge';
  commandOutput?: string;
  precheck: { files: number; errors: Issue[]; warnings: number };
  errors: Issue[];
  warnings: Issue[];
  unrelated: Issue[];
  tests?: BridgeTestResponse | { error: string };
  /** playerInGame: null when it could not be checked (bridge unavailable). */
  channels: { server: boolean; client: boolean; clientVia: ChannelState['client']; bridge: boolean; playerInGame?: boolean | null };
  coverage: string;
  notes: string[];
  /** Issues left out of errors/warnings to keep the tool output small. */
  omitted?: { errors: number; warnings: number };
  cursor: CursorToken;
  elapsedMs: number;
}

/** Output caps (Claude Code truncates tool results around 25k tokens). */
const MAX_ISSUES = 20;
const MAX_TRACE_LINES = 15;
const MAX_TRACE_CHARS = 300;
const MAX_ISSUE_TEXT = 2000;
/** Stop collecting when a flooding resource produces more events than this. */
const MAX_COLLECTED = 20000;
/** FXServer cuts console channel tags to 20 characters ("script:" + 13, "resources:" + 10). */
const CHANNEL_TAG_MAX = 20;

const SKIP = new Set(['node_modules', '.git', 'stream', '.vscode']);

/** All .lua files under `dir` (max 2000). */
export async function listLuaFiles(dir: string, max = 2000): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    let ents: import('node:fs').Dirent[];
    try {
      ents = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (out.length >= max) return;
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) await walk(p);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.lua')) out.push(p);
    }
  };
  await walk(dir);
  return out;
}

function globToRe(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
      if (glob[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

/**
 * Tells whether a resource-relative path (forward slashes) is loaded as a script by the manifest.
 * Returns null when the manifest could not be parsed (then every file counts).
 */
export function manifestScriptMatcher(m: ManifestSummary): ((rel: string) => boolean) | null {
  if (m.parseError) return null;
  const res = [...m.clientScripts, ...m.serverScripts, ...m.sharedScripts]
    .filter((s) => !s.startsWith('@'))
    .map((s) => globToRe(s.replace(/\\/g, '/').replace(/^\.?\//, '')));
  return (rel) => res.some((r) => r.test(rel));
}

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True when the event belongs to `res` or names it in its text or call chain. */
export function concerns(e: LogEvent, res: string): boolean {
  const r = res.toLowerCase();
  if (e.resource?.toLowerCase() === r) return true;
  // Long names are cut in the channel tag: "[resources:demo_dead_]" belongs to demo_dead_track.
  const ch = e.channel?.toLowerCase();
  if (ch && ch.length >= CHANNEL_TAG_MAX) {
    const m = /^(?:script|resources):(.+)$/.exec(ch);
    if (m?.[1] && r.startsWith(m[1])) return true;
  }
  const at = `@${r}/`;
  if (e.file?.toLowerCase().startsWith(at)) return true;
  if (e.text.toLowerCase().includes(at)) return true;
  if (new RegExp(`\\bresource [\`'"]?${esc(r)}(?![\\w-])`, 'i').test(e.text)) return true;
  return (e.trace ?? []).some((t) => t.toLowerCase().includes(at));
}

function lifecycleRe(res: string): RegExp {
  return new RegExp(`^(?:Stopping|Starting|Started|Couldn't start) resource ${esc(res)}(?![\\w-])|^Creating script environments for ${esc(res)}$`, 'i');
}

function toIssue(e: LogEvent & { via?: string }): Issue {
  const i: Issue = { source: e.via ?? e.source, level: e.level, text: e.text };
  if (e.resource) i.resource = e.resource;
  if (e.file) i.file = e.file;
  if (e.line !== undefined) i.line = e.line;
  if (i.text.length > MAX_ISSUE_TEXT) i.text = `${i.text.slice(0, MAX_ISSUE_TEXT)}...`;
  if (e.trace?.length) {
    const t = e.trace.slice(0, MAX_TRACE_LINES).map((l) => (l.length > MAX_TRACE_CHARS ? `${l.slice(0, MAX_TRACE_CHARS)}...` : l));
    if (e.trace.length > MAX_TRACE_LINES) t.push(`... ${e.trace.length - MAX_TRACE_LINES} more trace line(s)`);
    i.trace = t;
  }
  return i;
}

/** Same error seen on several channels (bridge console, RCON output, fxserver.log) is reported once. */
function uniqueIssues(events: HubEvent[]): HubEvent[] {
  const best = new Map<string, HubEvent>();
  for (const e of events) {
    const k = `${e.source === 'client' ? 'c' : 's'}|${eventKey(e)}`;
    const prev = best.get(k);
    if (!prev || (e.trace?.length ?? 0) > (prev.trace?.length ?? 0)) best.set(k, e);
  }
  return [...best.values()];
}

export interface WindowAnalysis {
  errors: Issue[];
  warnings: Issue[];
  /** Issues of other resources. Always empty when no resource was given. */
  unrelated: Issue[];
  /** Issues left out of the lists above by the caps. */
  omitted: { errors: number; warnings: number };
  /** Full counts before the caps. */
  totals: { errors: number; warnings: number; unrelated: number; unrelatedErrors: number };
}

/**
 * Turns the events of a window into issues: rejoins SCRIPT ERROR and traceback lines that landed in different reads,
 * drops repeats seen on several channels, splits by resource (without `resource` everything counts as "mine"), caps the
 * lists and resolves file:line to code context.
 */
export async function analyzeWindow(ctx: AppContext, events: HubEvent[], opts: { resource?: string } = {}): Promise<WindowAnalysis> {
  // A SCRIPT ERROR and its traceback can land in different reads (txAdmin flush or poll boundary): rejoin them.
  const fileEvents = stitchContinuations(events.filter((e) => e.via === 'fxserver.log'));
  const bridgeEvents = stitchContinuations(events.filter((e) => e.via === 'bridge' && e.source === 'bridge'));
  const window = [...fileEvents, ...bridgeEvents, ...events.filter((e) => e.via !== 'fxserver.log' && !(e.via === 'bridge' && e.source === 'bridge'))];
  const issues = uniqueIssues(window.filter((e) => e.level !== 'info'));
  const res = opts.resource;
  const mine = res === undefined ? issues : issues.filter((e) => concerns(e, res));
  const other = res === undefined ? [] : issues.filter((e) => !concerns(e, res));
  const allErrors = mine.filter((e) => e.level === 'error');
  const allWarnings = mine.filter((e) => e.level === 'warn');
  const errors = allErrors.slice(0, MAX_ISSUES).map(toIssue);
  const warnings = allWarnings.slice(0, MAX_ISSUES).map(toIssue);
  const unrelated = other.slice(0, MAX_ISSUES).map(toIssue);
  await locate(ctx, errors);
  await locate(ctx, warnings);
  return {
    errors,
    warnings,
    unrelated,
    omitted: { errors: allErrors.length - errors.length, warnings: allWarnings.length - warnings.length },
    totals: {
      errors: allErrors.length,
      warnings: allWarnings.length,
      unrelated: other.length,
      unrelatedErrors: other.filter((e) => e.level === 'error').length,
    },
  };
}

async function locate(ctx: AppContext, issues: Issue[]): Promise<void> {
  for (const i of issues) {
    if (!i.file || i.line === undefined) continue;
    try {
      const loc = await ctx.resources.resolveLocation(i.file, i.line);
      if (loc.exists) i.location = { absPath: loc.absPath, line: loc.line, context: loc.context };
    } catch {
      // Unknown resource or odd ref: leave the issue unresolved.
    }
  }
}

function consoleEvents(output: string, via: 'rcon' | 'bridge'): HubEvent[] {
  const raws = output
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '')
    .map((l, i) => ({ seq: i, ...parseTaggedLine(l) }));
  return linesToEvents(raws, 'server', Date.now()).map((e) => ({ ...e, via }));
}

/** Resource state as the bridge sees it ('started', 'stopped', 'missing', ...), or undefined when the bridge cannot say. */
async function bridgeResourceState(ctx: AppContext, res: string): Promise<string | undefined> {
  try {
    const r = await ctx.bridge.resources();
    if (!Array.isArray(r.resources)) return undefined;
    const hit = r.resources.find((x) => typeof x?.name === 'string' && x.name.toLowerCase() === res.toLowerCase());
    if (!hit) return 'missing';
    return typeof hit.state === 'string' ? hit.state : undefined;
  } catch {
    return undefined;
  }
}

export async function restartAndVerify(ctx: AppContext, args: RestartArgs): Promise<RestartResult> {
  const t0 = Date.now();
  const res = args.resource.trim();
  if (!/^[\w.-]+$/.test(res)) throw new FivemMcpError('BAD_ARGS', `invalid resource name "${args.resource}"`);
  await guardCommandCtx(ctx, `ensure ${res}`, args.force ?? false);

  const timeoutMs = args.timeoutMs ?? 20000;
  const settleMs = args.settleMs ?? ctx.config.settleMs;
  const pollMs = args.pollMs ?? 500;
  const notes: string[] = [];

  const found = await ctx.resources.find(res);
  const info = found.primary ?? found.all[0];
  if (!info) {
    throw new FivemMcpError('RESOURCE_NOT_FOUND', `resource "${res}" not found under ${ctx.config.resourcesDir}`);
  }
  if (found.duplicateWarning) notes.push(found.duplicateWarning);
  if (!info.loadable) notes.push(`only a non-loadable copy exists (${info.dir}): FXServer will not find it`);

  // (a) Lua pre-check: a certain syntax error in a file the manifest loads means FXServer would fail too, so do not
  // restart. Errors in files the manifest does not load (old copies, examples) are only noted.
  const files = await listLuaFiles(info.dir);
  const checks = await checkLuaFiles(files);
  const diags: LuaDiagnostic[] = checks.flatMap((c) => c.diagnostics);
  const loads = manifestScriptMatcher(info.manifest);
  const preErrors: Issue[] = [];
  let unloadedErrors = 0;
  for (const d of diags) {
    if (d.severity !== 'error') continue;
    const rel = relative(info.dir, d.file).replace(/\\/g, '/');
    if (loads && !loads(rel)) {
      unloadedErrors++;
      if (unloadedErrors <= 5) notes.push(`lua_check error in ${rel}:${d.line} (not loaded by the manifest, ignored): ${d.message}`);
      continue;
    }
    preErrors.push({ source: 'lua_check', level: 'error', text: d.message, resource: res, file: `@${res}/${rel}`, line: d.line });
  }
  const precheck = { files: files.length, errors: preErrors, warnings: diags.length - preErrors.length };
  const baseResult = {
    resource: res,
    resourceDir: info.dir,
    precheck,
    warnings: [] as Issue[],
    unrelated: [] as Issue[],
    notes,
  };
  if (preErrors.length > 0) {
    await locate(ctx, preErrors);
    const mark = await ctx.hub.markToken();
    return {
      ...baseResult,
      status: 'FAIL',
      started: false,
      errors: preErrors,
      channels: { server: false, client: ctx.hub.devconConnected(), clientVia: ctx.hub.devconConnected() ? 'devcon' : 'none', bridge: false },
      coverage: 'Not restarted: Lua syntax errors found by lua_check. Fix them and call restart_and_verify again.',
      cursor: mark,
      elapsedMs: Date.now() - t0,
    };
  }

  // (b) Mark, (c) restart.
  let cursor: Cursor = await ctx.hub.mark();
  const collected: HubEvent[] = [];
  await runConsole(ctx, 'refresh');
  const ensure = await runConsole(ctx, `ensure ${res}`, 1500);
  if (ensure.fallbackReason) notes.push(`RCON unavailable, used the bridge: ${ensure.fallbackReason}`);
  if (ensure.note) notes.push(ensure.note);
  collected.push(...consoleEvents(ensure.output, ensure.via));

  // (d) Wait for the start signal, then settle until no new lines arrive.
  const life = lifecycleRe(res);
  const startedRe = new RegExp(`^Started resource ${esc(res)}(?![\\w-])`, 'i');
  const failedRe = new RegExp(`^Couldn't start resource ${esc(res)}(?![\\w-])`, 'i');
  let startedAt: number | undefined;
  let startSignal: string | undefined;
  let fileStartedAt: number | undefined;
  let failedAt: number | undefined;
  let lastNewAt = Date.now();
  const channels: RestartResult['channels'] = { server: false, client: false, clientVia: 'none', bridge: false };

  const scan = (evs: HubEvent[]): void => {
    for (const e of evs) {
      // Trusted start signals: the output of our own RCON command, and the bridge's own events on the 'resources'
      // channel (its onResourceStart event, or a console line FXServer itself tagged 'resources'). fxserver.log is plain
      // text: a script that prints a player's message with a newline in it can forge a "[ resources] Started resource x"
      // line there, so a start seen only in the file is checked with the bridge before it counts.
      const via = (e as { via?: string }).via;
      const resourcesChannel = (e.channel ?? '').trim().toLowerCase() === 'resources';
      const trusted = via === 'rcon' || (via === 'bridge' && e.source === 'bridge' && resourcesChannel);
      const fromFile = via === 'fxserver.log' && resourcesChannel;
      if (!trusted && !fromFile) continue;
      if (startedRe.test(e.text)) {
        if (trusted && startedAt === undefined) {
          startedAt = Date.now();
          startSignal = via;
        } else if (fromFile && fileStartedAt === undefined) fileStartedAt = Date.now();
      }
      if (failedAt === undefined && failedRe.test(e.text)) failedAt = Date.now();
    }
  };
  scan(collected);

  for (;;) {
    const r = await ctx.hub.read(cursor, { limit: 1000, bridgeConsole: 'include', dedupServer: false });
    cursor = r.cursor;
    channels.server ||= r.channels.server;
    channels.bridge ||= r.channels.bridge;
    channels.clientVia = r.channels.client;
    channels.client = r.channels.client === 'devcon';
    if (r.events.length > 0) {
      collected.push(...r.events);
      lastNewAt = Date.now();
      scan(r.events);
    }
    const now = Date.now();
    const from = startedAt ?? fileStartedAt ?? failedAt;
    const hardLimit = from !== undefined ? from + settleMs * 3 : t0 + timeoutMs;
    if (collected.length >= MAX_COLLECTED || (r.hasMore && now >= hardLimit)) {
      notes.push(`log flooded (${collected.length} events read): stopped reading early, later lines were not checked`);
      break;
    }
    if (r.hasMore) continue;
    if (from !== undefined) {
      // Quiet for settleMs after the signal, capped so a chatty server cannot keep us here forever.
      if (now - Math.max(from, lastNewAt) >= settleMs || now - from >= settleMs * 3) break;
    } else if (now - t0 >= timeoutMs) {
      break;
    }
    if (!channels.server && !channels.bridge && startedAt === undefined && now - t0 >= Math.min(timeoutMs, settleMs)) {
      notes.push('no server log file and no bridge: the start can only be seen in the RCON output');
      break;
    }
    await sleep(pollMs);
  }

  // A start seen only in fxserver.log counts when the bridge confirms the resource is started, or when the bridge
  // cannot be asked at all (then a note says the signal is unconfirmed).
  if (startedAt === undefined && fileStartedAt !== undefined) {
    const state = await bridgeResourceState(ctx, res);
    if (state === 'started') {
      startedAt = fileStartedAt;
      startSignal = 'fxserver.log (confirmed by the bridge)';
    } else if (state === undefined) {
      startedAt = fileStartedAt;
      startSignal = 'fxserver.log';
      notes.push('start seen in fxserver.log only and the bridge could not confirm it (log lines can be forged by scripts that print player text)');
    } else {
      notes.push(`fxserver.log has a "Started resource ${res}" line, but the bridge reports the resource as "${state}": the line was not treated as a start signal`);
    }
  }

  // Lines txAdmin flushed after our mark but printed before the restart belong to the previous run.
  const firstMark = collected.findIndex((e) => e.via === 'fxserver.log' && life.test(e.text));
  const relevantWindow = collected.filter((e, idx) => e.via !== 'fxserver.log' || firstMark < 0 || idx >= firstMark);

  // (e) Split by resource and resolve locations.
  const { errors, warnings, unrelated, omitted } = await analyzeWindow(ctx, relevantWindow, { resource: res });

  // (f) Verdict.
  let status: RestartResult['status'] = failedAt !== undefined || errors.length > 0 ? 'FAIL' : startedAt !== undefined ? 'PASS' : 'TIMEOUT';
  if (status === 'TIMEOUT') {
    notes.push(`no "Started resource ${res}" within ${timeoutMs} ms. Check the server console with read_server_log.`);
  }

  // devcon listens from the main menu on, so a connected F8 console does not mean client scripts ran.
  if (channels.client) {
    try {
      channels.playerInGame = (await ctx.bridge.ping()).players.length > 0;
    } catch {
      channels.playerInGame = null;
    }
  }
  const clientCovered = channels.client && channels.playerInGame === true;

  let tests: RestartResult['tests'];
  if (args.runTests && status === 'PASS') {
    try {
      tests = await ctx.bridge.test({ resource: res, side: clientCovered ? 'both' : 'server' });
      if (tests.status === 'FAIL') status = 'FAIL';
      if (tests.status === 'NO_TESTS') notes.push(`no tests registered; see run_test for the MCPTest convention`);
    } catch (e) {
      tests = { error: explainError(e, ctx.config) };
    }
  }

  let coverage: string;
  if (clientCovered) coverage = 'Server and client (F8 via devcon, player in game) were watched.';
  else if (channels.client && channels.playerInGame === false) {
    coverage =
      'F8 console connected but no player is in game (main menu or loading?): client scripts did not run, so this result ' +
      'covers the SERVER side only. Join the server and run restart_and_verify again to verify client scripts.';
  } else if (channels.client) {
    coverage =
      'Server and F8 console were watched, but whether a player is in game could not be checked (bridge unavailable): ' +
      'client scripts may not have run.';
  } else {
    coverage =
      'Client channel unavailable (game not running or F8 console not connected): this result covers the SERVER side only. ' +
      'Use launch_client, join, and run restart_and_verify again to verify client scripts.';
  }
  if (omitted.errors > 0 || omitted.warnings > 0) {
    notes.push(`${omitted.errors} more error(s) and ${omitted.warnings} more warning(s) omitted; use read_server_log with resource="${res}"`);
  }

  return {
    ...baseResult,
    status,
    started: startedAt !== undefined,
    ...(startSignal ? { startSignal } : {}),
    restartVia: ensure.via,
    ...(ensure.output ? { commandOutput: ensure.output.slice(0, 2000) } : {}),
    errors,
    warnings,
    unrelated,
    ...(omitted.errors > 0 || omitted.warnings > 0 ? { omitted } : {}),
    ...(tests ? { tests } : {}),
    channels,
    coverage,
    cursor: encodeCursor(cursor),
    elapsedMs: Date.now() - t0,
  };
}
