// Shared types for fivem-dev-mcp. Module implementations must conform to these shapes.

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

export type LogSource = 'server' | 'client' | 'bridge';
export type LogLevel = 'info' | 'warn' | 'error';

export interface LogEvent {
  source: LogSource;
  /**
   * Monotonic per source. File tails (server, client file): byte offset of the event's first line
   * (stable across re-reads). devcon: ring buffer counter. bridge: bridge-side event seq.
   */
  seq: number;
  /** Unix ms when this process received/read the event (log files carry no timestamps). */
  ts: number;
  /** Console channel without padding, e.g. "resources", "script:qb-core". */
  channel?: string;
  resource?: string;
  level: LogLevel;
  /** Color codes (^0-^9) stripped, no trailing newline. */
  text: string;
  /** Script ref as printed, e.g. "@qb-core/server/main.lua". */
  file?: string;
  line?: number;
  /** Continuation / traceback lines of a SCRIPT ERROR, color codes stripped. */
  trace?: string[];
}

/** Position inside a tailed file. */
export interface FileCursor {
  path: string;
  /** Byte offset of the next unread byte (always at a line start). */
  offset: number;
  /** File identity (fs.stat bigint ino as string, or "birthtimeMs:size0" fallback) to detect rotation. */
  id?: string;
}

/**
 * Combined cursor across sources. Serialized as one opaque token (see util.encodeCursor).
 * A missing field means "that source was never read".
 */
export interface Cursor {
  v: 1;
  server?: FileCursor;
  client?: FileCursor;
  /** Next devcon seq to read. */
  devcon?: number;
  /** Next bridge event seq to read. */
  bridge?: number;
  /** Set by a mark taken while the bridge was down: only bridge events from this time (ms) on are new. */
  bridgeAfter?: number;
  /**
   * wait_for_log only: console lines of resources that were delivered from the bridge ring and whose copy in fxserver.log
   * has not been seen yet, as a count per short hash of the line text. The late file copy is dropped against it.
   */
  ringSeen?: Record<string, number>;
}

export type CursorToken = string;

export interface ReadOptions {
  /** Max events returned after filtering. Default 200, hard max 1000. */
  limit?: number;
  /** Only events at or above this level. Default 'info'. */
  minLevel?: LogLevel;
  /** Only events whose resource equals this (case-insensitive). */
  resource?: string;
  /** Case-insensitive substring over text + trace. */
  grep?: string;
}

