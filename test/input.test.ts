import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BridgeClient } from '../src/bridge.js';
import { loadConfig } from '../src/config.js';
import type { AppContext } from '../src/context.js';
import { BridgeError, FivemMcpError } from '../src/errors.js';
import { checkCommand, pressKey, resetInputState, withInputLock } from '../src/input.js';
import { NuiDevtools } from '../src/nui.js';
import { requireDevStrict } from '../src/tools/gameTools.js';
import type { BridgeInputRequest } from '../src/types.js';
import { fakeFetch, fakeWebSocket, makeWorld, newLog } from './fakeNui.js';
import type { World } from './fakeNui.js';

const PING = {
  ok: true,
  bridge: 'mcp_bridge',
  version: 2,
  serverTime: 1,
  players: [{ id: 1, name: 'dev', trusted: true }],
  security: { devMode: true, devLock: false, allowRemotePlayers: false, untrustedPlayers: 0, players: 1 },
  features: ['input', 'player'],
};

const seenOk = (control: number, justPressed = true) => ({ control, pressed: true, justPressed, disabledJustPressed: false, justReleased: true });

interface Rig {
  ctx: AppContext;
  inputs: BridgeInputRequest[];
  osKeys: { keys: unknown; hold: number }[];
  osPrepared: number;
  /** Every method called on ctx.osInput, with its arguments. */
  osCalls: { name: string; args: unknown[] }[];
  log: ReturnType<typeof newLog>;
}

function rig(
  opts: {
    ping?: unknown;
    probe?: { nuiFocused: boolean; pauseMenu?: boolean } | Error;
    onInput?: (r: BridgeInputRequest) => unknown;
    os?: boolean;
    world?: World;
    nuiFactory?: () => NuiDevtools;
  } = {},
): Rig {
  const inputs: BridgeInputRequest[] = [];
  const osKeys: Rig['osKeys'] = [];
  const osCalls: Rig['osCalls'] = [];
  const log = newLog();
  const world = opts.world ?? makeWorld({ open: false });
  const state = { osPrepared: 0 };
  const ctx = {
    config: { ...loadConfig({ env: opts.os === true ? { FIVEM_ALLOW_OS_INPUT: '1' } : {}, projectRoot: 'C:/p', configPath: 'C:/nope/missing.json' }) },
    bridge: {
      ping: async () => {
        if (opts.ping instanceof Error) throw opts.ping;
        return opts.ping ?? PING;
      },
      input: async (r: BridgeInputRequest) => {
        inputs.push(r);
        if (r.kind === 'probe') {
          const p = opts.probe ?? { nuiFocused: false };
          if (p instanceof Error) throw p;
          return { ok: true, kind: 'probe', pauseMenu: false, ...p };
        }
        if (opts.onInput) return opts.onInput(r);
        if (r.kind === 'control') return { ok: true, kind: 'control', frames: 7, durationMs: 120, seen: (r.controls ?? []).map((c) => seenOk(c)), nuiFocused: false, pauseMenu: false };
        return { ok: true, kind: 'command', registered: true, durationMs: 120, nuiFocused: false, pauseMenu: false };
      },
    },
    // Records every call, whatever the method, so a test can prove that nothing touched OS input.
    osInput: new Proxy(
      {
        prepare: async () => {
          state.osPrepared++;
          return { hwnd: '1', pid: 1, client: { x: 0, y: 0, w: 1920, h: 1080 }, foreground: true, minimized: false, dpi: 96, virtual: { x: 0, y: 0, w: 1920, h: 1080 } };
        },
        key: async (keys: unknown, hold: number) => {
          osKeys.push({ keys, hold });
          return { heldMs: hold, stoppedEarly: false };
        },
      } as Record<string, (...a: unknown[]) => unknown>,
      {
        get: (target, name: string) => (...args: unknown[]) => {
          osCalls.push({ name, args });
          const f = target[name];
          if (!f) throw new Error(`osInput.${name} is not faked`);
          return f(...args);
        },
      },
    ),
    nuiFactory: opts.nuiFactory ?? (() => new NuiDevtools({ port: world.port, fetchImpl: fakeFetch(world, log), WebSocketImpl: fakeWebSocket(world, log) })),
  } as unknown as AppContext;
  return {
    ctx,
    inputs,
    osKeys,
    osCalls,
    log,
    get osPrepared() {
      return state.osPrepared;
    },
  };
}

