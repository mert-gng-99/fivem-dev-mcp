// A fake game for the run_scenario tests: a log hub with events the test pushes, a bridge that answers ping, player, input,
// world and test, and a config that points the scenarios folder into a temp dir. Nothing here opens a socket.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import type { AppContext } from '../src/context.js';
import type { EngineDeps } from '../src/scenario/engine.js';
import type { HubEvent } from '../src/events.js';
import type { UiFrame } from '../src/verify.js';
import type { BridgeInputRequest, Cursor } from '../src/types.js';

let seq = 0;

export function ev(text: string, o: Partial<HubEvent> = {}): HubEvent {
  seq++;
  return { source: 'server', via: 'fxserver.log', seq, ts: Date.now(), level: 'info', text, ...o };
}

export const PING = {
  ok: true,
  bridge: 'mcp_bridge',
  version: 2,
  serverTime: 1,
  players: [{ id: 1, name: 'dev', trusted: true }],
  security: { devMode: true, devLock: false, allowRemotePlayers: false, untrustedPlayers: 0, players: 1 },
  features: ['input', 'player', 'world'],
};

export interface Kit {
  ctx: AppContext;
  dir: string;
  events: HubEvent[];
  /** Bridge calls in order, like "ping", "player get", "input control". */
  calls: string[];
  /** What the next player get returns. Change it to simulate the script's effect. */
  player: Record<string, unknown>;
  ping: typeof PING;
  frames: UiFrame[];
  worldRows: unknown[];
  /** What a teleport reports back from the game. */
  teleport: Record<string, unknown>;
  testResult: { status: 'PASS' | 'FAIL' | 'NO_TESTS'; passed: number; failed: number; results: unknown[]; clientReported?: boolean };
  /** Server scripts of every resource in the fake index. */
  serverScripts: string[];
  /** Runs when an input reaches the bridge: push log lines or change the player here. */
  onInput: (r: BridgeInputRequest) => void;
  deps: EngineDeps;
}

export function makeKit(over: { config?: Record<string, unknown> } = {}): Kit {
  const dir = mkdtempSync(join(tmpdir(), 'fdm-scn-'));
  const events: HubEvent[] = [];
  const calls: string[] = [];
  const kit = {
    dir,
    events,
    calls,
    player: {
      source: 1,
      framework: 'qb-core',
      inventory: 'qb-inventory',
      loaded: true,
      accounts: { cash: 100, bank: 500 },
      job: { name: 'unemployed', grade: 0, onDuty: false },
      items: [{ name: 'water', count: 1, slot: 1 }],
      ids: { charId: 'ABC123' },
      coords: { x: 100, y: 200, z: 30 },
    } as Record<string, unknown>,
    ping: structuredClone(PING),
    frames: [] as UiFrame[],
    worldRows: [] as unknown[],
    teleport: { method: 'native', arrived: true, distance: 0.5, drift: 0 } as Record<string, unknown>,
    testResult: { status: 'PASS' as const, passed: 1, failed: 0, results: [] as unknown[] },
    onInput: (_r: BridgeInputRequest) => undefined,
    serverScripts: ['server.lua'],
  } as unknown as Kit;

  const hub = {
    mark: async () => ({ v: 1, i: events.length }) as unknown as Cursor,
    read: async (cursor: Cursor) => {
      const i = (cursor as unknown as { i?: number }).i ?? 0;
      return {
        events: events.slice(i),
        next: 'tok',
        cursor: { v: 1, i: events.length } as unknown as Cursor,
        hasMore: false,
        skipped: 0,
        notes: [],
        channels: { server: true, client: 'none', bridge: true },
      };
    },
    devconConnected: () => false,
  };
  const bridge = {
    ping: async () => {
      calls.push('ping');
      return kit.ping;
    },
    player: async (r: { action: string }) => {
      calls.push(`player ${r.action}`);
      return { ok: true, data: kit.player };
    },
    input: async (r: BridgeInputRequest) => {
      calls.push(`input ${r.kind}`);
      if (r.kind === 'probe') return { ok: true, kind: 'probe', nuiFocused: false, pauseMenu: false };
      kit.onInput(r);
      return {
        ok: true,
        kind: r.kind,
        frames: 5,
        seen: (r.controls ?? []).map((c) => ({ control: c, pressed: true, justPressed: true, disabledJustPressed: false, justReleased: true })),
        nuiFocused: false,
        pauseMenu: false,
      };
    },
    world: async (r: { action: string }) => {
      calls.push(`world ${r.action}`);
      const teleport = r.action === 'teleport' ? { teleport: kit.teleport } : {};
      return { ok: true, player: 1, untrusted: true, action: r.action, data: { entities: kit.worldRows, total: kit.worldRows.length, ...teleport } };
    },
    test: async () => {
      calls.push('test');
      return { ok: true, resource: 'myres', ...kit.testResult };
    },
  };
  kit.ctx = {
    config: loadConfig({ env: { FIVEM_OS_INPUT: '0' }, projectRoot: dir, configPath: join(dir, 'missing.json'), ...(over.config ?? {}) }),
    hub,
    bridge,
    resources: {
      resolveLocation: async () => ({ exists: false }),
      // A Lua-only resource by default. Set kit.serverScripts to give it server JS.
      find: async (name: string) => {
        const info = { name, dir: join(dir, 'res', name), loadable: true, categories: [], manifest: { dependencies: [], clientScripts: ['client.lua'], serverScripts: kit.serverScripts, sharedScripts: [] } };
        return { primary: info, all: [info] };
      },
      list: async () => [],
    },
  } as unknown as AppContext;
  kit.deps = {
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 2))),
    pollMs: 1,
    verify: { frameSummary: async () => kit.frames, nuiFocus: async () => false, pollMs: 1 },
  };
  return kit;
}
