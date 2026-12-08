// press_key: choose the path that carries a key press into the game, deliver it once, and say which path did.
//
// Paths: control (bridge sets GTA controls on the client), command (bridge runs a RegisterKeyMapping command),
// nui (CDP key events into the open page), os (real SendInput to the game window).
//
// Background first: control, command and nui never touch window focus and work while the game is behind other
// windows. The os path is never chosen by "auto" and never used as a fallback. It needs the allowOsInput config flag
// AND via "os" in the call, and it only brings the game forward when the call also passes bringToFront true.
//
// Fallback (auto only) happens only when the chosen path certainly did NOT deliver. A press that was or may have been
// delivered (a timeout, a key event already sent into the page) is never repeated: a second press could buy or pay twice.
import { guardCommand } from './console.js';
import type { AppContext } from './context.js';
import { BridgeError, FivemMcpError } from './errors.js';
import { bridgeHasInput, OS_INPUT_HOWTO, OUTDATED_TEXT, probeBeforeAction, requireOs } from './inputBridge.js';
import type { KeyDef, ModifierName } from './keys.js';
import { keyDef, MODIFIERS, NUI_KEYS, refuseShortcut } from './keys.js';
import type { KeyMapping } from './keyMappings.js';
import { mappingsForKey } from './keyMappings.js';
import { nuiPressKey } from './nuiActions.js';
import { sanitizeUntrusted, sleep } from './util.js';
import type { ActionReport } from './verify.js';
import { guardClientCommand, requireDevStrict } from './tools/gameTools.js';
import type { BridgeInputResponse, BridgePingResponse } from './types.js';

export type PressVia = 'auto' | 'control' | 'command' | 'nui' | 'os';

export interface PressArgs {
  key?: string | undefined;
  control?: number | number[] | undefined;
  command?: string | undefined;
  modifiers?: string[] | undefined;
  holdMs?: number | undefined;
  via?: PressVia | undefined;
  /** Only with via "os": bring the game window to the front first. Default false. */
  bringToFront?: boolean | undefined;
  player?: number | undefined;
  /** The resource under test: its RegisterKeyMapping calls are checked against a key sent as controls. */
  resource?: string | undefined;
}

export const COMMAND_RE = /^\+?[A-Za-z0-9_.:-]{1,64}$/;
const DEFAULT_HOLD_MS = 100;
const MAX_HOLD_MS = 2000;
/** Hold of an OS key press: shorter than a frame and the game may not see it. */
const MIN_OS_HOLD_MS = 50;

// ---------------------------------------------------------------------------
// One input at a time, at most 5 per second
// ---------------------------------------------------------------------------

let active: Promise<unknown> | undefined;
const stamps: number[] = [];
export const INPUT_PER_SECOND = 5;

/** Waits for a free slot of the 5-per-second limiter and takes it. */
async function takeSlot(): Promise<void> {
  for (;;) {
    const now = Date.now();
    while (stamps.length > 0 && now - stamps[0]! >= 1000) stamps.shift();
    if (stamps.length < INPUT_PER_SECOND) {
      stamps.push(now);
      return;
    }
    await sleep(Math.max(10, 1000 - (now - stamps[0]!) + 5));
  }
}

/** Runs `fn` while no other input tool runs (INPUT_BUSY otherwise) and waits for a free slot of the 5-per-second limiter. */
export async function withInputLock<T>(fn: () => Promise<T>): Promise<T> {
  if (active) throw new FivemMcpError('INPUT_BUSY', 'another input action is still running: wait for it to finish, then retry');
  const run = (async (): Promise<T> => {
    await takeSlot();
    return fn();
  })();
  active = run;
  try {
    return await run;
  } finally {
    active = undefined;
  }
}

/**
 * Like withInputLock, but for a run of several input steps (run_scenario): the lock is taken once and held until `fn`
 * ends, and `fn` calls the `slot` function it gets before every input step, so the 5-per-second limit still applies to
 * each step. Another input tool during the run is INPUT_BUSY.
 */
export async function withInputSession<T>(fn: (slot: () => Promise<void>) => Promise<T>): Promise<T> {
  if (active) throw new FivemMcpError('INPUT_BUSY', 'another input action is still running: wait for it to finish, then retry');
  let release: () => void = () => undefined;
  active = new Promise<void>((r) => {
    release = r;
  });
  try {
    return await fn(takeSlot);
  } finally {
    active = undefined;
    release();
  }
}