const remote = (code: string, message = code) => new BridgeError('REMOTE', message, { remoteCode: code, httpStatus: 400 });

beforeEach(() => resetInputState());

describe('auto choice', () => {
  it('a command goes through the bridge command path, with no probe', async () => {
    const r = rig();
    const rep = await pressKey(r.ctx, { command: '+playerTarget', holdMs: 300 });
    expect(rep).toMatchObject({ delivered: true, via: 'command', details: { command: '+playerTarget', holdMs: 300 } });
    expect(r.inputs).toEqual([{ kind: 'command', command: '+playerTarget', holdMs: 300 }]);
  });

  it('a plain command name is run once with no hold', async () => {
    const r = rig();
    await pressKey(r.ctx, { command: 'openMenu', holdMs: 900 });
    expect(r.inputs).toEqual([{ kind: 'command', command: 'openMenu', holdMs: 0 }]);
  });

  it('no NUI focus: the control path sends every control of the key (E is 38, 46 and 51)', async () => {
    const r = rig({ probe: { nuiFocused: false } });
    const rep = await pressKey(r.ctx, { key: 'e' });
    expect(r.inputs.map((i) => i.kind)).toEqual(['probe', 'control']);
    expect(r.inputs[1]).toEqual({ kind: 'control', controls: [38, 46, 51], holdMs: 100 });
    expect(rep).toMatchObject({ delivered: true, via: 'control' });
    expect(rep.fallbackFrom).toBeUndefined();
    expect(JSON.stringify(rep.playerData)).toContain('"justPressed":true');
    expect(r.osKeys).toEqual([]);
  });

  it('modifiers add their controls and a player id is passed on', async () => {
    const r = rig();
    await pressKey(r.ctx, { key: 'E', modifiers: ['SHIFT'], player: 3 });
    expect(r.inputs.at(-1)).toEqual({ kind: 'control', controls: [38, 46, 51, 21], holdMs: 100, player: 3 });
    await expect(pressKey(r.ctx, { control: [1, 2, 3, 4], modifiers: ['SHIFT'] })).rejects.toMatchObject({ code: 'BAD_ARGS' });
  });

  it('NUI focus with the debugger reachable: the key goes into the page', async () => {
    const world = makeWorld({ script: () => ({ ok: true }) });
    const r = rig({ probe: { nuiFocused: true }, world });
    const rep = await pressKey(r.ctx, { key: 'ESC' });
    expect(rep).toMatchObject({ delivered: true, via: 'nui', details: { frame: 'menu', key: 'ESC' } });
    expect(r.inputs.map((i) => i.kind)).toEqual(['probe']);
    expect(r.log.sent.filter((s) => s.method === 'Input.dispatchKeyEvent').map((s) => s.params['type'])).toEqual(['rawKeyDown', 'keyUp']);
    expect(r.osKeys).toEqual([]);
    // live test: an E press while a panel had focus came back NO_MATCH via nui with no word on why
    expect(rep.notes?.join(' ')).toMatch(/went into the page, not to the game controls.*via "control"/);
  });

  it('a command reports NUI focus before and after, and a missing "-" part (live test: nuiFocused read too early)', async () => {
    const r = rig({ onInput: () => ({ ok: true, kind: 'command', registered: true, releaseRegistered: false, durationMs: 40, nuiFocused: false, nuiFocusedAfter: true, pauseMenu: false }) });
    const rep = await pressKey(r.ctx, { command: '+selftest_key' });
    expect(rep.playerData).toMatchObject({ registered: true, releaseRegistered: false, nuiFocusedBefore: false, nuiFocusedAfter: true });
    expect(rep.notes?.join(' ')).toMatch(/"-selftest_key" is not registered/);
    const plain = rig();
    const rep2 = await pressKey(plain.ctx, { command: 'selftest_ui' });
    expect(rep2.playerData).toMatchObject({ nuiFocusedBefore: false });
    expect(rep2.notes).toEqual([]);
  });

  it('NUI focus without the debugger: stays in the background on the control path and says how to get the page path', async () => {
    for (const os of [false, true]) {
      const r = rig({ os, probe: { nuiFocused: true }, world: makeWorld({ open: false }) });
      const rep = await pressKey(r.ctx, { key: 'ENTER', holdMs: 20 });
      expect(rep).toMatchObject({ delivered: true, via: 'control' });
      expect(rep.notes?.join(' ')).toMatch(/nui_devtools/);
      expect(rep.notes?.join(' ')).toMatch(/allowOsInput/);
      expect(r.osCalls).toEqual([]); // even with allowOsInput on, auto never uses OS input
    }
  });

  it('NUI focus on a key that is not a page key (F5) stays on the control path', async () => {
    const r = rig({ probe: { nuiFocused: true } });
    const rep = await pressKey(r.ctx, { key: 'F5' });
    expect(rep.via).toBe('control');
  });

  it('a failed probe is only a note: control path', async () => {
    const r = rig({ probe: new Error('boom') });
    const rep = await pressKey(r.ctx, { key: 'E' });
    expect(rep.via).toBe('control');
    expect(rep.notes?.join(' ')).toMatch(/probe failed/);
  });
});

