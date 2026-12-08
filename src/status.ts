// status: what is up, what is configured, and what the user still has to do.
import { WORLD_OUTDATED_TEXT } from './world.js';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppContext } from './context.js';
import { explainError } from './explain.js';
import { BridgeError, RconError } from './errors.js';
import type { BridgePlayer, BridgeSecurity } from './types.js';
import { sanitizeUntrusted } from './util.js';

export interface StatusReport {
  server: { up: boolean; url: string; version?: string; error?: string };
  players: { count: number | null; list?: BridgePlayer[] };
  rcon: { configured: boolean; ok: boolean; error?: string };
  bridge: {
    configured: boolean;
    ok: boolean;
    version?: number;
    error?: string;
    /** From GET /ping; absent for an old bridge. */
    framework?: { name?: string; version?: string | null; inventory?: string | null; ready?: boolean; forced?: boolean };
  };
  devcon: { mode?: string; state: string; note?: string; port?: number; game?: string; lastError?: string };
  serverLog: { path: string; exists: boolean; ageSec?: number };
  clientLog: { latest: string | null; ageSec?: number };
  /** Presence only, values are never read out. */
  serverCfg: {
    path: string;
    found: boolean;
    rconPassword?: boolean;
    bridgeToken?: boolean;
    ensuresBridge?: boolean;
    /** mcp_bridge_token defined with setr/sets: it would be replicated to every client. */
    tokenReplicated?: boolean;
    bridgeDev?: boolean;
    /** An endpoint_add_* line listens on 0.0.0.0. */
    listensOnAllInterfaces?: boolean;
    maxClients?: number;
    /** sv_master1 / sv_listingIPOverride lines suggest a public listing. */
    publicListing?: boolean;
  };
  /** Which input paths work, each checked within 1.5 s. Failures only add notes. */
  input: InputStatus;
  /** From GET /ping (bridge v2); absent for an old bridge. */
  security?: BridgeSecurity;
  /** Security findings, most severe first. Booleans and counts only, never secret values. */
  warnings: string[];
  missing: string[];
}

export interface InputStatus {
  /** Background only (default), or background plus explicit OS input. */
  mode: string;
  /** The bridge lists the "input" feature. null when the bridge could not be asked. */
  bridgeInput: boolean | null;
  nuiDevtools: { port: number; ok: boolean; browser?: string; note?: string };
  osInput: { enabled: boolean; windowFound?: boolean; foreground?: boolean; note?: string };
  notes: string[];
}

const INPUT_CHECK_MS = 1500;

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const t = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`${what} did not answer in ${ms} ms`)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

async function inputStatus(ctx: AppContext, bridgeInput: boolean | null): Promise<InputStatus> {
  const { config } = ctx;
  const port = config.nuiDevtoolsPort ?? 13172;
  const out: InputStatus = { mode: config.allowOsInput === true ? 'background, OS input allowed with via "os"' : 'background only', bridgeInput, nuiDevtools: { port, ok: false }, osInput: { enabled: config.allowOsInput === true }, notes: [] };
  if (bridgeInput === false) out.notes.push('the installed mcp_bridge has no input feature: copy resource/mcp_bridge to the server and restart it by hand');
  const nui = (async () => {
    try {
      const v = await within(ctx.nuiFactory().probeVersion(), INPUT_CHECK_MS, 'NUI debugger');
      out.nuiDevtools = { port, ok: true, browser: v.browser };
    } catch (e) {
      out.nuiDevtools = { port, ok: false, note: (e as Error).message.slice(0, 200) };
      out.notes.push('NUI debugger is off: type nui_devtools in the F8 console to let nui_state, nui_click and nui_type read pages');
    }
  })();
  const os = (async () => {
    if (config.allowOsInput !== true) {
      // No helper is started: reading the window list is not needed for background input.
      out.osInput.note = 'off (default): the input tools never touch window focus. allowOsInput in the config or FIVEM_ALLOW_OS_INPUT=1 allows via "os"';
      return;
    }
    try {
      const w = await within(ctx.osInput.window(), INPUT_CHECK_MS, 'OS input helper');
      out.osInput = { enabled: true, windowFound: true, foreground: w.foreground };
    } catch (e) {
      out.osInput = { enabled: true, windowFound: false, note: (e as Error).message.slice(0, 200) };
    }
  })();
  await Promise.all([nui, os]);
  out.notes.push(
    'background input works with the game behind other windows (tested live). A minimized game was not tested, scripts that read raw keys do not see injected controls. screenshot returns the game scene, and the NUI pages as a second image when the NUI debugger is on (nui_devtools in F8)',
  );
  return out;
}

