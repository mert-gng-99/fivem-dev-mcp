// Wires every module from one Config. No sockets are opened until a tool runs (the F8 socket stays off unless devcon is lazy and a tool asks).
import { BridgeClient } from './bridge.js';
import { ClientLogTail } from './clientLog.js';
import { DevconClient } from './devcon.js';
import { DevconGate } from './devconGate.js';
import { EventHub } from './events.js';
import { NativeIndex } from './natives.js';
import { NuiDevtools } from './nui.js';
import { homedir } from 'node:os';
import { OsInput } from './osInput.js';
import { RconClient } from './rcon.js';
import { ResourceIndex } from './resources.js';
import { ServerLogTail } from './serverLog.js';
import type { Config } from './types.js';

export interface AppContext {
  config: Config;
  rcon: RconClient;
  bridge: BridgeClient;
  devcon: DevconClient;
  /** Decides whether the F8 socket may be used at all. Mode off (default): never. */
  devconGate: DevconGate;
  serverLog: ServerLogTail;
  clientLog: ClientLogTail;
  resources: ResourceIndex;
  natives: NativeIndex;
  hub: EventHub;
  /** Opens a URL with the OS handler. Injected for tests. */
  openUrl: (url: string) => Promise<void>;
  /** HTTP fetch used for info.json/players.json. Injected for tests. */
  fetchImpl: typeof fetch;
  /** Real keyboard and mouse input to the game window (starts its helper on first use). */
  osInput: OsInput;
  /** A new NUI DevTools client for one tool call. Injected for tests. */
  nuiFactory: () => NuiDevtools;
}

export interface ContextOverrides {
  openUrl?: AppContext['openUrl'];
  fetchImpl?: typeof fetch;
  rconTimeoutMs?: number;
  devcon?: DevconClient;
  devconGate?: DevconGate;
  osInput?: OsInput;
  nuiFactory?: () => NuiDevtools;
}

export function createContext(config: Config, o: ContextOverrides = {}): AppContext {
  const fetchImpl = o.fetchImpl ?? globalThis.fetch;
  const rcon = new RconClient({
    host: config.host,
    port: config.port,
    ...(config.rconPassword ? { password: config.rconPassword } : {}),
    ...(o.rconTimeoutMs ? { timeoutMs: o.rconTimeoutMs } : {}),
  });
  const bridge = new BridgeClient({
    host: config.host,
    port: config.port,
    resourceName: config.bridgeResourceName,
    ...(config.bridgeToken ? { token: config.bridgeToken } : {}),
    // Without an override the bridge uses plainHttpFetch: global fetch adds Sec-Fetch-Mode, which the bridge refuses.
    ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}),
  });
  const devcon = o.devcon ?? new DevconClient({ host: '127.0.0.1', ports: config.devconPorts, reconnect: false });
  const serverLog = new ServerLogTail({ logPath: config.fxserverLogPath });
  const clientLog = new ClientLogTail({ logDir: config.clientLogDir });
  const devconGate =
    o.devconGate ??
    new DevconGate({ config, devcon, clientLog, ping: () => bridge.ping(), stateDir: config.devconStateDir });
  return {
    config,
    rcon,
    bridge,
    devcon,
    devconGate,
    serverLog,
    clientLog,
    resources: new ResourceIndex({ resourcesDir: config.resourcesDir }),
    natives: new NativeIndex({ cacheDir: config.nativesCacheDir }),
    hub: new EventHub({ serverLog, clientLog, devcon, bridge }),
    openUrl: o.openUrl ?? openUrlDefault,
    fetchImpl,
    osInput: o.osInput ?? new OsInput({ enabled: () => config.allowOsInput === true }),
    nuiFactory: o.nuiFactory ?? (() => new NuiDevtools({ port: config.nuiDevtoolsPort })),
  };
}

/** The part of child_process.spawn openUrlDefault uses. Injected for tests. */
export type SpawnLike = (file: string, args: string[], opts: { stdio: 'ignore'; cwd: string }) => {
  on(event: 'error', fn: (e: Error) => void): unknown;
  on(event: 'exit', fn: (code: number | null) => void): unknown;
};

export async function openUrlDefault(url: string, spawnImpl?: SpawnLike): Promise<void> {
  const run: SpawnLike = spawnImpl ?? ((await import('node:child_process')).spawn as unknown as SpawnLike);
  await new Promise<void>((resolve, reject) => {
    // FiveM refuses a fivem:// launch whose parent is not the shell ("This application should be
    // launched directly from the shell or a web browser"), so Explorer opens the URL. Explorer
    // hands it to the registered protocol handler and exits with 1 even when that worked.
    const explorer = `${process.env.SystemRoot ?? 'C:\\Windows'}\\explorer.exe`;
    const child = run(explorer, [url], { stdio: 'ignore', cwd: homedir() });
    child.on('error', reject);
    child.on('exit', () => resolve());
  });
}

export async function disposeContext(ctx: AppContext): Promise<void> {
  await ctx.devconGate.dispose().catch(() => undefined);
  await ctx.rcon.close().catch(() => undefined);
  ctx.osInput.dispose();
}