describe('fallback happens only when the chosen path could not deliver', () => {
  it('unreachable bridge: not delivered, and OS input is never the fallback (even when allowed)', async () => {
    const r = rig({ os: true, onInput: () => { throw new BridgeError('UNREACHABLE', 'down'); } });
    const rep = await pressKey(r.ctx, { key: 'E' });
    expect(rep).toMatchObject({ delivered: false, via: 'control' });
    expect(String(rep.details['reason'])).toMatch(/unreachable/);
    expect(rep.fallbackFrom).toBeUndefined();
    expect(r.osCalls).toEqual([]);
  });

  it('the game did not answer in time (bridge 504): the press may have happened, so it is never repeated', async () => {
    const r = rig({ os: true, onInput: () => { throw remote('timeout'); } });
    const rep = await pressKey(r.ctx, { key: 'E' });
    expect(rep).toMatchObject({ delivered: false, via: 'control' });
    expect(rep.fallbackFrom).toBeUndefined();
    expect(String(rep.details['reason'])).toMatch(/may or may not/);
    expect(r.inputs.filter((i) => i.kind === 'control')).toHaveLength(1);
    expect(r.osCalls).toEqual([]);
  });

  it('a delivered press is never repeated: no justPressed frame still counts as delivered', async () => {
    const r = rig({ onInput: (q) => ({ ok: true, kind: 'control', frames: 8, seen: (q.controls ?? []).map((c) => seenOk(c, false)), nuiFocused: false, pauseMenu: true }) });
    const rep = await pressKey(r.ctx, { key: 'E' });
    expect(rep).toMatchObject({ delivered: true, via: 'control' });
    expect(rep.fallbackFrom).toBeUndefined();
    expect(rep.notes?.join(' ')).toMatch(/did not register/);
    expect(rep.notes?.join(' ')).toMatch(/pause menu/);
    expect(r.inputs.filter((i) => i.kind === 'control')).toHaveLength(1);
    expect(r.osKeys).toEqual([]);
  });

  it('live test: a control a script disables is named, since IsControlJustPressed cannot see it', async () => {
    const r = rig({
      onInput: (q) => ({
        ok: true, kind: 'control', frames: 8, nuiFocused: false, pauseMenu: false,
        seen: (q.controls ?? []).map((c) => ({ control: c, pressed: true, justPressed: false, disabledJustPressed: true, justReleased: true })),
      }),
    });
    const rep = await pressKey(r.ctx, { key: 'RIGHT' });
    expect(rep).toMatchObject({ delivered: true, via: 'control' });
    expect(rep.notes?.join(' ')).toMatch(/control 175,190 is disabled by a script/);
    const ok = rig({ onInput: (q) => ({ ok: true, kind: 'control', frames: 8, seen: (q.controls ?? []).map((c) => seenOk(c, true)), nuiFocused: false, pauseMenu: false }) });
    expect((await pressKey(ok.ctx, { key: 'RIGHT' })).notes?.join(' ') ?? '').not.toMatch(/disabled by a script/);
  });

  it('an HTTP timeout is ambiguous (the press may have happened): rethrown, no second press', async () => {
    const r = rig({ onInput: () => { throw new BridgeError('TIMEOUT', 'timed out'); } });
    await expect(pressKey(r.ctx, { key: 'E' })).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(r.osKeys).toEqual([]);
  });

  it('a Lua error in the game is reported as not delivered, with no second path', async () => {
    const r = rig({ onInput: () => { throw remote('lua_error', 'attempt to index nil'); } });
    const rep = await pressKey(r.ctx, { key: 'E' });
    expect(rep).toMatchObject({ delivered: false, via: 'control' });
    expect(rep.fallbackFrom).toBeUndefined();
    expect(r.osKeys).toEqual([]);
  });

  it('an unregistered command is not delivered and has no fallback', async () => {
    const r = rig({ onInput: () => { throw remote('command_unknown'); } });
    const rep = await pressKey(r.ctx, { command: '+nothing' });
    expect(rep).toMatchObject({ delivered: false, via: 'command' });
    expect(String(rep.details['reason'])).toMatch(/not registered/);
    expect(r.osKeys).toEqual([]);
  });

  it('input_busy from the game is INPUT_BUSY, not a reason to try another path', async () => {
    const r = rig({ onInput: () => { throw remote('input_busy'); } });
    await expect(pressKey(r.ctx, { key: 'E' })).rejects.toMatchObject({ code: 'INPUT_BUSY' });
    expect(r.osKeys).toEqual([]);
  });

  it('when no fallback path exists the result stays not delivered', async () => {
    const r = rig({ onInput: () => { throw new BridgeError('UNREACHABLE', 'down'); } });
    const rep = await pressKey(r.ctx, { key: 'E' });
    expect(rep.delivered).toBe(false);
    expect(rep.fallbackFrom).toBeUndefined();
  });

  it('nui that certainly did not deliver (no frame, nothing sent) falls back to the control path, not to os', async () => {
    const world = makeWorld({ script: () => ({ ok: true }) });
    world.frames = [];
    const r = rig({ os: true, probe: { nuiFocused: true }, world });
    const rep = await pressKey(r.ctx, { key: 'TAB' });
    expect(rep).toMatchObject({ delivered: true, via: 'control', fallbackFrom: 'nui' });
    expect(r.log.sent.filter((s) => s.method === 'Input.dispatchKeyEvent')).toEqual([]);
    expect(r.osCalls).toEqual([]);
  });

  it('nui that failed after a key event went into the page is not repeated on another path', async () => {
    const world = makeWorld({ script: () => ({ ok: true }) });
    const log = newLog();
    const nuiFactory = (): NuiDevtools => {
      const n = new NuiDevtools({ port: world.port, fetchImpl: fakeFetch(world, log), WebSocketImpl: fakeWebSocket(world, log) });
      const send = n.send.bind(n);
      n.send = (async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Input.dispatchKeyEvent' && params?.['type'] === 'keyUp') throw new FivemMcpError('NUI_TIMEOUT', 'the page did not answer');
        return send(method, params);
      }) as typeof n.send;
      return n;
    };
    const r = rig({ os: true, probe: { nuiFocused: true }, world, nuiFactory });
    const rep = await pressKey(r.ctx, { key: 'ENTER' });
    expect(rep).toMatchObject({ delivered: false, via: 'nui' });
    expect(rep.fallbackFrom).toBeUndefined();
    expect(String(rep.details['reason'])).toMatch(/may have been pressed/);
    expect(r.inputs.filter((i) => i.kind === 'control')).toEqual([]);
    expect(r.osCalls).toEqual([]);
  });
});

