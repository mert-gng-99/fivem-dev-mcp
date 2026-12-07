// Config: built-in defaults <- fivem-dev-mcp.config.json <- env.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod/v4';
import { ConfigError } from './errors.js';
import type { Config } from './types.js';

export const CONFIG_FILE_NAME = 'fivem-dev-mcp.config.json';

/** True when `child` is `parent` or lies below it. */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Project root = parent of src/ or dist/. */
export function defaultProjectRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

// Placeholder layout. Set the real paths in fivem-dev-mcp.config.json or env.
const SERVER_BASE = 'C:\\FXServer\\txData';

export function machineDefaults(env: NodeJS.ProcessEnv, projectRoot: string): Omit<Config, 'rconPassword' | 'bridgeToken'> {
  const serverDataDir = join(SERVER_BASE, 'server-data');
  const localAppData = env.LOCALAPPDATA ?? join(env.USERPROFILE ?? 'C:\\Users\\Default', 'AppData', 'Local');
  return {
    projectRoot,
    serverDataDir,
    resourcesDir: join(serverDataDir, 'resources'),
    fxserverLogPath: join(SERVER_BASE, 'default', 'logs', 'fxserver.log'),
    clientLogDir: join(localAppData, 'FiveM', 'FiveM.app', 'logs'),
    host: '127.0.0.1',
    port: 30120,
    bridgeResourceName: 'mcp_bridge',
    protectedResources: ['mcp_bridge', 'qb-core', 'qbx_core', 'es_extended', 'ox_core', 'ox_inventory', 'ox_lib', 'oxmysql'],
    devconPorts: [29200],
    devcon: 'off',
    devconStateDir: join(localAppData, 'fivem-dev-mcp'),
    settleMs: 6000,
    nativesCacheDir: join(projectRoot, '.cache', 'natives'),
    nuiDevtoolsPort: 13172,
    allowOsInput: false,
  };
}

const port = z.number().int().min(1).max(65535);
const noWhitespace = z.string().min(1).regex(/^\S+$/, 'must not contain whitespace');

const FileSchema = z
  .object({
    serverDataDir: z.string().min(1),
    resourcesDir: z.string().min(1),
    fxserverLogPath: z.string().min(1),
    clientLogDir: z.string().min(1),
    host: z.string().min(1),
    port,
    rconPassword: noWhitespace,
    bridgeToken: z.string().min(1),
    bridgeResourceName: z.string().regex(/^[\w.-]+$/),
    protectedResources: z.array(z.string()),
    devconPorts: z.array(port).min(1),
    devcon: z.enum(['off', 'lazy']),
    devconStateDir: z.string().min(1),
    settleMs: z.number().int().min(0).max(60000),
    nativesCacheDir: z.string().min(1),
    allowRemoteHost: z.boolean(),
    allowDangerousConsole: z.boolean(),
    nuiDevtoolsPort: port,
    allowOsInput: z.boolean(),
    scenariosDir: z.string().min(1),
    /** Old name. Accepted so an old config file still loads, but it can no longer turn OS input on. */
    osInput: z.boolean(),
  })
  .partial()
  .strict();

export type ConfigFile = z.infer<typeof FileSchema>;

