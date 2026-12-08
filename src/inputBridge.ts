// Small helpers around the bridge's /input route that the input tools share.
import type { AppContext } from './context.js';
import { FivemMcpError } from './errors.js';
import { stashProbe, takeProbe } from './nuiSession.js';
import type { BridgeInputResponse, BridgePingResponse } from './types.js';

/** True when the installed bridge says it can do POST /input. A missing entry means "too old". */
export function bridgeHasInput(ping: Pick<BridgePingResponse, 'features'>): boolean {
  return Array.isArray(ping.features) && ping.features.includes('input');
}

export const OUTDATED_TEXT =
  'the installed mcp_bridge is older than this MCP server and has no input feature: copy resource/mcp_bridge to the server resources folder and restart the server by hand';

export type Probe = { ok: true; probe: BridgeInputResponse } | { ok: false; error: string };

/** Asks the player's game for its NUI focus flag, pause menu flag and screen size. Never throws. */
export async function probeBridge(ctx: AppContext, player?: number): Promise<Probe> {
  try {
    const probe = await ctx.bridge.input({ kind: 'probe', ...(player !== undefined ? { player } : {}) });
    return { ok: true, probe };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message.slice(0, 200) : 'probe failed' };
  }
}

/**
 * The probe runVerified took just before the action, when this call has one (once, at most PROBE_REUSE_MS old), else a new one.
 * Only the path choice of press_key uses it: nothing happens between the two moments.
 */
export async function probeBeforeAction(ctx: AppContext, player?: number): Promise<Probe> {
  return takeProbe<Probe>(player) ?? probeBridge(ctx, player);
}

/** probeBridge, and keeps the answer for the action that follows in the same tool call. */
export async function probeAndStash(ctx: AppContext, player?: number): Promise<Probe> {
  const p = await probeBridge(ctx, player);
  stashProbe(player, p);
  return p;
}

/** How to turn OS input on, for error texts. */
export const OS_INPUT_HOWTO =
  'OS input (real key presses and clicks through Windows, which can bring the game window to the front) is off by default so the tools never take over your screen. ' +
  'To allow it, set "allowOsInput": true in fivem-dev-mcp.config.json (or FIVEM_ALLOW_OS_INPUT=1), restart the MCP server, and pass via "os" in the call';

/**
 * Throws OS_INPUT_OFF unless the config flag allowOsInput is on. Callers only reach this for an explicit via "os":
 * the background paths never fall back to OS input.
 */
export function requireOs(ctx: AppContext): void {
  if (ctx.config.allowOsInput !== true) {
    throw new FivemMcpError('OS_INPUT_OFF', OS_INPUT_HOWTO);
  }
}