describe('OS input is opt-in: config flag AND via "os"', () => {
  it('with allowOsInput off, via "os" is OS_INPUT_OFF, names the flag and never touches the OS helper', async () => {
    const r = rig({ probe: { nuiFocused: true } });
    const e = (await pressKey(r.ctx, { key: 'E', via: 'os' }).catch((x: unknown) => x)) as FivemMcpError;
    expect(e.code).toBe('OS_INPUT_OFF');
    expect(e.message).toMatch(/allowOsInput/);
    expect(e.message).toMatch(/FIVEM_ALLOW_OS_INPUT=1/);
    expect(e.message).toMatch(/via "os"/);
    expect(r.osCalls).toEqual([]);
  });

  it('with allowOsInput off no press_key call of any kind touches the OS helper', async () => {
    const worlds = [makeWorld({ open: false }), makeWorld({ script: () => ({ ok: true }) })];
    for (const world of worlds) {
      for (const probe of [{ nuiFocused: false }, { nuiFocused: true }, new Error('x')]) {
        for (const onInput of [undefined, () => { throw new BridgeError('UNREACHABLE', 'down'); }, () => { throw remote('timeout'); }]) {
          const r = rig({ world, probe, ...(onInput ? { onInput } : {}) });
          for (const key of ['E', 'ENTER', 'ESC', 'TAB', 'UP', 'F5', 'MOUSE1']) {
            for (const via of [undefined, 'control', 'nui', 'os'] as const) {
              resetInputState();
              await pressKey(r.ctx, { key, ...(via ? { via } : {}) }).catch(() => undefined);
            }
          }
          await pressKey(r.ctx, { command: '+playerTarget' }).catch(() => undefined);
          await pressKey(r.ctx, { control: [38, 51] }).catch(() => undefined);
          expect(r.osCalls).toEqual([]);
        }
      }
    }
    const old = rig({ ping: { ...PING, features: ['player'] } });
    await pressKey(old.ctx, { key: 'E' }).catch(() => undefined);
    expect(old.osCalls).toEqual([]);
  });

  it('with allowOsInput on, via "os" sends the key but does not bring the game forward unless bringToFront is true', async () => {
    const r = rig({ os: true });
    const rep = await pressKey(r.ctx, { key: 'ENTER', via: 'os', holdMs: 20 });
    expect(rep).toMatchObject({ delivered: true, via: 'os' });
    expect(r.osCalls.find((c) => c.name === 'prepare')?.args).toEqual([false]);
    expect(r.osKeys).toEqual([{ keys: [{ scan: 0x1c }], hold: 50 }]); // a hold shorter than a frame is raised to 50 ms
    await pressKey(r.ctx, { key: 'ENTER', via: 'os', bringToFront: true });
    expect(r.osCalls.filter((c) => c.name === 'prepare').map((c) => c.args)).toEqual([[false], [true]]);
  });

  it('bringToFront without via "os" is BAD_ARGS', async () => {
    const r = rig({ os: true });
    for (const via of [undefined, 'control', 'nui'] as const) {
      await expect(pressKey(r.ctx, { key: 'E', bringToFront: true, ...(via ? { via } : {}) })).rejects.toMatchObject({ code: 'BAD_ARGS' });
    }
    expect(r.osCalls).toEqual([]);
  });
});