/** Test hook. */
export function resetInputState(): void {
  active = undefined;
  stamps.length = 0;
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

interface Plan {
  keyName?: string;
  def?: KeyDef;
  controls: number[];
  command?: string;
  modifiers: ModifierName[];
  holdMs: number;
}

function checkControls(list: number[]): void {
  if (list.length < 1 || list.length > 4) throw new FivemMcpError('BAD_ARGS', 'control takes 1 to 4 control ids');
  if (new Set(list).size !== list.length) throw new FivemMcpError('BAD_ARGS', 'control ids must be distinct');
  for (const c of list) if (!Number.isInteger(c) || c < 0 || c > 360) throw new FivemMcpError('BAD_ARGS', 'a control id is an integer from 0 to 360');
}

/** Command names that the bridge and this server refuse to press: same rules as the bridge (guardClientCommand, mcp prefix). */
export function checkCommand(ctx: AppContext, command: string): void {
  if (!COMMAND_RE.test(command) || command.startsWith('-') || command.startsWith('~')) {
    throw new FivemMcpError('BAD_ARGS', 'command must be letters, digits, _ . : - (1 to 64 characters), optionally with a leading +');
  }
  const name = command.replace(/^\+/, '');
  if (/^mcp/i.test(name)) throw new FivemMcpError('PROTECTED', `Refusing command "${name}": names starting with mcp belong to the bridge`);
  guardClientCommand({}, name);
  guardCommand(ctx.config, name);
}

function plan(ctx: AppContext, a: PressArgs): Plan {
  const given = [a.key !== undefined, a.control !== undefined, a.command !== undefined].filter(Boolean).length;
  if (given !== 1) throw new FivemMcpError('BAD_ARGS', 'give exactly one of key, control, command');
  const holdMs = a.holdMs === undefined ? DEFAULT_HOLD_MS : a.holdMs;
  if (!Number.isFinite(holdMs) || holdMs < 0 || holdMs > MAX_HOLD_MS) throw new FivemMcpError('BAD_ARGS', `holdMs is 0 to ${MAX_HOLD_MS}`);
  const mods = (a.modifiers ?? []).map((m) => m.toUpperCase());
  if (mods.length > 2 || new Set(mods).size !== mods.length) throw new FivemMcpError('BAD_ARGS', 'modifiers: at most SHIFT and CTRL once each');
  refuseShortcut(a.key !== undefined ? [a.key] : [], mods);
  const modifiers = mods as ModifierName[];
  const base = { modifiers, holdMs: Math.floor(holdMs) };
  const via = a.via ?? 'auto';
  if (a.bringToFront === true && via !== 'os') throw new FivemMcpError('BAD_ARGS', 'bringToFront only works with via "os" (the other paths run in the background)');
  if (a.command !== undefined) {
    if (modifiers.length > 0) throw new FivemMcpError('BAD_ARGS', 'modifiers work with key and control only');
    if (via !== 'auto' && via !== 'command') throw new FivemMcpError('BAD_ARGS', `a command can only go through via "command" (got "${via}")`);
    checkCommand(ctx, a.command);
    return { ...base, controls: [], command: a.command };
  }
  if (via === 'command') throw new FivemMcpError('BAD_ARGS', 'via "command" needs the command parameter');
  const modControls = modifiers.map((m) => MODIFIERS[m].control);
  if (a.key !== undefined) {
    const def = keyDef(a.key);
    const controls = [...def.controls, ...modControls.filter((c) => !def.controls.includes(c))];
    if (controls.length > 4) throw new FivemMcpError('BAD_ARGS', 'the key and its modifiers need more than 4 controls');
    return { ...base, keyName: a.key.toUpperCase(), def, controls };
  }
  const raw = Array.isArray(a.control) ? a.control : [a.control as number];
  checkControls(raw);
  if (via === 'nui' || via === 'os') throw new FivemMcpError('BAD_ARGS', `raw control ids only work with via "control" (got "${via}"): name a key instead`);
  const controls = [...raw, ...modControls.filter((c) => !raw.includes(c))];
  if (controls.length > 4) throw new FivemMcpError('BAD_ARGS', 'the controls and modifiers add up to more than 4');
  return { ...base, controls };
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

type PathName = 'control' | 'command' | 'nui' | 'os';

interface PathResult {
  delivered: boolean;
  /** Only meaningful when not delivered: a different path may try. */
  canFallback: boolean;
  reason?: string;
  details: Record<string, unknown>;
  playerData?: unknown;
  notes?: string[];
  hintIfQuiet?: string;
}

const notDelivered = (reason: string, canFallback: boolean): PathResult => ({ delivered: false, canFallback, reason, details: {} });

function bridgeFailure(e: unknown): PathResult {
  if (e instanceof BridgeError) {
    if (e.code === 'UNREACHABLE' || e.code === 'NOT_STARTED') return notDelivered(`bridge: ${e.code.toLowerCase()}`, true);
    if (e.code === 'REMOTE') {
      switch (e.remoteCode) {
        case 'timeout':
          // The game may have run the press and only answered late: unknown, so never repeated on another path.
          return notDelivered('the player\'s game did not answer the bridge in time: the press may or may not have happened, so it was not repeated', false);
        case 'not_found':
        case 'unknown_action':
          return notDelivered('the bridge has no /input route (old bridge)', true);
        case 'input_busy':
          throw new FivemMcpError('INPUT_BUSY', 'the game is still running another input: wait, then retry');
        case 'command_unknown':
          return notDelivered('the command is not registered in the game (RegisterKeyMapping or RegisterCommand missing)', false);
        case 'lua_error':
          return notDelivered(`the game reported an error: ${sanitizeUntrusted(e.message, 200)}`, false);
        default:
          break;
      }
    }
  }
  throw e;
}

async function runControl(ctx: AppContext, p: Plan, ping: BridgePingResponse, a: PressArgs): Promise<PathResult> {
  if (!bridgeHasInput(ping)) throw new FivemMcpError('BRIDGE_OUTDATED', OUTDATED_TEXT);
  if (p.controls.length === 0) return notDelivered(`key ${p.keyName ?? ''} has no game control`, false);
  let r: BridgeInputResponse;
  try {
    r = await ctx.bridge.input({ kind: 'control', controls: p.controls, holdMs: p.holdMs, ...(a.player !== undefined ? { player: a.player } : {}) });
  } catch (e) {
    return bridgeFailure(e);
  }
  const seen = Array.isArray(r.seen) ? r.seen : [];
  const registered = seen.some((s) => s.justPressed || s.disabledJustPressed);
  const notes: string[] = [];
  if (!registered) {
    notes.push(
      `no justPressed frame was seen for controls ${p.controls.join(',')}: the engine did not register the press` +
        (r.pauseMenu
          ? ' (the pause menu is open)'
          : r.nuiFocused
            ? ' (NUI has focus and takes the keys: use via "nui")'
            : ' (a script may disable these controls, or the game ignores injected controls while its window is in the background or minimized)'),
    );
  } else if (!seen.some((s) => s.justPressed)) {
    const onlyDisabled = seen.filter((s) => s.disabledJustPressed).map((s) => s.control);
    notes.push(
      `control ${onlyDisabled.join(',')} is disabled by a script right now: the press only shows in IsDisabledControlJustPressed, so a script that reads IsControlJustPressed does not see it. Read the script to see which check it uses, or press another key it listens to`,
    );
  }
  return {
    delivered: true,
    canFallback: false,
    details: { controls: p.controls, holdMs: p.holdMs },
    playerData: {
      frames: r.frames,
      durationMs: r.durationMs,
      seen,
      nuiFocusedBefore: r.nuiFocused,
      ...(r.nuiFocusedAfter !== undefined ? { nuiFocusedAfter: r.nuiFocusedAfter } : {}),
      pauseMenu: r.pauseMenu,
    },
    notes,
    hintIfQuiet:
      'the press reached the game but nothing showed up. If the script uses RegisterKeyMapping, use via "command" with its command (read the resource for the name); a slow poller may need a longer holdMs. ' +
      'Scripts that read raw keyboard input (NUI keydown listeners, RegisterRawKeymap, IsRawKeyPressed) do not see injected controls',
  };
}

async function runCommand(ctx: AppContext, p: Plan, ping: BridgePingResponse, a: PressArgs): Promise<PathResult> {
  if (!bridgeHasInput(ping)) throw new FivemMcpError('BRIDGE_OUTDATED', OUTDATED_TEXT);
  let r: BridgeInputResponse;
  try {
    r = await ctx.bridge.input({
      kind: 'command',
      command: p.command!,
      holdMs: p.command!.startsWith('+') ? p.holdMs : 0,
      ...(a.player !== undefined ? { player: a.player } : {}),
    });
  } catch (e) {
    return bridgeFailure(e);
  }
  const notes: string[] = [];
  if (r.registered === undefined) notes.push('the game cannot list its commands, so it was not checked that the command exists');
  if (r.releaseRegistered === false) notes.push(`"-${p.command!.replace(/^\+/, '')}" is not registered: the release part was sent but nothing listens for it`);
  return {
    delivered: true,
    canFallback: false,
    details: { command: p.command, holdMs: p.command!.startsWith('+') ? p.holdMs : 0 },
    playerData: {
      registered: r.registered,
      ...(r.releaseRegistered !== undefined ? { releaseRegistered: r.releaseRegistered } : {}),
      durationMs: r.durationMs,
      nuiFocusedBefore: r.nuiFocused,
      ...(r.nuiFocusedAfter !== undefined ? { nuiFocusedAfter: r.nuiFocusedAfter } : {}),
      pauseMenu: r.pauseMenu,
    },
    notes,
    hintIfQuiet: 'the command ran but nothing showed up; check that the script handles it on this side (client or server) and look at its arguments',
  };
}

async function runNui(ctx: AppContext, p: Plan): Promise<PathResult> {
  const def = p.def;
  if (!def?.cdp) return notDelivered('this key cannot be pressed inside a page', true);
  const progress = { sent: false };
  try {
    const r = await nuiPressKey(ctx, def, p.modifiers.map((m) => ({ cdp: MODIFIERS[m].cdp })), p.holdMs, progress);
    return { delivered: true, canFallback: false, details: { frame: r.frame, key: p.keyName, holdMs: p.holdMs }, hintIfQuiet: 'the key went into the page but nothing changed; check the page with nui_state' };
  } catch (e) {
    if (e instanceof FivemMcpError && e.code.startsWith('NUI_')) {
      // Once a key event went into the page the press may have happened: report it, never repeat it.
      if (progress.sent) return notDelivered(`${e.code} after the key went into the page (it may have been pressed, so it was not repeated): ${e.message}`, false);
      return notDelivered(`${e.code}: ${e.message}`, true);
    }
    throw e;
  }
}

async function runOs(ctx: AppContext, p: Plan, a: PressArgs): Promise<PathResult> {
  requireOs(ctx);
  const def = p.def;
  if (def?.scan === undefined) throw new FivemMcpError('KEY_REFUSED', `key ${p.keyName ?? ''} has no keyboard scancode: the OS path cannot press it`);
  const w = await ctx.osInput.prepare(a.bringToFront === true);
  const keys = [...p.modifiers.map((m) => ({ scan: MODIFIERS[m].scan })), { scan: def.scan, ...(def.extended ? { extended: true } : {}) }];
  const hold = Math.max(p.holdMs, MIN_OS_HOLD_MS);
  const r = await ctx.osInput.key(keys, hold);
  return {
    delivered: true,
    canFallback: false,
    details: { key: p.keyName, scans: keys.map((k) => k.scan), holdMs: hold, heldMs: r.heldMs, broughtGameForward: w.broughtForward },
    notes: r.stoppedEarly ? ['the game lost focus during the hold: the key was released early'] : [],
    hintIfQuiet: 'the real key press was sent but nothing showed up; the game may ignore the key in this state. Take a screenshot',
  };
}

async function nuiReachable(ctx: AppContext): Promise<boolean> {
  try {
    await ctx.nuiFactory().probeVersion();
    return true;
  } catch {
    return false;
  }
}

/** The background path tried after a path that certainly did not deliver. OS input is never a fallback. */
function nextPath(from: PathName): PathName | undefined {
  return from === 'nui' ? 'control' : undefined;
}

/**
 * Key mappings of `resource` for `key`. Only names that pass the press_key command rule are kept, so text from the
 * resource's files never reaches the result unchecked. Empty when the resource or its files cannot be read.
 */
async function keyMappingsOf(ctx: AppContext, resource: string, key: string): Promise<KeyMapping[]> {
  try {
    const f = await ctx.resources.find(resource);
    const info = f.primary ?? f.all[0];
    if (!info) return [];
    return (await mappingsForKey(info.dir, key)).filter((m) => COMMAND_RE.test(m.command.replace(/^-/, '+')) && /^[\w./ -]{1,200}$/.test(m.file));
  } catch {
    return [];
  }
}

export async function pressKey(ctx: AppContext, a: PressArgs): Promise<ActionReport> {
  const p = plan(ctx, a);
  const ping = await requireDevStrict(ctx);
  const via = a.via ?? 'auto';
  const notes: string[] = [];

  let first: PathName;
  if (p.command !== undefined) first = 'command';
  else if (via !== 'auto') first = via as PathName;
  else {
    first = 'control';
    if (bridgeHasInput(ping)) {
      const probe = await probeBeforeAction(ctx, a.player);
      if (!probe.ok) notes.push(`the bridge probe failed (${probe.error}): assuming the game has no NUI focus`);
      else if (probe.probe.nuiFocused && p.keyName !== undefined && NUI_KEYS.has(p.keyName)) {
        if (await nuiReachable(ctx)) {
          first = 'nui';
          notes.push(
            `a NUI page has focus, so ${p.keyName} went into the page, not to the game controls (a script that waits for the key with IsControlJustPressed does not see it). Pass via "control" to press it in the game instead`,
          );
        } else {
          notes.push(
            'NUI has focus but the NUI debugger is closed (type nui_devtools in the F8 console once), so the key goes to the game controls and the page may not see it. ' +
              `OS input is not used automatically. ${OS_INPUT_HOWTO}`,
          );
        }
      }
    }
  }

  const run = (path: PathName): Promise<PathResult> => {
    switch (path) {
      case 'control':
        return runControl(ctx, p, ping, a);
      case 'command':
        return runCommand(ctx, p, ping, a);
      case 'nui':
        return runNui(ctx, p);
      case 'os':
        return runOs(ctx, p, a);
    }
  };

  let used: PathName = first;
  let res = await run(first);
  let fallbackFrom: PathName | undefined;
  let fallbackReason: string | undefined;
  if (!res.delivered && res.canFallback && via === 'auto') {
    const next = nextPath(first);
    if (next === 'control' && bridgeHasInput(ping) && p.controls.length > 0) {
      fallbackFrom = first;
      fallbackReason = res.reason;
      used = next;
      res = await run(next);
    } else {
      notes.push('there is no other background path for this key. OS input is never used as a fallback');
    }
  }

  const target = p.command !== undefined ? { command: p.command } : p.keyName !== undefined ? { key: p.keyName, ...(p.modifiers.length ? { modifiers: p.modifiers } : {}) } : { controls: p.controls };
  const report: ActionReport = {
    delivered: res.delivered,
    via: used,
    details: { ...target, ...res.details, ...(res.delivered ? {} : { reason: res.reason }) },
    notes: [...notes, ...(res.notes ?? [])],
  };
  if (fallbackFrom) report.fallbackFrom = fallbackFrom;
  if (fallbackReason) report.fallbackReason = fallbackReason;
  if (res.playerData !== undefined) report.playerData = res.playerData;
  if (res.hintIfQuiet) report.hintIfQuiet = res.hintIfQuiet;
  // The bridge writes an input line into its ring for these two paths: seeing it proves the ring is read.
  if (res.delivered && (used === 'control' || used === 'command')) report.auditExpected = true;
  // A key the resource binds with RegisterKeyMapping never reaches its command through injected controls.
  if (res.delivered && used === 'control' && p.keyName !== undefined && a.resource !== undefined) {
    const maps = await keyMappingsOf(ctx, a.resource, p.keyName);
    if (maps.length > 0) {
      const list = maps.slice(0, 3).map((m) => `"${m.command}" (${m.file})`).join(', ');
      const cmd = maps[0]!.command;
      report.unverified =
        `${a.resource} binds ${p.keyName} with RegisterKeyMapping (${list}). Injected controls do not reach a key mapping, so its handler most likely did not run. ` +
        `Press it with command "${cmd.startsWith('+') || cmd.startsWith('-') ? cmd.replace(/^-/, '+') : cmd}" instead`;
    }
  }
  return report;
}