function list(v: string | undefined): string[] | undefined {
  if (v === undefined || v.trim() === '') return undefined;
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

function num(name: string, v: string | undefined): number | undefined {
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ConfigError(`${name} is not a number`);
  return n;
}

/** '1' / 'true' / 'yes' turn a flag on; anything else leaves the file value alone. */
function flag(v: string | undefined): boolean | undefined {
  return v !== undefined && /^(1|true|yes)$/i.test(v.trim()) ? true : undefined;
}

/** '0' / 'false' / 'no' / 'off' turn a flag off, '1' / 'true' / 'yes' / 'on' turn it on; anything else leaves the file value alone. */
function onOff(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  if (/^(0|false|no|off)$/i.test(v.trim())) return false;
  if (/^(1|true|yes|on)$/i.test(v.trim())) return true;
  return undefined;
}

const PLACEHOLDER_RE = /change.?me|secret|example|password|placeholder|chars|set-via|pick-a|token/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/** Alphabet, digit and keyboard walks: 8 characters in a row from one of these make a secret guessable. */
const WALKS = ['abcdefghijklmnopqrstuvwxyz', '01234567890', 'qwertyuiopasdfghjklzxcvbnm'];
const WALK_LEN = 8;

/**
 * Why a secret is unacceptable (never includes the value), or undefined when it is fine. The bridge applies the same
 * rules in Lua (McpUtil.weakSecretReason), so a value accepted here is accepted there.
 */
export function weakSecretReason(value: string, minLen: number): string | undefined {
  if (value.length < minLen) return `shorter than ${minLen} characters`;
  if (new Set(value).size < Math.min(8, Math.floor(value.length / 3))) return 'made of too few different characters';
  if (value.length <= 1024) {
    for (let p = 1; p <= Math.floor(value.length / 2); p++) {
      if (value.slice(p) === value.slice(0, value.length - p)) return 'a short pattern repeated';
    }
  }
  const lower = value.toLowerCase();
  if (PLACEHOLDER_RE.test(value)) return 'looks like a placeholder';
  for (const walk of WALKS) {
    const rev = [...walk].reverse().join('');
    for (let i = 0; i + WALK_LEN <= walk.length; i++) {
      if (lower.includes(walk.slice(i, i + WALK_LEN)) || lower.includes(rev.slice(i, i + WALK_LEN))) {
        return 'contains an alphabet, digit or keyboard sequence';
      }
    }
  }
  return undefined;
}

function nonEmpty(v: string | undefined): string | undefined {
  return v === undefined || v.trim() === '' ? undefined : v.trim();
}

function devconMode(v: string | undefined): 'off' | 'lazy' | undefined {
  const t = nonEmpty(v)?.toLowerCase();
  if (t === undefined) return undefined;
  if (t === 'off' || t === 'lazy') return t;
  throw new ConfigError('FIVEM_DEVCON must be "off" or "lazy"');
}

/** Env overrides. Secrets come only from here or the (gitignored) config file. */
export function envOverrides(env: NodeJS.ProcessEnv): ConfigFile {
  const o: Record<string, unknown> = {
    serverDataDir: nonEmpty(env.FIVEM_SERVER_DATA_DIR),
    resourcesDir: nonEmpty(env.FIVEM_RESOURCES_DIR),
    fxserverLogPath: nonEmpty(env.FIVEM_SERVER_LOG),
    clientLogDir: nonEmpty(env.FIVEM_CLIENT_LOG_DIR),
    host: nonEmpty(env.FIVEM_HOST),
    port: num('FIVEM_PORT', env.FIVEM_PORT),
    rconPassword: nonEmpty(env.FIVEM_RCON_PASSWORD),
    bridgeToken: nonEmpty(env.MCP_BRIDGE_TOKEN),
    bridgeResourceName: nonEmpty(env.MCP_BRIDGE_RESOURCE),
    protectedResources: list(env.FIVEM_PROTECTED_RESOURCES),
    devconPorts: list(env.FIVEM_DEVCON_PORTS)?.map((p) => num('FIVEM_DEVCON_PORTS', p) as number),
    devcon: devconMode(env.FIVEM_DEVCON),
    devconStateDir: nonEmpty(env.FIVEM_DEVCON_STATE_DIR),
    settleMs: num('FIVEM_SETTLE_MS', env.FIVEM_SETTLE_MS),
    nativesCacheDir: nonEmpty(env.FIVEM_NATIVES_CACHE_DIR),
    allowRemoteHost: flag(env.FIVEM_ALLOW_REMOTE_HOST),
    allowDangerousConsole: flag(env.FIVEM_ALLOW_DANGEROUS_CONSOLE),
    nuiDevtoolsPort: num('FIVEM_NUI_DEVTOOLS_PORT', env.FIVEM_NUI_DEVTOOLS_PORT),
    allowOsInput: onOff(env.FIVEM_ALLOW_OS_INPUT),
    scenariosDir: nonEmpty(env.FIVEM_SCENARIOS_DIR),
  };
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return parseLayer(o, 'environment');
}

function parseLayer(raw: unknown, where: string): ConfigFile {
  const r = FileSchema.safeParse(raw);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new ConfigError(`Invalid config in ${where}: ${msg}`);
  }
  return r.data;
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  projectRoot?: string;
  /** Overrides FIVEM_DEV_MCP_CONFIG and <projectRoot>/fivem-dev-mcp.config.json. */
  configPath?: string;
}