describe('old bridge', () => {
  const OLD = { ...PING, features: undefined };

  it('BRIDGE_OUTDATED for an explicit control or a command', async () => {
    const r = rig({ ping: OLD });
    await expect(pressKey(r.ctx, { key: 'E', via: 'control' })).rejects.toMatchObject({ code: 'BRIDGE_OUTDATED' });
    await expect(pressKey(r.ctx, { command: '+x' })).rejects.toMatchObject({ code: 'BRIDGE_OUTDATED' });
    expect(r.inputs).toEqual([]);
  });

  it('auto never falls back to OS input for an old bridge, even when OS input is allowed', async () => {
    const r = rig({ os: true, ping: { ...PING, features: ['player'] } });
    await expect(pressKey(r.ctx, { key: 'E' })).rejects.toMatchObject({ code: 'BRIDGE_OUTDATED' });
    expect(r.inputs).toEqual([]);
    expect(r.osCalls).toEqual([]);
  });

  it('auto is BRIDGE_OUTDATED with the instruction to copy and restart by hand', async () => {
    const r = rig({ ping: OLD });
    const e = (await pressKey(r.ctx, { key: 'E' }).catch((x: unknown) => x)) as FivemMcpError;
    expect(e.code).toBe('BRIDGE_OUTDATED');
    expect(e.message).toMatch(/copy resource\/mcp_bridge/);
    expect(e.message).toMatch(/by hand/);
  });
});

