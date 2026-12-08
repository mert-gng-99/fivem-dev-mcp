// teleport, look_at, world and target: pure helpers (coords, hashes, option matching, target UI table) and the actions
// that talk to the bridge's /world route. Everything the game reports comes back untrusted.
import type { AppContext } from './context.js';
import { BridgeError, FivemMcpError } from './errors.js';
import { foldText, nuiClick, nuiState } from './nuiActions.js';
import { untrustedBlock } from './tools/common.js';
import { sanitizeUntrusted, sleep } from './util.js';
import type { ActionReport } from './verify.js';
import { requireDevStrict } from './tools/gameTools.js';
import type { BridgePingResponse, BridgeWorldAim, BridgeWorldRequest, BridgeWorldResponse } from './types.js';

// ---------------------------------------------------------------------------
// Limits (the bridge enforces the same numbers)
// ---------------------------------------------------------------------------

export const COORD_ABS = 16000;
export const Z_MIN = -500;
export const Z_MAX = 3000;
/** qb-target and ox_target only offer options within a few meters. */
export const TARGET_NEAR_M = 7;

// ---------------------------------------------------------------------------
// Coordinates
// ---------------------------------------------------------------------------

export interface ParsedCoords {
  x: number;
  y: number;
  z?: number;
  heading?: number;
}

const NUM = '[-+]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[eE][-+]?\\d+)?';
const NUM_FULL = new RegExp(`^${NUM}$`);
const NAMED_AXIS = new RegExp(`^(x|y|z|w|h|heading)\\s*=\\s*(${NUM})$`, 'i');
const MAX_COORD_TEXT = 200;

function badCoords(why: string): FivemMcpError {
  return new FivemMcpError('BAD_ARGS', `coords: ${why}. Use "vector3(1.0, 2.0, 3.0)", "vec4(x, y, z, h)", "{x=1.0, y=2.0, z=3.0}", "x, y, z" or "[x, y, z]"`);
}

/**
 * Reads a coordinate from the text forms a resource config uses. Linear time, at most 200 characters, finite numbers
 * within the bridge bounds. A heading is wrapped into 0..360.
 */