export interface ReadResult<C> {
  events: LogEvent[];
  /** Cursor to pass next time. Positioned after the last scanned line, not the last returned event. */
  next: C;
  /** True when limit cut the scan short; call again with `next`. */
  hasMore: boolean;
  /** Events lost between cursor and the oldest available data (ring overflow, file truncated). */
  skipped?: number;
  /** Human readable remark, e.g. "log rotated", "devcon not connected". */
  note?: string;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface Config {
  projectRoot: string;
  serverDataDir: string;
  resourcesDir: string;
  fxserverLogPath: string;
  clientLogDir: string;
  host: string;
  port: number;
  rconPassword?: string;
  bridgeToken?: string;
  bridgeResourceName: string;
  protectedResources: string[];
  devconPorts: number[];
  /** F8 console socket (devcon.dll). 'off' (default) never opens it, 'lazy' attaches only when a tool needs it and the game is idle. */
  devcon: 'off' | 'lazy';
  /** Where the lazy-mode lock and stand-down marker live. Default %LOCALAPPDATA%\fivem-dev-mcp. */
  devconStateDir: string;
  /** Wait after restart before reading logs (txAdmin flushes every ~5 s). */
  settleMs: number;
  nativesCacheDir: string;
  /** Lets host be a non-loopback address (FIVEM_ALLOW_REMOTE_HOST=1). Off by default. */
  allowRemoteHost?: boolean;
  /** Lets server_command run exec/set/add_ace/rcon_*... (FIVEM_ALLOW_DANGEROUS_CONSOLE=1). Off by default. */
  allowDangerousConsole?: boolean;
  /** Chrome DevTools port of the FiveM NUI (nui_devtools). Loopback only, the host is never configurable. Default 13172. */
  nuiDevtoolsPort: number;
  /**
   * Lets the input tools send real keyboard and mouse input (SendInput) to the FiveM window and bring it to the front,
   * and only when a call also asks for it with via "os". Off by default: every input tool then works in the background
   * and never touches window focus. allowOsInput in the config file or FIVEM_ALLOW_OS_INPUT=1.
   */
  allowOsInput: boolean;
  /**
   * Folder of saved scenarios (<scenariosDir>/<resource>/<name>.json). Default: "scenarios" next to the config file. It must be
   * outside the resources folder, so a script under test cannot plant steps.
   */
  scenariosDir?: string;
}

// ---------------------------------------------------------------------------
// RCON (src/rcon.ts)
// ---------------------------------------------------------------------------

export interface RconOptions {
  host: string;
  port: number;
  password?: string;
  /** Per request reply timeout. Default 3000. */
  timeoutMs?: number;
  /** Token bucket. Defaults: burst 5, refillMs 5000 (server limiter 0.2/s burst 5). */
  rateLimit?: { burst: number; refillMs: number };
  /** Max queued requests before QUEUE_FULL. Default 20. */
  maxQueue?: number;
}

export type RconErrorCode =
  | 'NO_PASSWORD' // not configured locally
  | 'INVALID_PASSWORD' // contains whitespace
  | 'INVALID_COMMAND' // empty or contains \n / \r / \0
  | 'SERVER_RCON_DISABLED' // "The server must set rcon_password..."
  | 'BAD_PASSWORD' // "Invalid password."
  | 'TIMEOUT' // no reply (server down, or reply lost)
  | 'QUEUE_FULL'
  | 'CLOSED'
  | 'NETWORK';

// ---------------------------------------------------------------------------
// Resources (src/resources.ts)
// ---------------------------------------------------------------------------

export interface ManifestSummary {
  kind: 'fxmanifest' | '__resource';
  fxVersion?: string;
  games: string[];
  lua54: boolean;
  clientScripts: string[];
  serverScripts: string[];
  sharedScripts: string[];
  files: string[];
  dependencies: string[];
  uiPage?: string;
  /** Set when the manifest failed to parse; other fields are best effort. */
  parseError?: string;
}

export interface ResourceInfo {
  name: string;
  /** Absolute resource directory. */
  dir: string;
  /** Bracket categories from resourcesDir, e.g. ["[qb]"]. */
  categories: string[];
  /** True when FXServer's scan would see it (only "[...]" dirs are recursed into). */
  loadable: boolean;
  manifest: ManifestSummary;
}

export interface FindResult {
  name: string;
  /** The single loadable copy, or null when none / ambiguous. */
  primary: ResourceInfo | null;
  /** Every copy found (loadable first). */
  all: ResourceInfo[];
  duplicateWarning?: string;
}

export interface ResolvedLocation {
  absPath: string;
  line: number;
  /** Lines around `line`, formatted "  12| code", target line prefixed with ">". */
  context: string[];
  resource?: string;
  exists: boolean;
}

// ---------------------------------------------------------------------------
// Devcon (src/devcon.ts)
// ---------------------------------------------------------------------------

export type DevconState = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'stopped' | 'disabled' | 'standby' | 'stood_down';

export interface DevconOptions {
  host: string;
  /** Tried in order. The first port that accepts is used, never two at once. Default [29200]. */
  ports: number[];
  /** Ring buffer capacity in events. Default 5000. */
  bufferSize?: number;
  /** Delay between reconnect attempts, only with reconnect true. Floor 60000 unless set explicitly. */
  reconnectMs?: number;
  /** Retry after a drop. Default false: one connection attempt per start(). */
  reconnect?: boolean;
  /** Write 8 zero bytes after this long without a write of ours (the game ignores them and resets its idle timer). Default 2000. */
  noopMs?: number;
  connectTimeoutMs?: number;
  /** Wait for this long without frames before a graceful stop closes the socket. Default 2000. */
  quietMs?: number;
}

export interface DevconStatus {
  state: DevconState;
  port?: number;
  connectedAt?: number;
  lastFrameAt?: number;
  lastError?: string;
  /** From AINF. */
  processInfo?: { gameName: string; appName: string; commandLine: string };
  channels: string[];
  commands: number;
  /** Oldest seq still in the ring, and the seq the next event will get. */
  firstSeq: number;
  nextSeq: number;
}

export type DevconErrorCode = 'NOT_CONNECTED' | 'INVALID_COMMAND' | 'WRITE_FAILED';

export interface DevconFrame {
  /** 4 ASCII chars: PPCR, AINF, CHAN, CVAR, PRNT, CMND. */
  type: string;
  /** Whole frame including the 10-byte header. */
  raw: Buffer;
}

// ---------------------------------------------------------------------------
// Client log file (src/clientLog.ts)
// ---------------------------------------------------------------------------

export interface ClientLogOptions {
  /** Directory holding CitizenFX_log_*.log files. */
  logDir: string;
  /** Bytes scanned back from EOF when readSince gets no cursor. Default 65536. */
  tailBytes?: number;
}

// ---------------------------------------------------------------------------
// Bridge (src/bridge.ts) - HTTP contract with the mcp_bridge resource
// ---------------------------------------------------------------------------

export type BridgeSide = 'server' | 'client';

export interface BridgeOk {
  ok: true;
}
export interface BridgeFail {
  ok: false;
  /** Machine code, see BridgeRemoteErrorCode. */
  error: string;
  message?: string;
  reason?: string;
}

export type BridgeRemoteErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'dev_mode_off'
  | 'dev_locked'
  | 'target_untrusted'
  | 'too_many_failures'
  | 'command_refused'
  | 'bridge_disabled'
  | 'not_found'
  | 'bad_request'
  | 'compile_error'
  | 'lua_error'
  | 'timeout'
  | 'player_required'
  | 'player_not_found'
  | 'resource_not_started'
  | 'screenshot_unavailable'
  | 'framework_unavailable'
  | 'not_supported'
  | 'player_not_loaded'
  | 'input_busy'
  | 'rate_limited'
  | 'command_unknown'
  | 'world_busy'
  | 'limit_reached'
  | 'model_not_loaded'
  | 'too_far'
  | 'no_waypoint'
  | 'target_unavailable'
  | 'unknown_action'
  | 'internal';

export interface BridgePlayer {
  id: number;
  name: string;
  /** v2: loopback / local machine / mcp_bridge.dev ace. Absent on old bridges. */
  trusted?: boolean;
}

/** v2 security block of GET /ping. Every field is optional so an old bridge still parses. */
export interface BridgeSecurity {
  devMode?: boolean;
  devLock?: boolean;
  lockReason?: 'untrusted_player' | 'too_many_players';
  players?: number;
  untrustedPlayers?: number;
  maxPlayers?: number;
  osAccess?: boolean;
  trustLinkLocal?: boolean;
  allowRemotePlayers?: boolean;
  localAddrsKnown?: boolean;
  /** Limits the bridge enforces for POST /input. */
  inputLimits?: BridgeInputLimits;
  /** Limits the bridge enforces for POST /world. */
  worldLimits?: BridgeWorldLimits;
}

export interface BridgeWorldLimits {
  maxRadius: number;
  maxList: number;
  maxModels: number;
  maxAlive: number;
  maxSpawnsPerStart: number;
  maxSpawnDistance: number;
  maxTargetHoldMs: number;
  maxWaitMs: number;
  perSecond: number;
  coordAbs: number;
  zMin: number;
  zMax: number;
}

export interface BridgeInputLimits {
  maxHoldMs: number;
  maxControls: number;
  maxControlId: number;
  perSecond: number;
  commandMaxLen: number;
}

export interface BridgePingResponse extends BridgeOk {
  bridge: string;
  version: number;
  /** os.time() * 1000 on the server. */
  serverTime: number;
  players: BridgePlayer[];
  security?: BridgeSecurity;
  /** Feature flags, e.g. "input", "player". A missing entry means the installed bridge is too old. */
  features?: string[];
  /** Random id of this start of the bridge (feature "bootid"). A different value means the bridge restarted. */
  bootId?: string;
  /** The seq the next ring event gets. It goes down when the bridge restarts. */
  eventSeq?: number;
  /** Detected framework (bridge with the player feature). Every field is optional. */
  framework?: BridgeFrameworkInfo;
}

export type BridgeInputKind = 'control' | 'command' | 'probe';

export interface BridgeInputRequest {
  kind: BridgeInputKind;
  player?: number;
  /** kind control: 1..4 distinct control ids, each 0..360. */
  controls?: number[];
  /** kind control/command: 0..2000, default 100. */
  holdMs?: number;
  /** kind command: "+name" (press and hold) or "name" (once). */
  command?: string;
}

export interface BridgeInputSeen {
  control: number;
  pressed: boolean;
  justPressed: boolean;
  disabledJustPressed: boolean;
  justReleased: boolean;
}

export interface BridgeInputResponse extends BridgeOk {
  player?: number;
  /** Always true: the numbers come from a player's game. */
  untrusted?: boolean;
  kind: BridgeInputKind;
  frames?: number;
  durationMs?: number;
  seen?: BridgeInputSeen[];
  registered?: boolean;
  /** For a "+name" command: whether "-name" is registered too. */
  releaseRegistered?: boolean;
  /** NUI focus at the start of the request (before the press). */
  nuiFocused: boolean;
  /** NUI focus two frames after the press or command (newer bridges only). */
  nuiFocusedAfter?: boolean;
  pauseMenu: boolean;
  screen?: { w: number; h: number };
  error?: string;
  message?: string;
}

export type WorldAction = 'teleport' | 'waypoint' | 'look' | 'list' | 'spawn' | 'delete' | 'targetOpen' | 'targetRelease' | 'probe';

/** What to aim at: exactly one of x,y,z, netId, spawnId or model (with radius). */
export interface BridgeWorldAim {
  x?: number;
  y?: number;
  z?: number;
  netId?: number;
  spawnId?: string;
  model?: string | number;
  radius?: number;
}

/** POST /world body. Which fields apply depends on action (see resource/mcp_bridge/README.md). */
export interface BridgeWorldRequest {
  action: WorldAction;
  player?: number;
  // teleport
  mode?: 'coords' | 'waypoint';
  x?: number;
  y?: number;
  z?: number;
  heading?: number;
  /** teleport: auto lets the bridge pick the server command when allowed, else natives. */
  prefer?: 'auto' | 'command' | 'native';
  keepVehicle?: boolean;
  ground?: boolean;
  // waypoint
  op?: 'get' | 'set' | 'clear';
  // look, targetOpen
  aim?: BridgeWorldAim;
  offsetZ?: number;
  turnPed?: boolean;
  rayLength?: number;
  // list
  radius?: number;
  types?: ('object' | 'ped' | 'vehicle')[];
  models?: (string | number)[];
  limit?: number;
  includePlayers?: boolean;
  // spawn
  kind?: 'object' | 'ped' | 'vehicle';
  model?: string | number;
  freeze?: boolean;
  networked?: boolean;
  // delete
  spawnId?: string;
  all?: boolean;
  // targetOpen
  res?: 'qb-target' | 'ox_target';
  command?: '+playerTarget' | 'playerTarget' | '+ox_target';
  toggle?: boolean;
  waitMs?: number;
  focus?: boolean;
  focusControl?: number;
  holdMs?: number;
}

export interface BridgeWorldResponse extends BridgeOk {
  player: number;
  /** Always true: the numbers come from a player's game. */
  untrusted: true;
  action: WorldAction;
  /** Sanitized reply of the client (fixed shape, see util.lua sanitizeWorld). */
  data: Record<string, unknown>;
}

export interface BridgeExecRequest {
  side: BridgeSide;
  code: string;
  /** Server id. Required for client side unless exactly one player is online. */
  player?: number;
  /** Default 5000, max 30000. */
  timeoutMs?: number;
}

export interface BridgeExecResponse extends BridgeOk {
  side: BridgeSide;
  player?: number;
  /** All return values, JSON-safe (functions/userdata -> "<function>" etc.). */
  results: unknown[];
  /** Everything the chunk passed to print(), one entry per call. */
  prints: string[];
  durationMs: number;
  /** v2: set on client-side runs; the output came from a player's machine. */
  untrusted?: boolean;
}

export interface BridgeEvent {
  seq: number;
  /** Server os.time() * 1000 (second resolution). */
  ts: number;
  kind: 'console' | 'resource' | 'exec' | 'test' | 'client_error';
  channel?: string;
  resource?: string;
  level: LogLevel;
  text: string;
}

export interface BridgeEventsResponse extends BridgeOk {
  events: BridgeEvent[];
  /** Pass as `since` next time. */
  next: number;
  /** Events dropped from the ring between `since` and the oldest kept. */
  dropped: number;
}

export interface BridgeResourceEntry {
  name: string;
  /** GetResourceState: started, stopped, starting, stopping, missing, uninitialized, unknown. */
  state: string;
  path?: string;
}

export interface BridgeResourcesResponse extends BridgeOk {
  resources: BridgeResourceEntry[];
}

export interface BridgeTestRequest {
  resource: string;
  side: BridgeSide | 'both';
  player?: number;
  /** Per side. Default 15000, max 60000. */
  timeoutMs?: number;
}

export interface BridgeTestCaseResult {
  name: string;
  side: BridgeSide;
  /** v2: 'client' results were reported by a player's client. */
  source?: 'server' | 'client';
  pass: boolean;
  ms: number;
  error?: string;
}

export interface BridgeTestResponse extends BridgeOk {
  resource: string;
  status: 'PASS' | 'FAIL' | 'NO_TESTS';
  passed: number;
  failed: number;
  results: BridgeTestCaseResult[];
  /** v2: some results came from a client. */
  clientReported?: boolean;
}

export interface BridgeScreenshotRequest {
  player?: number;
  /** 0..1, default 0.7. */
  quality?: number;
}

export interface BridgeScreenshotResponse extends BridgeOk {
  player: number;
  mimeType: 'image/jpeg';
  /** Raw base64 without data: prefix. */
  base64: string;
}

export type BridgePlayerAction =
  | 'get'
  | 'setJob'
  | 'setGang'
  | 'addMoney'
  | 'removeMoney'
  | 'addItem'
  | 'removeItem'
  | 'items'
  | 'jobs';

export interface BridgePlayerRequest {
  action: BridgePlayerAction;
  player?: number;
  job?: string;
  gang?: string;
  grade?: number;
  /** setJob only: set duty after the job (QBCore, Qbox, ESX). */
  onDuty?: boolean;
  moneyType?: string;
  amount?: number;
  reason?: string;
  item?: string;
  metadata?: Record<string, unknown>;
  query?: string;
  limit?: number;
}

export interface BridgePlayerResponse extends BridgeOk {
  action: BridgePlayerAction;
  framework?: string;
  inventory?: string | null;
  data: unknown;
}

export interface BridgeFrameworkInfo {
  name?: string;
  resource?: string | null;
  version?: string | null;
  ready?: boolean;
  forced?: boolean;
  inventory?: string | null;
  warning?: string;
}

export interface BridgeCommandRequest {
  command: string;
  /** Console lines are captured for this long after ExecuteCommand. Default 500, max 5000. */
  captureMs?: number;
}

export interface BridgeCanaryRequest {
  /** 16 lower case hex characters chosen by the MCP server. */
  nonce: string;
}

export interface BridgeCanaryResponse extends BridgeOk {
  /** How many canary lines the bridge printed. */
  printed: number;
}

export interface BridgeFlushMarkRequest {
  /** 16 lower case hex characters chosen by the MCP server. */
  nonce: string;
}

export interface BridgeFlushMarkResponse extends BridgeOk {
  /** Lines the bridge printed to stdout. */
  printed: number;
  /** flush.js wrote the stderr copy. False means the node part of the bridge is not running: the mark is useless. */
  stderr: boolean;
}

export interface BridgeCommandResponse extends BridgeOk {
  output: string[];
}

export interface BridgeClientOptions {
  host: string;
  port: number;
  resourceName: string;
  token?: string;
  /** Default HTTP timeout for calls without their own timeoutMs. Default 10000. */
  timeoutMs?: number;
  /** Injected for tests. Default globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Injected for tests. Default: non-internal addresses from os.networkInterfaces(). */
  localAddrs?: () => string[];
}

export type BridgeErrorCode =
  | 'NOT_CONFIGURED' // no token
  | 'UNREACHABLE' // ECONNREFUSED etc: server down
  | 'NOT_STARTED' // HTTP 404 from FXServer: bridge resource not running
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'TIMEOUT'
  | 'REMOTE' // ok:false from bridge, remoteCode holds BridgeRemoteErrorCode
  | 'BAD_RESPONSE';

// ---------------------------------------------------------------------------
// Lua check (src/luaCheck.ts)
// ---------------------------------------------------------------------------

export interface LuaDiagnostic {
  file: string;
  line: number;
  column: number;
  severity: 'error' | 'warning';
  /** 'syntax' from luaparse, 'cfxlua-unsupported' when an unneutralized CfxLua extension sits on that line. */
  code: 'syntax' | 'cfxlua-unsupported' | 'read-error' | 'skipped';
  message: string;
}

export interface LuaCheckResult {
  file: string;
  ok: boolean;
  diagnostics: LuaDiagnostic[];
}

// ---------------------------------------------------------------------------
// Natives (src/natives.ts)
// ---------------------------------------------------------------------------

export interface NativeParam {
  name: string;
  type: string;
  description?: string;
}

export interface NativeInfo {
  hash: string;
  /** UPPER_SNAKE as in the docs, e.g. GET_PLAYER_PED. */
  name: string;
  /** Lua/JS global, e.g. GetPlayerPed; "N_0x..." for unnamed natives. */
  luaName: string;
  namespace: string;
  params: NativeParam[];
  returnType: string;
  /** Truncated to 500 chars. */
  description?: string;
  /** 'client' | 'server' | 'shared'; gta5 natives without apiset are 'client'. */
  apiset: string;
  game: 'gta5' | 'cfx';
}

export interface NativeSearchOptions {
  /** Default 20, max 100. */
  limit?: number;
  apiset?: 'client' | 'server' | 'shared';
}