describe('gate', () => {
  const deny = async (ping: unknown, text: RegExp) => {
    const r = rig({ ping });
    await expect(requireDevStrict(r.ctx)).rejects.toMatchObject({ code: 'INPUT_DENIED', message: expect.stringMatching(text) });
    await expect(pressKey(r.ctx, { key: 'E' })).rejects.toMatchObject({ code: 'INPUT_DENIED' });
    expect(r.inputs).toEqual([]);
    expect(r.osKeys).toEqual([]);
  };
  const sec = (over: Record<string, unknown>) => ({ ...PING, security: { ...PING.security, ...over } });

  it('refuses without dev mode, with the dev lock, with remote players allowed, with an untrusted player, and with nobody in game', async () => {
    await deny(sec({ devMode: false }), /dev routes are off/);
    await deny(sec({ devLock: true, lockReason: 'untrusted_player' }), /locked/);
    await deny(sec({ allowRemotePlayers: true }), /remote_players/);
    await deny(sec({ untrustedPlayers: 1 }), /untrusted/);
    await deny(sec({ untrustedPlayers: undefined }), /untrusted/);
    await deny({ ...PING, players: [] }, /no player/);
    await deny({ ...PING, security: undefined }, /security/);
  });

  it('refuses when the ping fails (unlike assertDevAllowed)', async () => {
    const r = rig({ ping: new BridgeError('UNREACHABLE', 'down') });
    await expect(requireDevStrict(r.ctx)).rejects.toMatchObject({ code: 'INPUT_DENIED' });
  });

  it('passes on a clean dev server and returns the ping', async () => {
    const r = rig();
    await expect(requireDevStrict(r.ctx)).resolves.toMatchObject({ features: ['input', 'player'] });
  });
});