export function parseCoords(input: string): ParsedCoords {
  if (typeof input !== 'string') throw badCoords('not text');
  const s = input.trim();
  if (s.length === 0 || s.length > MAX_COORD_TEXT) throw badCoords(`text must be 1 to ${MAX_COORD_TEXT} characters`);
  let kind: 'vec3' | 'vec4' | undefined;
  let body = s;
  const fn = /^(vector3|vec3|vector4|vec4)\s*\(/i.exec(s);
  if (fn) {
    kind = fn[1]!.toLowerCase().endsWith('4') ? 'vec4' : 'vec3';
    if (!s.endsWith(')')) throw badCoords('missing closing bracket');
    body = s.slice(fn[0].length, -1);
  } else if (/^[({[]/.test(s)) {
    const close = { '(': ')', '{': '}', '[': ']' }[s[0] as '(' | '{' | '['];
    if (!s.endsWith(close)) throw badCoords('missing closing bracket');
    body = s.slice(1, -1);
  }
  if (/,\s*,/.test(body)) throw badCoords('empty value between commas');
  const parts = body.replace(/\s*=\s*/g, '=').trim().split(/\s*,\s*|\s+/).filter((p) => p !== '');
  let x: number | undefined;
  let y: number | undefined;
  let z: number | undefined;
  let h: number | undefined;
  if (parts.length > 0 && parts.every((p) => NAMED_AXIS.test(p))) {
    for (const p of parts) {
      const m = NAMED_AXIS.exec(p)!;
      const v = Number(m[2]);
      switch (m[1]!.toLowerCase()) {
        case 'x': x = v; break;
        case 'y': y = v; break;
        case 'z': z = v; break;
        default: h = v;
      }
    }
  } else {
    if (parts.length < 2 || parts.length > 4) throw badCoords('2 to 4 numbers expected');
    if (!parts.every((p) => NUM_FULL.test(p))) throw badCoords('not a list of numbers');
    const n = parts.map(Number);
    [x, y, z, h] = n;
    if (kind === 'vec3' && n.length !== 3) throw badCoords('vector3 takes 3 numbers');
    if (kind === 'vec4' && n.length !== 4) throw badCoords('vector4 takes 4 numbers');
  }
  if (x === undefined || y === undefined) throw badCoords('x and y are needed');
  for (const v of [x, y, z, h]) if (v !== undefined && !Number.isFinite(v)) throw badCoords('numbers must be finite');
  if (Math.abs(x) > COORD_ABS || Math.abs(y) > COORD_ABS) throw badCoords(`x and y must be within +-${COORD_ABS}`);
  if (z !== undefined && (z < Z_MIN || z > Z_MAX)) throw badCoords(`z must be ${Z_MIN} to ${Z_MAX}`);
  const out: ParsedCoords = { x, y };
  if (z !== undefined) out.z = z;
  if (h !== undefined) out.heading = ((h % 360) + 360) % 360;
  return out;
}

/** The GTA joaat hash of a model name (lower-cased), as a signed 32-bit integer. */
export function joaat(name: string): number {
  let h = 0;
  for (const ch of name.toLowerCase()) {
    h = (h + ch.charCodeAt(0)) >>> 0;
    h = (h + (h << 10)) >>> 0;
    h = (h ^ (h >>> 6)) >>> 0;
  }
  h = (h + (h << 3)) >>> 0;
  h = (h ^ (h >>> 11)) >>> 0;
  h = (h + (h << 15)) >>> 0;
  return h | 0;
}

export function dist3(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);
}

export function dist2(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2);
}

// ---------------------------------------------------------------------------
// Option matching
// ---------------------------------------------------------------------------

/** Exact match after trim (case-insensitive), then a unique substring match. Returns the index into labels. */
export function pickOption(labels: string[], want: string): number {
  const w = want.trim().toLowerCase();
  const list = labels.map((l) => l.trim().toLowerCase());
  // The labels come from a page any script controls: they only appear inside an untrusted block.
  const shown = `. Offered options:\n${untrustedBlock('offered options', labels.length > 0 ? labels.map((l) => `"${sanitizeUntrusted(l, 60)}"`).join('\n') : '(none)', 100)}`;
  const exact = list.flatMap((l, i) => (l === w ? [i] : []));
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) throw new FivemMcpError('TARGET_OPTION_AMBIGUOUS', `${exact.length} options have the label you gave. Use list true to see them${shown}`);
  const part = list.flatMap((l, i) => (w !== '' && l.includes(w) ? [i] : []));
  if (part.length === 1) return part[0]!;
  if (part.length > 1) throw new FivemMcpError('TARGET_OPTION_AMBIGUOUS', `the label you gave matches ${part.length} options. Give more of the label${shown}`);
  throw new FivemMcpError('TARGET_OPTION_NOT_FOUND', `no option matches the label you gave${shown}`);
}

// ---------------------------------------------------------------------------
// Target systems
// ---------------------------------------------------------------------------

export interface TargetUi {
  resource: 'qb-target' | 'ox_target';
  /** NUI frame (resource name). */
  frame: string;
  /** Key mapping command that holds the target key. */
  hold: '+ox_target' | '+playerTarget';
  /** Command of the toggle mode, when the resource has one. */
  toggle?: 'playerTarget';
  /** GTA control that gives the page focus. */
  focusControl: 24 | 238;
  optionSelector: string;
  labelSelector?: string;
}

/** ox_target comes first: its manifest can provide qb-target, so a started ox_target must win. */
export const TARGET_UIS: TargetUi[] = [
  { resource: 'ox_target', frame: 'ox_target', hold: '+ox_target', focusControl: 24, optionSelector: '#options-wrapper > .option-container', labelSelector: '.option-label' },
  { resource: 'qb-target', frame: 'qb-target', hold: '+playerTarget', toggle: 'playerTarget', focusControl: 238, optionSelector: '#target-label > div[id^="target-option-"]' },
];

export const NO_TARGET_TEXT = 'neither qb-target nor ox_target is started. Use press_key and nui_click for this script\'s own interaction';

/** The target system to use: the first started entry of TARGET_UIS, or the forced one. */
export function detectTarget(resources: { name: string; state: string }[], force?: 'qb-target' | 'ox_target'): TargetUi {
  const started = new Set(resources.filter((r) => r.state === 'started').map((r) => r.name));
  const pool = force ? TARGET_UIS.filter((u) => u.resource === force) : TARGET_UIS;
  const ui = pool.find((u) => started.has(u.resource));
  if (!ui) {
    throw new FivemMcpError('TARGET_UNAVAILABLE', force ? `${force} is not started. Leave system out to use the one that runs, or use press_key and nui_click for this script's own interaction` : NO_TARGET_TEXT);
  }
  return ui;
}

// ---------------------------------------------------------------------------
// Bridge feature
// ---------------------------------------------------------------------------

export const WORLD_OUTDATED_TEXT =
  'the installed mcp_bridge has no world feature: copy resource/mcp_bridge to the server resources folder (it adds client/world.lua), then run "refresh" and "ensure mcp_bridge" in the server console (server_command)';

export function requireWorldFeature(ping: Pick<BridgePingResponse, 'features'>): void {
  if (!Array.isArray(ping.features) || !ping.features.includes('world')) throw new FivemMcpError('BRIDGE_OUTDATED', WORLD_OUTDATED_TEXT);
}

// ---------------------------------------------------------------------------
// Aim arguments (look_at and target)
// ---------------------------------------------------------------------------

export interface AimArgs {
  x?: number | undefined;
  y?: number | undefined;
  z?: number | undefined;
  coords?: string | undefined;
  netId?: number | undefined;
  spawnId?: string | undefined;
  model?: string | number | undefined;
  radius?: number | undefined;
}

/** Exactly one aim target, as the bridge wants it. undefined when none was given and it is optional. */
export function buildAim(a: AimArgs, required: boolean): BridgeWorldAim | undefined {
  const hasXyz = a.x !== undefined || a.y !== undefined || a.z !== undefined;
  const kinds = [hasXyz || a.coords !== undefined, a.netId !== undefined, a.spawnId !== undefined, a.model !== undefined].filter(Boolean).length;
  if (kinds === 0) {
    if (required) throw new FivemMcpError('BAD_ARGS', 'give one aim target: x,y,z (or coords), netId, spawnId or model');
    return undefined;
  }
  if (kinds > 1) throw new FivemMcpError('BAD_ARGS', 'give only one aim target: x,y,z (or coords), netId, spawnId or model');
  if (hasXyz && a.coords !== undefined) throw new FivemMcpError('BAD_ARGS', 'give x,y,z or coords, not both');
  if (a.coords !== undefined) {
    const c = parseCoords(a.coords);
    if (c.z === undefined) throw new FivemMcpError('BAD_ARGS', 'aiming needs x, y and z in coords');
    return { x: c.x, y: c.y, z: c.z };
  }
  if (hasXyz) {
    if (a.x === undefined || a.y === undefined || a.z === undefined) throw new FivemMcpError('BAD_ARGS', 'x, y and z go together');
    return { x: a.x, y: a.y, z: a.z };
  }
  if (a.netId !== undefined) return { netId: a.netId };
  if (a.spawnId !== undefined) return { spawnId: a.spawnId };
  return { model: a.model!, ...(a.radius !== undefined ? { radius: a.radius } : {}) };
}

// ---------------------------------------------------------------------------
// Calling the bridge
// ---------------------------------------------------------------------------

/**
 * A bridge answer that means "the game did not do it" and is not a usage error. reason is a fixed word or text of this
 * file; message is the bridge or client text, which only goes into the untrusted part of a report.
 */
export function softFailure(e: unknown): { reason: string; message?: string } | undefined {
  if (!(e instanceof BridgeError)) return undefined;
  if (e.code === 'TIMEOUT') return { reason: 'the bridge call timed out: the game may have run it and answered late' };
  if (e.code !== 'REMOTE') return undefined;
  switch (e.remoteCode) {
    case 'timeout':
      return { reason: 'the player\'s game did not answer the bridge in time: it may have run the request and answered late' };
    case 'not_found':
    case 'no_waypoint':
    case 'command_unknown':
    case 'too_far':
    case 'model_not_loaded':
    case 'limit_reached':
    case 'target_unavailable':
      return { reason: e.remoteCode, message: sanitizeUntrusted(e.message, 300) };
    default:
      return undefined;
  }
}

/** Runs one /world request after the strict dev gate and the world feature check. */
export async function callWorld(ctx: AppContext, req: BridgeWorldRequest, ping?: BridgePingResponse): Promise<BridgeWorldResponse> {
  const p = ping ?? (await requireDevStrict(ctx));
  requireWorldFeature(p);
  return ctx.bridge.world(req);
}

export function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function vec(v: unknown): { x: number; y: number; z: number } | undefined {
  const r = asRecord(v);
  return typeof r['x'] === 'number' && typeof r['y'] === 'number' ? { x: r['x'], y: r['y'], z: typeof r['z'] === 'number' ? r['z'] : 0 } : undefined;
}

// ---------------------------------------------------------------------------
// teleport
// ---------------------------------------------------------------------------

let lastTeleportFrom: { x: number; y: number; z: number } | undefined;

/** Test hook. */
export function resetWorldState(): void {
  lastTeleportFrom = undefined;
}

/** Test hook. */
export function getLastTeleportFrom(): { x: number; y: number; z: number } | undefined {
  return lastTeleportFrom;
}

export interface TeleportArgs {
  to?: 'coords' | 'waypoint' | 'back' | undefined;
  x?: number | undefined;
  y?: number | undefined;
  z?: number | undefined;
  heading?: number | undefined;
  coords?: string | undefined;
  method?: 'auto' | 'command' | 'native' | undefined;
  keepVehicle?: boolean | undefined;
  player?: number | undefined;
}

const SKIP_TEXT: Record<string, string> = {
  no_qb_core: 'this is not a QBCore server (or Qbox runs), so there is no /tp command to use',
  not_registered: 'the server has no /tp or /tpm command from qb-core',
  no_ace: 'the player has no command.tp ace',
  needs_ground: 'the ground height had to be looked up, which /tp does not do',
  zero_axis: '/tp refuses a 0 on any axis',
  forced: 'method native was asked for',
};

export async function teleportAction(ctx: AppContext, a: TeleportArgs): Promise<ActionReport> {
  const to = a.to ?? 'coords';
  let x = a.x;
  let y = a.y;
  let z = a.z;
  let heading = a.heading;
  if (to !== 'coords' && (a.x !== undefined || a.y !== undefined || a.z !== undefined || a.coords !== undefined)) {
    throw new FivemMcpError('BAD_ARGS', `to "${to}" takes no coordinates`);
  }
  if (to === 'coords') {
    if (a.coords !== undefined) {
      if (a.x !== undefined || a.y !== undefined || a.z !== undefined) throw new FivemMcpError('BAD_ARGS', 'give x,y,z or coords, not both');
      const c = parseCoords(a.coords);
      x = c.x;
      y = c.y;
      z = c.z;
      heading = heading ?? c.heading;
    }
    if (x === undefined || y === undefined) throw new FivemMcpError('BAD_ARGS', 'give x and y (and z), or coords, or to "waypoint" or "back"');
  } else if (to === 'back') {
    if (!lastTeleportFrom) throw new FivemMcpError('BAD_ARGS', 'no earlier teleport in this session: pass coords. The "from" field of the last teleport result has them');
    ({ x, y, z } = lastTeleportFrom);
  }
  const ping = await requireDevStrict(ctx);
  requireWorldFeature(ping);
  const req: BridgeWorldRequest = {
    action: 'teleport',
    mode: to === 'waypoint' ? 'waypoint' : 'coords',
    ...(to === 'waypoint' ? {} : { x: x!, y: y!, ...(z !== undefined ? { z } : {}) }),
    ...(heading !== undefined ? { heading } : {}),
    prefer: a.method ?? 'auto',
    ...(a.keepVehicle !== undefined ? { keepVehicle: a.keepVehicle } : {}),
    ...(a.player !== undefined ? { player: a.player } : {}),
  };
  const goalText = to === 'waypoint' ? 'waypoint' : `${x}, ${y}${z !== undefined ? `, ${z}` : ' (ground)'}`;
  let r: BridgeWorldResponse;
  try {
    r = await ctx.bridge.world(req);
  } catch (e) {
    const why = softFailure(e);
    if (why === undefined) throw e;
    return {
      delivered: false,
      via: 'bridge',
      details: { to: goalText, reason: why.reason },
      ...(why.message !== undefined ? { playerData: { message: why.message } } : {}),
      notes: ['the player may have moved: read the coords with player or world before the next try'],
    };
  }
  const tp = asRecord(r.data['teleport']);
  const from = vec(tp['from']);
  if (from) lastTeleportFrom = from;
  const distance = typeof tp['distance'] === 'number' ? tp['distance'] : undefined;
  const arrived = tp['arrived'] === true;
  // Only fixed words reach details and notes: the reply comes from the player's game.
  const method = tp['method'] === 'command' ? 'command' : 'native';
  const fellBack = tp['fallbackFrom'] === 'command';
  const skipped = typeof tp['commandSkipped'] === 'string' && Object.hasOwn(SKIP_TEXT, tp['commandSkipped']) ? tp['commandSkipped'] : undefined;
  const notes: string[] = [];
  notes.push(arrived ? `ARRIVED${distance !== undefined ? ` (distance ${distance} m)` : ''}` : `NOT_ARRIVED${distance !== undefined ? ` (distance ${distance} m from the goal)` : ''}`);
  const drift = typeof tp['drift'] === 'number' ? tp['drift'] : undefined;
  if (tp['falling'] === true) {
    notes.push('the player fell through the map after the teleport (the z is below the ground or has no collision under it), so the bridge put the player back where the teleport started. Leave z out to find the ground');
  } else if (drift !== undefined && drift >= 2) {
    notes.push(
      `the player moved ${Math.round(drift * 10) / 10} m in the half second after the teleport: the point is probably inside a building or under a surface (the game pushes the ped out), or a script moved the player. Pick a point on open ground, or leave z out to find the ground`,
    );
  }
  const mine = vec(tp['to']);
  const server = vec(tp['serverCoords']);
  if (mine && server && dist3(mine, server) > 5) {
    notes.push(`the server sees the player ${Math.round(dist3(mine, server))} m from the client's coords: the server value can lag a few hundred ms, read it again with player`);
  }
  if (fellBack) notes.push('the server command did not move the player in time, so natives finished the move');
  if (skipped !== undefined && skipped !== 'forced') notes.push(`${SKIP_TEXT[skipped]}, so the bridge teleported with natives`);
  if (tp['groundFound'] === true) notes.push('the ground height was looked up at the x,y');
  const report: ActionReport = {
    delivered: true,
    via: method,
    details: {
      to: goalText,
      method,
      arrived,
      ...(tp['falling'] === true ? { falling: true } : {}),
      ...(distance !== undefined ? { distance } : {}),
      ...(fellBack ? { fallbackFrom: 'command' } : {}),
      ...(skipped !== undefined ? { commandSkipped: skipped } : {}),
    },
    playerData: tp,
    notes,
    // The bridge writes a world line into its ring before it asks the game.
    auditExpected: true,
  };
  return report;
}

// ---------------------------------------------------------------------------
// target
// ---------------------------------------------------------------------------

export interface TargetArgs extends AimArgs {
  option?: string | undefined;
  list?: boolean | undefined;
  resource?: 'qb-target' | 'ox_target' | undefined;
  waitMs?: number | undefined;
  focus?: boolean | undefined;
  holdMs?: number | undefined;
  player?: number | undefined;
}

export interface TargetRun {
  ui: TargetUi;
  offered: string[];
  open: Record<string, unknown>;
  clicked?: { label: string; index: number; report: ActionReport };
  /** Why no option showed up, when offered is empty. */
  whyEmpty?: string;
  notes: string[];
}

async function requireNui(ctx: AppContext): Promise<void> {
  try {
    await ctx.nuiFactory().probeVersion();
  } catch {
    throw new FivemMcpError(
      'NUI_UNAVAILABLE',
      'the NUI debugger is closed, and without it the target options cannot be read or clicked (type nui_devtools in the F8 console of the game once)',
    );
  }
}

interface Visible {
  label: string;
  index: number;
}

async function readOptions(ctx: AppContext, ui: TargetUi, player: number | undefined): Promise<{ options: Visible[]; note?: string }> {
  try {
    // The NUI focus flag is not needed to read the options: no bridge probe here.
    const r = await nuiState(ctx, { frame: ui.frame, selector: ui.optionSelector, limit: 20, skipProbe: true, ...(player !== undefined ? { player } : {}) });
    const frames = Array.isArray(r.data['frames']) ? (r.data['frames'] as Record<string, unknown>[]) : [];
    const matches = frames.flatMap((f) => (Array.isArray(f['matches']) ? (f['matches'] as Record<string, unknown>[]) : []));
    const options: Visible[] = [];
    for (const m of matches) {
      if (m['visible'] !== true) continue;
      const label = String(m['text'] ?? '').replace(/\s+/g, ' ').trim();
      if (label !== '' && typeof m['index'] === 'number') options.push({ label, index: m['index'] });
    }
    return { options };
  } catch (e) {
    if (e instanceof FivemMcpError && e.code === 'NUI_FRAME_NOT_FOUND') return { options: [], note: `the ${ui.frame} page is not open` };
    throw e;
  }
}

function whyNoOptions(open: Record<string, unknown>, ui: TargetUi): string {
  const aim = asRecord(open['aim']);
  const parts: string[] = [];
  if (open['success'] === false) parts.push(`${ui.resource} reported no target under the crosshair`);
  if (aim['hit'] === false) parts.push('the camera ray hit nothing');
  else if (aim['hitIsTarget'] === false) parts.push('the camera ray hit another entity than the wanted one');
  if (typeof aim['pedDistance'] === 'number' && aim['pedDistance'] > TARGET_NEAR_M) {
    parts.push(`the player is ${Math.round(aim['pedDistance'])} m away and options only show within about ${TARGET_NEAR_M} m (teleport closer, then look_at)`);
  }
  if (parts.length === 0) parts.push('the page showed no option (the script may add options only for other jobs or items)');
  return parts.join('. ');
}

/**
 * Opens the target menu like a player (aim, hold the key, give the page focus), reads the options, optionally clicks one,
 * and always releases the key.
 */
export async function runTarget(ctx: AppContext, a: TargetArgs, mode: 'list' | 'select'): Promise<TargetRun> {
  const aim = buildAim(a, false);
  const ping = await requireDevStrict(ctx);
  requireWorldFeature(ping);
  const res = await ctx.bridge.resources();
  const ui = detectTarget(res.resources, a.resource);
  await requireNui(ctx);
  const notes: string[] = [];
  const base: BridgeWorldRequest = {
    action: 'targetOpen',
    res: ui.resource,
    focusControl: ui.focusControl,
    ...(aim ? { aim } : {}),
    ...(a.waitMs !== undefined ? { waitMs: a.waitMs } : {}),
    ...(a.focus !== undefined ? { focus: a.focus } : {}),
    ...(a.holdMs !== undefined ? { holdMs: a.holdMs } : {}),
    ...(a.player !== undefined ? { player: a.player } : {}),
  };
  try {
    let open: BridgeWorldResponse;
    try {
      open = await ctx.bridge.world({ ...base, command: ui.hold });
    } catch (e) {
      // qb-target in toggle mode has playerTarget instead of +playerTarget.
      if (e instanceof BridgeError && e.remoteCode === 'command_unknown' && ui.toggle) {
        notes.push(`${ui.hold} is not registered: ${ui.resource} runs in toggle mode, so ${ui.toggle} was used`);
        open = await ctx.bridge.world({ ...base, command: ui.toggle, toggle: true });
      } else {
        throw e;
      }
    }
    const target = asRecord(open.data['target']);
    if (target['focused'] === false && a.focus !== false && target['success'] !== false) notes.push('the page did not get NUI focus: the click goes through the NUI debugger, which does not need it');
    let read = await readOptions(ctx, ui, a.player);
    // qb-target says there is no target under the crosshair after waiting waitMs: one more read is enough to confirm it.
    const retries = ui.resource === 'qb-target' && target['success'] === false ? 1 : 3;
    for (let i = 0; i < retries && read.options.length === 0; i++) {
      await sleep(200);
      read = await readOptions(ctx, ui, a.player);
    }
    if (read.note) notes.push(read.note);
    const offered = read.options.map((o) => o.label);
    const run: TargetRun = { ui, offered, open: target, notes };
    if (offered.length === 0) {
      run.whyEmpty = whyNoOptions(target, ui);
      return run;
    }
    if (mode === 'list') return run;
    const at = pickOption(offered, a.option ?? '');
    let chosen = read.options[at]!;
    const click = (c: Visible) =>
      nuiClick(ctx, { frame: ui.frame, selector: ui.optionSelector, index: c.index, via: 'cdp', expectText: foldText(c.label), ...(a.player !== undefined ? { player: a.player } : {}) });
    let report: ActionReport;
    try {
      // The click checks the element text again right before it clicks, so a page that re-rendered in between is
      // never clicked at a stale index.
      report = await click(chosen);
    } catch (e) {
      if (!(e instanceof FivemMcpError && e.code === 'NUI_ELEMENT_CHANGED')) throw e;
      // One more try on a fresh read, and only for the very same label.
      const again = await readOptions(ctx, ui, a.player);
      const same = again.options.filter((o) => o.label === chosen.label);
      if (same.length !== 1) {
        throw new FivemMcpError('TARGET_OPTION_CHANGED', 'the target options changed between reading and clicking and the chosen option is gone or no longer unique: nothing was clicked. Run target again');
      }
      chosen = same[0]!;
      report = await click(chosen);
    }
    run.clicked = { label: chosen.label, index: chosen.index, report };
    return run;
  } finally {
    try {
      await ctx.bridge.world({ action: 'targetRelease', ...(a.player !== undefined ? { player: a.player } : {}) });
    } catch {
      // The client releases the key on its own at the hold deadline and when the bridge stops.
    }
  }
}

export async function targetAction(ctx: AppContext, a: TargetArgs): Promise<ActionReport> {
  const run = await runTarget(ctx, a, 'select');
  const aim = run.open['aim'];
  if (!run.clicked) {
    return {
      delivered: false,
      via: 'target',
      details: { resource: run.ui.resource, reason: run.whyEmpty ?? 'no option was clicked' },
      playerData: { offered: run.offered, success: run.open['success'], aim },
      notes: run.notes,
    };
  }
  // The label comes from a page any script controls: it goes into playerData (untrusted block), never into details.
  return {
    ...run.clicked.report,
    via: 'target',
    details: {
      ...run.clicked.report.details,
      resource: run.ui.resource,
      index: run.clicked.index,
      focused: run.open['focused'] === true,
      holdMs: a.holdMs ?? 8000,
    },
    playerData: { option: run.clicked.label, offered: run.offered, aim, success: run.open['success'] },
    notes: [...run.notes, ...(run.clicked.report.notes ?? [])],
  };
}

// ---------------------------------------------------------------------------
// Shared by the tools and run_scenario: x,y,z or coords, look_at, waypoint, world list
// ---------------------------------------------------------------------------

type PosArgs = { x?: number | undefined; y?: number | undefined; z?: number | undefined; coords?: string | undefined };

/** x,y,z or a coords string. Returns what is given, never throws for a missing point. */
export function readPoint(a: PosArgs): { x?: number; y?: number; z?: number; heading?: number } | undefined {
  if (a.coords !== undefined) {
    if (a.x !== undefined || a.y !== undefined || a.z !== undefined) throw new FivemMcpError('BAD_ARGS', 'give x,y,z or coords, not both');
    return parseCoords(a.coords);
  }
  if (a.x === undefined && a.y === undefined && a.z === undefined) return undefined;
  if (a.x === undefined || a.y === undefined || a.z === undefined) throw new FivemMcpError('BAD_ARGS', 'x, y and z go together');
  return { x: a.x, y: a.y, z: a.z };
}

export interface LookAtArgs extends AimArgs {
  offsetZ?: number | undefined;
  turnPed?: boolean | undefined;
  player?: number | undefined;
}

export interface LookAtResult {
  aimed: boolean;
  hit: boolean;
  hitIsTarget: boolean;
  /** What the client reported: untrusted. */
  data: Record<string, unknown>;
  /** Set when the direction is right but the camera stops at its pitch limit. */
  pitchNote?: string;
}

/** The look_at tool without its formatting: aims the camera and reads back whether the ray hits. */
export async function lookAtAction(ctx: AppContext, a: LookAtArgs): Promise<LookAtResult> {
  const aim = buildAim(a, true)!;
  const ping = await requireDevStrict(ctx);
  requireWorldFeature(ping);
  const r = await ctx.bridge.world({
    action: 'look',
    aim,
    ...(a.offsetZ !== undefined ? { offsetZ: a.offsetZ } : {}),
    ...(a.turnPed !== undefined ? { turnPed: a.turnPed } : {}),
    ...(a.player !== undefined ? { player: a.player } : {}),
  });
  const data = asRecord(r.data['aim']);
  const out: LookAtResult = { aimed: data['aimed'] === true, hit: data['hit'] === true, hitIsTarget: data['hitIsTarget'] === true, data };
  const ye = typeof data['yawError'] === 'number' ? Math.abs(data['yawError']) : undefined;
  const pe = typeof data['pitchError'] === 'number' ? Math.abs(data['pitchError']) : undefined;
  if (!out.aimed && ye !== undefined && pe !== undefined && ye < 1.5 && pe >= 1.5) {
    out.pitchNote =
      'the direction is right but the gameplay camera stops at its pitch limit, so it cannot tilt far enough to that point. Stand farther away (teleport) or aim at an entity';
  }
  return out;
}

export interface WaypointArgs {
  x?: number | undefined;
  y?: number | undefined;
  clear?: boolean | undefined;
  player?: number | undefined;
}

/** The set_waypoint tool without its formatting. */
export async function waypointAction(ctx: AppContext, a: WaypointArgs): Promise<{ op: 'set' | 'clear' | 'get'; waypoint: Record<string, unknown> }> {
  if ((a.x === undefined) !== (a.y === undefined)) throw new FivemMcpError('BAD_ARGS', 'x and y go together');
  if (a.clear === true && a.x !== undefined) throw new FivemMcpError('BAD_ARGS', 'give x,y or clear, not both');
  const op = a.clear === true ? 'clear' : a.x !== undefined ? 'set' : 'get';
  const r = await callWorld(ctx, {
    action: 'waypoint',
    op,
    ...(a.x !== undefined && a.y !== undefined ? { x: a.x, y: a.y } : {}),
    ...(a.player !== undefined ? { player: a.player } : {}),
  });
  return { op, waypoint: asRecord(r.data['waypoint']) };
}

export interface WorldListArgs extends PosArgs {
  radius?: number | undefined;
  types?: ('object' | 'ped' | 'vehicle')[] | undefined;
  models?: (string | number)[] | undefined;
  limit?: number | undefined;
  includePlayers?: boolean | undefined;
  player?: number | undefined;
}

/** The world list action without its formatting. Rows come from the game: untrusted. */
export async function worldListAction(ctx: AppContext, a: WorldListArgs): Promise<{ rows: unknown[]; total: number; radius: number }> {
  const pt = readPoint(a);
  if (pt && pt.z === undefined) throw new FivemMcpError('BAD_ARGS', 'a list centre needs x, y and z');
  const req: BridgeWorldRequest = {
    action: 'list',
    ...(pt ? { x: pt.x!, y: pt.y!, z: pt.z! } : {}),
    ...(a.radius !== undefined ? { radius: a.radius } : {}),
    ...(a.types !== undefined ? { types: a.types } : {}),
    ...(a.models !== undefined ? { models: a.models } : {}),
    ...(a.limit !== undefined ? { limit: a.limit } : {}),
    ...(a.includePlayers !== undefined ? { includePlayers: a.includePlayers } : {}),
    ...(a.player !== undefined ? { player: a.player } : {}),
  };
  const r = await callWorld(ctx, req);
  const rows = Array.isArray(r.data['entities']) ? (r.data['entities'] as unknown[]) : [];
  const total = typeof r.data['total'] === 'number' ? r.data['total'] : rows.length;
  return { rows, total, radius: a.radius ?? 20 };
}