/** Checks server.cfg for the lines this tool needs; returns booleans and numbers only (never secret values). */
export async function inspectServerCfg(path: string, bridgeName: string): Promise<StatusReport['serverCfg']> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return { path, found: false };
  }
  const name = bridgeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const code = text
    .split(/\r?\n/)
    .filter((l) => !/^\s*(#|\/\/)/.test(l))
    .join('\n');
  const maxClients = /^[ \t]*(?:sets?[ \t]+)?sv_maxclients[ \t]+"?(\d+)/im.exec(code)?.[1];
  return {
    path,
    found: true,
    rconPassword: /^[ \t]*(?:set[ \t]+)?rcon_password[ \t]+"?[^"\s]/im.test(text),
    bridgeToken: /^[ \t]*set[ \t]+mcp_bridge_token[ \t]+"?[^"\s]/im.test(text),
    ensuresBridge: new RegExp(`^[ \\t]*(?:ensure|start)[ \\t]+${name}\\b`, 'im').test(text),
    tokenReplicated: /^[ \t]*(?:setr|sets)[ \t]+mcp_bridge_token\b/im.test(code),
    bridgeDev: /^[ \t]*set[ \t]+mcp_bridge_dev[ \t]+"?true/im.test(code),
    listensOnAllInterfaces: /^[ \t]*endpoint_add_(?:udp|tcp)[ \t]+"?0\.0\.0\.0:/im.test(code),
    ...(maxClients !== undefined ? { maxClients: Number(maxClients) } : {}),
    publicListing: /^[ \t]*(?:sv_master1[ \t]+"?[^"\s]|sv_listingIPOverride\b)/im.test(code),
  };
}