describe('validation', () => {
  it('exactly one of key, control, command', async () => {
    const r = rig();
    await expect(pressKey(r.ctx, {})).rejects.toMatchObject({ code: 'BAD_ARGS' });
    await expect(pressKey(r.ctx, { key: 'E', command: 'x' })).rejects.toMatchObject({ code: 'BAD_ARGS' });
    await expect(pressKey(r.ctx, { key: 'E', control: 38 })).rejects.toMatchObject({ code: 'BAD_ARGS' });
  });

  it('refuses system keys and shortcuts before any request', async () => {
    const r = rig();
    for (const key of ['ALT', 'LWIN', 'F4', 'F12', 'DELETE']) await expect(pressKey(r.ctx, { key }), key).rejects.toMatchObject({ code: 'KEY_REFUSED' });
    await expect(pressKey(r.ctx, { key: 'ESC', modifiers: ['CTRL'] })).rejects.toMatchObject({ code: 'KEY_REFUSED' });
    await expect(pressKey(r.ctx, { key: 'E', modifiers: ['ALT'] })).rejects.toMatchObject({ code: 'KEY_REFUSED' });
    expect(r.inputs).toEqual([]);
  });

  it('control ids: 1 to 4 distinct integers from 0 to 360, controls only on the control path', async () => {
    const r = rig();
    for (const control of [[], [1, 1], [1, 2, 3, 4, 5], [361], [-1], [1.5]]) {
      await expect(pressKey(r.ctx, { control }), JSON.stringify(control)).rejects.toMatchObject({ code: 'BAD_ARGS' });
    }
    await expect(pressKey(r.ctx, { control: 38, via: 'os' })).rejects.toMatchObject({ code: 'BAD_ARGS' });
    await pressKey(r.ctx, { control: 38 });
    expect(r.inputs.at(-1)).toMatchObject({ kind: 'control', controls: [38] });
  });

  it('holdMs 0 to 2000', async () => {
    const r = rig();
    await expect(pressKey(r.ctx, { key: 'E', holdMs: 2001 })).rejects.toMatchObject({ code: 'BAD_ARGS' });
    await expect(pressKey(r.ctx, { key: 'E', holdMs: -1 })).rejects.toMatchObject({ code: 'BAD_ARGS' });
  });

  it('command names: the same rules as the bridge', () => {
    const ctx = rig().ctx;
    for (const ok of ['+playerTarget', 'openMenu', 'a.b:c-d_e']) expect(() => checkCommand(ctx, ok), ok).not.toThrow();
    for (const bad of ['', '-x', '~x', '+', 'a b', 'a;b', 'a\nb', 'x'.repeat(65), '+'.repeat(3)]) expect(() => checkCommand(ctx, bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: 'BAD_ARGS' }));
    for (const bad of ['quit', '+quit', 'EXIT', 'disconnect', 'connect', 'bind', 'rbind', 'unbind', 'unbindall', 'exec', 'set', 'seta', 'sets', 'setr', 'loadlevel', 'nui_devtools', 'net_x', 'cl_x', 'CFX_x', 'mcp_bridge', '+mcpTest']) {
      expect(() => checkCommand(ctx, bad), bad).toThrow(expect.objectContaining({ code: 'PROTECTED' }));
    }
  });

  it('a command cannot take modifiers or another path', async () => {
    const r = rig();
    await expect(pressKey(r.ctx, { command: '+x', modifiers: ['SHIFT'] })).rejects.toMatchObject({ code: 'BAD_ARGS' });
    await expect(pressKey(r.ctx, { command: '+x', via: 'os' })).rejects.toMatchObject({ code: 'BAD_ARGS' });
    await expect(pressKey(r.ctx, { key: 'E', via: 'command' })).rejects.toMatchObject({ code: 'BAD_ARGS' });
  });

  it('a mouse button has no OS path', async () => {
    const r = rig({ os: true });
    await expect(pressKey(r.ctx, { key: 'MOUSE1', via: 'os' })).rejects.toMatchObject({ code: 'KEY_REFUSED' });
  });
});

describe('one at a time, five per second', () => {
  it('a second input while one runs is INPUT_BUSY', async () => {
    let release!: () => void;
    const first = withInputLock(() => new Promise<string>((res) => { release = () => res('done'); }));
    await expect(withInputLock(async () => 'second')).rejects.toMatchObject({ code: 'INPUT_BUSY' });
    release();
    await expect(first).resolves.toBe('done');
    await expect(withInputLock(async () => 'third')).resolves.toBe('third');
  });

  it('the lock is released after an error', async () => {
    await expect(withInputLock(async () => { throw new Error('x'); })).rejects.toThrow('x');
    await expect(withInputLock(async () => 'ok')).resolves.toBe('ok');
  });

  it('the sixth action within a second waits for a free slot', async () => {
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) await withInputLock(async () => i);
    expect(Date.now() - t0).toBeLessThan(400);
    await withInputLock(async () => 5);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  });
});