export function loadConfig(opts: LoadConfigOptions = {}): Config {
  const env = opts.env ?? process.env;
  const projectRoot = opts.projectRoot ?? defaultProjectRoot();
  const configPath = opts.configPath ?? nonEmpty(env.FIVEM_DEV_MCP_CONFIG) ?? join(projectRoot, CONFIG_FILE_NAME);

  let fileLayer: ConfigFile = {};
  if (existsSync(configPath)) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(configPath, 'utf8'));
    } catch (e) {
      throw new ConfigError(`Cannot parse ${configPath}: ${(e as Error).message}`);
    }
    fileLayer = parseLayer(raw, configPath);
  }

  const { osInput: legacyOsInput, ...fileRest } = fileLayer;
  const merged = { ...machineDefaults(env, projectRoot), ...fileRest, ...envOverrides(env) } as Config;
  // OS input is opt-in only. The old switches can still turn it off, never on.
  if (legacyOsInput === false || onOff(env.FIVEM_OS_INPUT) === false) merged.allowOsInput = false;
  merged.allowOsInput = merged.allowOsInput === true;
  // If only serverDataDir was overridden, follow it for resourcesDir.
  if ((fileLayer.serverDataDir || env.FIVEM_SERVER_DATA_DIR) && !fileLayer.resourcesDir && !env.FIVEM_RESOURCES_DIR) {
    merged.resourcesDir = join(merged.serverDataDir, 'resources');
  }
  validateSecurity(merged);
  // Saved scenarios live next to the config file unless told otherwise, and never inside the resources folder.
  merged.scenariosDir = resolve(dirname(configPath), merged.scenariosDir ?? 'scenarios');
  if (isInside(merged.resourcesDir, merged.scenariosDir) || isInside(merged.scenariosDir, merged.resourcesDir)) {
    throw new ConfigError('scenariosDir must be outside the resources folder (a script under test could plant scenario steps there). Choose another folder or leave it unset');
  }
  if (!isAbsolute(merged.nativesCacheDir)) merged.nativesCacheDir = resolve(projectRoot, merged.nativesCacheDir);
  // The bridge is always protected from restart/stop.
  if (!merged.protectedResources.includes(merged.bridgeResourceName)) {
    merged.protectedResources = [...merged.protectedResources, merged.bridgeResourceName];
  }
  return merged;
}

/** Config safe to show in tool output: secrets replaced by "set"/"unset". */
export function redactConfig(c: Config): Record<string, unknown> {
  return {
    ...c,
    rconPassword: c.rconPassword ? 'set' : 'unset',
    bridgeToken: c.bridgeToken ? 'set' : 'unset',
    allowRemoteHost: !!c.allowRemoteHost,
    allowDangerousConsole: !!c.allowDangerousConsole,
    nuiDevtoolsPort: c.nuiDevtoolsPort,
    allowOsInput: c.allowOsInput === true,
  };
}

/** Refuses non-loopback hosts and weak or placeholder secrets. Messages never contain the values. */
function validateSecurity(c: Config): void {
  const host = c.host.replace(/^\[|\]$/g, '').toLowerCase();
  if (!LOOPBACK_HOSTS.has(host) && !c.allowRemoteHost) {
    throw new ConfigError(
      `host "${c.host}" is not a loopback address. The bridge and RCON must stay on this machine (127.0.0.1, ::1 or localhost). ` +
        'Set allowRemoteHost=true (FIVEM_ALLOW_REMOTE_HOST=1) only if you really need a remote host',
    );
  }
  const hint = 'generate one with `openssl rand -hex 32`';
  if (c.bridgeToken !== undefined) {
    const why = weakSecretReason(c.bridgeToken, 32);
    if (why) throw new ConfigError(`bridgeToken is ${why}; use at least 32 random characters (${hint})`);
  }
  if (c.rconPassword !== undefined) {
    const why = weakSecretReason(c.rconPassword, 16);
    if (why) throw new ConfigError(`rconPassword is ${why}; use at least 16 random characters without spaces (${hint})`);
  }
}