async function getJson(ctx: AppContext, path: string): Promise<unknown> {
  const res = await ctx.fetchImpl(`http://${ctx.config.host}:${ctx.config.port}${path}`, { signal: AbortSignal.timeout(2500) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function getStatus(ctx: AppContext): Promise<StatusReport> {
  const { config } = ctx;
  const missing: string[] = [];
  const url = `http://${config.host}:${config.port}/info.json`;

  const server: StatusReport['server'] = { up: false, url };
  try {
    const info = (await getJson(ctx, '/info.json')) as { server?: string };
    server.up = true;
    if (typeof info.server === 'string') server.version = info.server;
  } catch (e) {
    server.error = e instanceof Error ? e.message : String(e);
  }

  const players: StatusReport['players'] = { count: null };
  const rcon: StatusReport['rcon'] = { configured: !!config.rconPassword, ok: false };
  let security: BridgeSecurity | undefined;
  let bridgeInput: boolean | null = null;
  let bridgePlayer: boolean | null = null;
  let bridgeWorld: boolean | null = null;
  let frameworkWarning: string | undefined;
  const bridge: StatusReport['bridge'] = { configured: !!config.bridgeToken, ok: false };

  const readPlayers = async (): Promise<void> => {
    try {
      const list = await getJson(ctx, '/players.json');
      if (Array.isArray(list)) players.count = list.length;
    } catch {
      // players.json can be disabled; the bridge ping below also lists players.
    }
  };
  // One RCON send, as before. Its errors are added to "missing" after the reads, so the order of the list stays the same.
  let rconMissing: string | undefined;
  const readRcon = async (): Promise<void> => {
    try {
      await ctx.rcon.send('version');
      rcon.ok = true;
    } catch (e) {
      rcon.error = explainError(e, config);
      if (e instanceof RconError && e.code !== 'TIMEOUT') rconMissing = rcon.error;
    }
  };
  let bridgeMissing: string | undefined;
  let pingPlayers: BridgePlayer[] | undefined;
  const readBridge = async (): Promise<void> => {
    try {
      const p = await ctx.bridge.ping();
      bridge.ok = true;
      bridge.version = p.version;
      pingPlayers = p.players.map((pl) => ({ ...pl, name: sanitizeUntrusted(pl.name, 64) }));
      players.list = pingPlayers;
      security = p.security;
      bridgeInput = Array.isArray(p.features) && p.features.includes('input');
      bridgePlayer = Array.isArray(p.features) && p.features.includes('player');
      bridgeWorld = Array.isArray(p.features) && p.features.includes('world');
      const f = p.framework;
      if (f && typeof f === 'object') {
        const fw: NonNullable<StatusReport['bridge']['framework']> = {};
        if (typeof f.name === 'string') fw.name = sanitizeUntrusted(f.name, 16);
        if (typeof f.version === 'string') fw.version = sanitizeUntrusted(f.version, 32);
        else if (f.version === null) fw.version = null;
        if (typeof f.inventory === 'string') fw.inventory = sanitizeUntrusted(f.inventory, 32);
        else if (f.inventory === null) fw.inventory = null;
        if (typeof f.ready === 'boolean') fw.ready = f.ready;
        if (typeof f.forced === 'boolean') fw.forced = f.forced;
        bridge.framework = fw;
        if (f.ready === false) frameworkWarning = `Framework ${fw.name ?? '?'} is not ready (its resource is not started).`;
        if (typeof f.warning === 'string') frameworkWarning = `Bridge framework: ${sanitizeUntrusted(f.warning, 200)}`;
      }
    } catch (e) {
      bridge.error = explainError(e, config);
      if (e instanceof BridgeError && e.code !== 'UNREACHABLE') bridgeMissing = bridge.error;
    }
  };
  // The three reads are independent once the server answers: run them together.
  if (server.up) {
    await Promise.all([readPlayers(), rcon.configured ? readRcon() : undefined, bridge.configured ? readBridge() : undefined]);
    if (pingPlayers) players.count ??= pingPlayers.length;
  }
  if (rconMissing) missing.push(rconMissing);
  if (bridgeMissing) missing.push(bridgeMissing);

  const ds = ctx.devcon.status();
  const gs = ctx.devconGate.status();
  const devcon: StatusReport['devcon'] = { mode: gs.mode, state: gs.mode === 'off' || gs.state === 'stood_down' ? gs.state : ds.state === 'connected' ? 'connected' : gs.state };
  if (gs.note) devcon.note = gs.note;
  if (ds.port !== undefined) devcon.port = ds.port;
  if (ds.processInfo) devcon.game = `${ds.processInfo.appName} (${ds.processInfo.gameName})`;
  if (ds.lastError) devcon.lastError = ds.lastError;

  const serverLog: StatusReport['serverLog'] = { path: config.fxserverLogPath, exists: false };
  try {
    const st = await stat(config.fxserverLogPath);
    serverLog.exists = true;
    serverLog.ageSec = Math.round((Date.now() - st.mtimeMs) / 1000);
  } catch {
    // reported below
  }
  const clientLog: StatusReport['clientLog'] = { latest: await ctx.clientLog.latestFile() };
  if (clientLog.latest) {
    try {
      clientLog.ageSec = Math.round((Date.now() - (await stat(clientLog.latest)).mtimeMs) / 1000);
    } catch {
      // vanished
    }
  }
  const serverCfg = await inspectServerCfg(join(config.serverDataDir, 'server.cfg'), config.bridgeResourceName);

  // Prerequisites, most blocking first.
  if (!server.up) missing.push(`Server is not running (${url} unreachable). Start it from txAdmin.`);
  if (!config.rconPassword) {
    missing.push(
      serverCfg.rconPassword
        ? 'server.cfg has rcon_password, but fivem-dev-mcp does not: set FIVEM_RCON_PASSWORD (same value) in the MCP server env.'
        : 'RCON off: add `rcon_password "<secret-without-spaces>"` to server.cfg, restart the server, and set FIVEM_RCON_PASSWORD to the same value. Keep UDP 30120 firewalled to localhost.',
    );
  }
  if (!config.bridgeToken) {
    missing.push(
      `Bridge off: copy resource/mcp_bridge into the server resources folder, add \`set mcp_bridge_token "<secret>"\` and \`ensure ${config.bridgeResourceName}\` to server.cfg, restart, and set MCP_BRIDGE_TOKEN. Needed for exec_lua, run_test, player, screenshot.`,
    );
  } else if (serverCfg.found && (!serverCfg.bridgeToken || !serverCfg.ensuresBridge)) {
    missing.push(`server.cfg is missing ${!serverCfg.bridgeToken ? '`set mcp_bridge_token ...` ' : ''}${!serverCfg.ensuresBridge ? `\`ensure ${config.bridgeResourceName}\`` : ''}`.trim());
  }
  if (!serverLog.exists) missing.push(`fxserver.log not found at ${config.fxserverLogPath}: set fxserverLogPath (FIVEM_SERVER_LOG).`);
  if (bridge.ok && players.count === 0) {
    missing.push('No player in game: client scripts are not covered. Use launch_client and join.');
  }

  const warnings = securityWarnings(ctx, serverCfg, security);
  if (bridgePlayer === false) warnings.push('bridge is outdated: copy resource/mcp_bridge and ensure it');
  if (frameworkWarning) warnings.push(frameworkWarning);
  const input = await inputStatus(ctx, bridgeInput);
  if (bridgeWorld === false) input.notes.push(WORLD_OUTDATED_TEXT);
  return { server, players, rcon, bridge, devcon, serverLog, clientLog, serverCfg, input, ...(security ? { security } : {}), warnings, missing };
}

/** One line for the status text, e.g. "Framework: qb 1.3.0, inventory qb-inventory". Empty when the bridge reports none. */
export function frameworkLine(bridge: StatusReport['bridge']): string {
  const f = bridge.framework;
  if (!f) return '';
  const name = [f.name ?? 'unknown', f.version ?? ''].filter((x) => x !== '').join(' ');
  return `Framework: ${name}, inventory ${f.inventory ?? 'none'}`;
}

function securityWarnings(ctx: AppContext, cfg: StatusReport['serverCfg'], sec: BridgeSecurity | undefined): string[] {
  const w: string[] = [];
  const { config } = ctx;
  if (cfg.tokenReplicated) {
    w.push('CRITICAL: server.cfg defines mcp_bridge_token with setr/sets, which sends it to every connecting client. Use plain `set`, then rotate the token.');
  }
  if (config.allowRemoteHost) w.push('allowRemoteHost is on: RCON and bridge traffic leave this machine. Only use it on a trusted network.');
  if (config.allowDangerousConsole) w.push('allowDangerousConsole is on: server_command can run exec/set/add_ace/rcon_* and read secret convars.');
  if (cfg.found && cfg.bridgeDev) w.push('mcp_bridge_dev is "true": the bridge runs Lua for anyone holding the token. Keep that for a private dev server only.');
  if (cfg.listensOnAllInterfaces && cfg.rconPassword) {
    w.push('server.cfg listens on 0.0.0.0 and sets rcon_password: firewall UDP 30120 RCON from the internet, or bind the endpoint to a private address.');
  }
  if (cfg.maxClients !== undefined && cfg.maxClients > 8) w.push(`sv_maxclients is ${cfg.maxClients}: this looks like a public server. Do not install the bridge there.`);
  if (cfg.publicListing) w.push('server.cfg has a master-list / listing line: the server may be publicly listed.');
  if (sec) {
    if (sec.devMode === false) w.push('Bridge dev routes are off (mcp_bridge_dev not "true"): exec_lua, run_test, screenshot, player need `set mcp_bridge_dev "true"`.');
    if (sec.devLock) w.push(`Bridge dev routes are LOCKED (${sec.lockReason ?? 'unknown'}): ${sec.untrustedPlayers ?? '?'} untrusted player(s) of ${sec.players ?? '?'} online, limit ${sec.maxPlayers ?? '?'}.`);
    if (sec.osAccess) w.push('mcp_bridge_allow_os is on: exec_lua can use io/os on the server. Turn it off unless you need it.');
    if (sec.allowRemotePlayers) w.push('mcp_bridge_allow_remote_players is on: remote players do not lock the dev routes and can be targeted.');
    if (sec.trustLinkLocal) w.push('mcp_bridge_trust_linklocal is on: link-local (169.254.x.x) players count as trusted.');
    if (sec.localAddrsKnown === false) w.push('The bridge has not seen this machine\'s addresses yet (X-MCP-Local-Addrs): LAN-address players of your own PC count as untrusted until it has.');
  }
  return w;
}

/**
 * The machine readable block of the status text, without what the text above it already says. The field names are the
 * same as in the full report. Missing items and security warnings are not repeated here, they are printed in full above.
 */
export function compactStatus(s: StatusReport): Record<string, unknown> {
  const base = (p: string | null | undefined): string | null => (p ? (p.split(/[\/]/).pop() ?? p) : null);
  const { path: _cfgPath, ...cfg } = s.serverCfg;
  const { path: _logPath, ...log } = s.serverLog;
  const { url: _url, ...server } = s.server;
  return {
    server: s.server.up ? server : s.server,
    players: s.players,
    rcon: s.rcon,
    // The framework is in the line above the block: not repeated here.
    bridge: (({ framework: _f, ...b }) => (s.bridge.framework ? b : s.bridge))(s.bridge),
    // The note about the off mode repeats the default, it stays only when something else is going on.
    devcon: s.devcon.mode === 'off' ? { mode: s.devcon.mode, state: s.devcon.state } : s.devcon,
    serverLog: s.serverLog.exists ? log : s.serverLog,
    clientLog: { ...s.clientLog, latest: base(s.clientLog.latest) },
    serverCfg: s.serverCfg.found ? cfg : s.serverCfg,
    input: {
      mode: s.input.mode,
      bridgeInput: s.input.bridgeInput,
      nuiDevtools: (({ browser: _b, ...n }) => n)(s.input.nuiDevtools),
      osInput: { enabled: s.input.osInput.enabled, ...(s.input.osInput.windowFound !== undefined ? { windowFound: s.input.osInput.windowFound } : {}), ...(s.input.osInput.foreground !== undefined ? { foreground: s.input.osInput.foreground } : {}) },
      // The fixed background input note is left out. Notes about something wrong stay.
      notes: s.input.notes.filter((n) => !n.startsWith('background input works with the game behind other windows')),
    },
    // The numeric limits are fixed bridge settings: verbose true has them. The flags that decide what is allowed stay.
    ...(s.security ? { security: compactSecurity(s.security) } : {}),
  };
}

function compactSecurity(sec: NonNullable<StatusReport['security']>): Record<string, unknown> {
  const { execLimits: _e, inputLimits: _i, worldLimits: _w, maxPlayers: _m, players: _p, ...rest } = sec as unknown as Record<string, unknown>;
  return rest;
}

/** Warnings that describe the normal state of a private dev server. They are named in one line, the full text is in verbose. */
const STANDING = [/^mcp_bridge_dev is "true"/, /^server\.cfg listens on 0\.0\.0\.0 and sets rcon_password/, /^sv_maxclients is \d+: this looks like a public server/];
const STANDING_SHORT = ['bridge dev routes on (mcp_bridge_dev true)', 'RCON password with the server on 0.0.0.0', 'sv_maxclients above 8'];

/** The status text. Default: a short answer, security warnings verbatim only when something besides the standing dev setup is wrong. */
export function renderStatus(s: StatusReport, verbose: boolean): string {
  const head = s.missing.length === 0 ? 'All channels ready.' : `Missing prerequisites:\n- ${s.missing.join('\n- ')}`;
  const fw = frameworkLine(s.bridge);
  const fwPart = fw ? `\n\n${fw}` : '';
  if (verbose) {
    const warn = s.warnings.length > 0 ? `\n\nSecurity warnings:\n- ${s.warnings.join('\n- ')}` : '';
    return `${head}${warn}${fwPart}\n\n${JSON.stringify(s, null, 2)}`;
  }
  const loud = s.warnings.filter((w) => !STANDING.some((re) => re.test(w)));
  const standing = STANDING.map((re, i) => (s.warnings.some((w) => re.test(w)) ? STANDING_SHORT[i] : undefined)).filter((x): x is string => x !== undefined);
  const warn = loud.length > 0 ? `\n\nSecurity warnings:\n- ${loud.join('\n- ')}` : '';
  const note = standing.length > 0 ? `\n\nStanding dev setup notes: ${standing.join(', ')}. status with verbose true prints the full warnings.` : '';
  return `${head}${warn}${note}${fwPart}\n\n${JSON.stringify(compactStatus(s))}`;
}