describe('bridge client input route', () => {
  const mk = (fetchImpl: typeof fetch) =>
    new BridgeClient({ host: '127.0.0.1', port: 30120, resourceName: 'mcp_bridge', token: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718', fetchImpl, localAddrs: () => [] });
  const res = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
    ({ status, ok: status < 300, text: async () => JSON.stringify(body), headers: { get: (k: string) => headers[k.toLowerCase()] ?? null } }) as unknown as Response;

  it('posts to /input and waits holdMs + 5000 ms', async () => {
    const timeouts: number[] = [];
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      timeouts.push(ms);
      return new AbortController().signal;
    });
    const urls: string[] = [];
    const c = mk((async (u: string, init?: RequestInit) => {
      urls.push(`${init?.method} ${u}`);
      return res(200, { ok: true, kind: 'control', nuiFocused: false, pauseMenu: false });
    }) as unknown as typeof fetch);
    await c.input({ kind: 'control', controls: [38], holdMs: 700 });
    await c.input({ kind: 'probe' });
    spy.mockRestore();
    expect(urls[0]).toBe('POST http://127.0.0.1:30120/mcp_bridge/input');
    expect(timeouts).toEqual([5700, 5100]);
  });

  it('retries one 429 (waiting Retry-After) but never a 409 input_busy', async () => {
    let calls = 0;
    const c429 = mk((async () => (++calls === 1 ? res(429, { ok: false, error: 'rate_limited', retryAfterSec: 0 }, { 'retry-after': '0' }) : res(200, { ok: true, kind: 'probe', nuiFocused: true, pauseMenu: false }))) as unknown as typeof fetch);
    await expect(c429.input({ kind: 'probe' })).resolves.toMatchObject({ nuiFocused: true });
    expect(calls).toBe(2);
    let busy = 0;
    const c409 = mk((async () => (busy++, res(409, { ok: false, error: 'input_busy', message: 'busy' }))) as unknown as typeof fetch);
    await expect(c409.input({ kind: 'control', controls: [38] })).rejects.toMatchObject({ code: 'REMOTE', remoteCode: 'input_busy', httpStatus: 409 });
    expect(busy).toBe(1);
  });
});

describe('config', () => {
  const cfg = (env: Record<string, string>) => loadConfig({ env, projectRoot: 'C:/p', configPath: 'C:/nope/missing.json' });

  it('defaults: port 13172, OS input off', () => {
    const c = cfg({});
    expect(c.nuiDevtoolsPort).toBe(13172);
    expect(c.allowOsInput).toBe(false);
  });

  it('env: FIVEM_NUI_DEVTOOLS_PORT, FIVEM_ALLOW_OS_INPUT, and the old FIVEM_OS_INPUT can only turn it off', () => {
    expect(cfg({ FIVEM_NUI_DEVTOOLS_PORT: '9333' }).nuiDevtoolsPort).toBe(9333);
    expect(cfg({ FIVEM_ALLOW_OS_INPUT: '1' }).allowOsInput).toBe(true);
    expect(cfg({ FIVEM_ALLOW_OS_INPUT: '0' }).allowOsInput).toBe(false);
    expect(cfg({ FIVEM_OS_INPUT: '1' }).allowOsInput).toBe(false);
    expect(cfg({ FIVEM_OS_INPUT: '0', FIVEM_ALLOW_OS_INPUT: '1' }).allowOsInput).toBe(false);
  });

  it('config file: allowOsInput turns it on, the old osInput key still loads but cannot turn it on', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fdm-cfg-'));
    const file = (o: unknown): string => {
      const p = join(dir, `c${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(p, JSON.stringify(o));
      return p;
    };
    const load = (o: unknown) => loadConfig({ env: {}, projectRoot: dir, configPath: file(o) });
    expect(load({ allowOsInput: true }).allowOsInput).toBe(true);
    expect(load({ osInput: true }).allowOsInput).toBe(false);
    expect(load({ osInput: false, allowOsInput: true }).allowOsInput).toBe(false);
    expect(Object.keys(load({ osInput: true }))).not.toContain('osInput');
  });

  it('the port must be 1..65535, and there is no host setting', () => {
    for (const bad of ['0', '70000', 'abc', '1.5']) expect(() => cfg({ FIVEM_NUI_DEVTOOLS_PORT: bad }), bad).toThrow(/Invalid config|not a number/);
    expect(Object.keys(cfg({}))).not.toContain('nuiDevtoolsHost');
  });
});
