// R1: one NUI debugger session per tool call, and parallel frame summaries.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../src/context.js';
import { NuiDevtools } from '../src/nui.js';
import type { WebSocketLike } from '../src/nui.js';
import { nuiClick, nuiState, uiFrames } from '../src/nuiActions.js';
import { clearProbe, leaseNui, PROBE_REUSE_MS, scopeSessionCount, SESSION_IDLE_MS, SESSION_MAX_AGE_MS, stashProbe, takeProbe, withNuiScope } from '../src/nuiSession.js';
import { clearScreenshotSize } from '../src/screenState.js';
import { runVerified } from '../src/verify.js';
import { fakeFetch, fakeWebSocket, makeWorld, newLog } from './fakeNui.js';
import type { Log, World } from './fakeNui.js';

const manyFrames = (n: number): World => {
  const base = makeWorld();
  const frames = Array.from({ length: n }, (_, i) => ({ id: `F-${i}`, url: `https://cfx-nui-res${i}/index.html`, contextId: 10 + i }));
  return makeWorld({
    frames,
    rootInfo: { ...base.rootInfo, iframes: frames.map((f, i) => ({ host: `cfx-nui-res${i}`, index: 0, id: '', rect: { x: 0, y: 0, w: 1920, h: 1080 }, visible: true })) },
    summaries: Object.fromEntries(frames.map((f, i) => [f.id, { href: f.url, title: `R${i}`, iw: 1920, ih: 1080, visible: i === 0, hasFocus: i === 0, active: null }])),
  });
}

interface Rig {
  ctx: AppContext;
  log: Log;
  /** Highest number of requests that were waiting for a reply at the same time. */
  maxInflight: () => number;
  factoryCalls: () => number;
}

function rig(world: World): Rig {
  const log = newLog();
  let inflight = 0;
  let max = 0;
  let calls = 0;
  const Fake = fakeWebSocket(world, log);
  const Counting = class extends Fake implements WebSocketLike {
    override send(data: string): void {
      inflight++;
      max = Math.max(max, inflight);
      super.send(data);
    }
    override addEventListener(type: string, fn: (ev: { data?: unknown }) => void): void {
      super.addEventListener(
        type,
        type === 'message'
          ? (ev) => {
              try {
                if (typeof (JSON.parse(String(ev.data)) as { id?: unknown }).id === 'number') inflight--;
              } catch {
                // not JSON
              }
              fn(ev);
            }
          : fn,
      );
    }
  };
  const ctx = {
    config: { nuiDevtoolsPort: world.port, allowOsInput: false, protectedResources: [], bridgeResourceName: 'mcp_bridge' },
    nuiFactory: () => {
      calls++;
      return new NuiDevtools({ port: world.port, fetchImpl: fakeFetch(world, log), WebSocketImpl: Counting });
    },
    bridge: { input: async () => ({ nuiFocused: false, pauseMenu: false }), player: async () => ({ ok: true, action: 'get', data: {} }) },
    hub: {
      mark: async () => ({ v: 1 }),
      read: async () => ({ events: [], next: 't', cursor: { v: 1 }, hasMore: false, skipped: 0, notes: [], channels: { server: true, client: 'file', bridge: true } }),
    },
    resources: { resolveLocation: async () => ({ exists: false }) },
  } as unknown as AppContext;
  return { ctx, log, maxInflight: () => max, factoryCalls: () => calls };
}

beforeEach(() => clearScreenshotSize());
afterEach(() => vi.useRealTimers());

describe('scan sends the frame summaries together', () => {
  it('60 pages are asked at once, not one after the other', async () => {
    const { ctx, log, maxInflight } = rig(manyFrames(60));
    const frames = await uiFrames(ctx);
    expect(frames).toHaveLength(60);
    expect(frames.filter((f) => f.visible).map((f) => f.name)).toEqual(['res0']);
    expect(log.scripts.filter((s) => s.name === 'FRAME_SUMMARY')).toHaveLength(60);
    expect(maxInflight()).toBeGreaterThanOrEqual(60);
  });

  it('a page that fails to answer is hidden, the others are still read', async () => {
    const world = manyFrames(3);
    world.frames[1]!.contextId = undefined as unknown as number;
    const { ctx } = rig(world);
    const frames = await uiFrames(ctx);
    expect(frames.map((f) => [f.name, f.visible])).toEqual([['res0', true], ['res1', false], ['res2', false]]);
  });
});

describe('one session per call', () => {
  it('without a scope each reader opens and closes its own session (as before)', async () => {
    const { ctx, log } = rig(makeWorld());
    await uiFrames(ctx);
    await uiFrames(ctx);
    expect(log.wsUrls).toHaveLength(2);
    expect(log.closed).toBe(2);
  });

  it('a verified nui_click uses one session for the before look, the click and the after look', async () => {
    const world = makeWorld({
      script: (name) => {
        if (name === 'FIND') return { total: 1, iw: 1920, ih: 1080, matches: [{ i: 0, tag: 'button', id: 'buy', cls: '', text: 'Buy', type: '', visible: true, inView: true, disabled: false, onTop: true, hit: null, rect: { x: 100, y: 200, w: 200, h: 40 } }] };
        return {};
      },
    });
    const { ctx, log } = rig(world);
    const out = await runVerified(ctx, {}, () => nuiClick(ctx, { text: 'Buy', via: 'cdp' }));
    expect(out.status).toBe('OK');
    expect(log.wsUrls).toHaveLength(1);
    // The one session is closed when the call ends.
    expect(log.closed).toBe(1);
    expect(log.sent.filter((m) => m.method === 'Input.dispatchMouseEvent').length).toBeGreaterThanOrEqual(3);
    // ROOT_INFO three times (before, action, after): the scans share the socket, not the data.
    expect(log.scripts.filter((s) => s.name === 'ROOT_INFO')).toHaveLength(3);
  });

  it('a scope closes its session even when the work throws', async () => {
    const { ctx, log } = rig(makeWorld());
    await expect(
      withNuiScope(async () => {
        await uiFrames(ctx);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(log.wsUrls).toHaveLength(1);
    expect(log.closed).toBe(1);
  });

  it('nested scopes join the outer one', async () => {
    const { ctx, log } = rig(makeWorld());
    await withNuiScope(async () => {
      await uiFrames(ctx);
      await withNuiScope(async () => {
        await uiFrames(ctx);
        expect(scopeSessionCount()).toBe(1);
      });
    });
    expect(log.wsUrls).toHaveLength(1);
  });

  it('a session that is too old, or idle too long, is replaced', async () => {
    vi.useFakeTimers();
    const { ctx, log } = rig(makeWorld());
    await withNuiScope(async () => {
      await uiFrames(ctx);
      await vi.advanceTimersByTimeAsync(SESSION_IDLE_MS - 100);
      await uiFrames(ctx);
      expect(log.wsUrls).toHaveLength(1);
      // Kept busy, but past the age limit.
      for (let t = 0; t < SESSION_MAX_AGE_MS; t += 1000) {
        await vi.advanceTimersByTimeAsync(1000);
        await uiFrames(ctx);
      }
      expect(log.wsUrls.length).toBeGreaterThanOrEqual(2);
      const n = log.wsUrls.length;
      await vi.advanceTimersByTimeAsync(SESSION_IDLE_MS + 100);
      await uiFrames(ctx);
      expect(log.wsUrls).toHaveLength(n + 1);
    });
  });

  it('a closed port inside a scope throws the same error and does not leave a half session', async () => {
    const world = makeWorld({ open: false });
    const { ctx } = rig(world);
    await withNuiScope(async () => {
      await expect(uiFrames(ctx)).rejects.toMatchObject({ code: 'NUI_UNAVAILABLE' });
      world.open = true;
      // The next user connects again.
      await expect(uiFrames(ctx)).resolves.toHaveLength(2);
      expect(scopeSessionCount()).toBe(1);
    });
  });

  it('nui_state inside a scope reads through the shared session too', async () => {
    const { ctx, log } = rig(makeWorld());
    await withNuiScope(async () => {
      await nuiState(ctx, { skipProbe: true });
      await nuiState(ctx, { skipProbe: true });
    });
    expect(log.wsUrls).toHaveLength(1);
  });

  it('a lease is a real connected client', async () => {
    const { ctx } = rig(makeWorld());
    const lease = await leaseNui(ctx);
    expect(lease.nui.usable).toBe(true);
    lease.release();
    expect(lease.nui.usable).toBe(false);
  });
});

describe('probe handed from the look before to the action', () => {
  it('is taken once, for the same player, and only inside a scope', async () => {
    expect(takeProbe(undefined)).toBeUndefined();
    await withNuiScope(async () => {
      stashProbe(1, { ok: true });
      expect(takeProbe(2)).toBeUndefined();
      stashProbe(1, { ok: true });
      expect(takeProbe(1)).toEqual({ ok: true });
      expect(takeProbe(1)).toBeUndefined();
      stashProbe(undefined, 'x');
      clearProbe();
      expect(takeProbe(undefined)).toBeUndefined();
    });
  });

  it('is not used when it is older than PROBE_REUSE_MS (a panel may have opened since)', async () => {
    expect(PROBE_REUSE_MS).toBeLessThanOrEqual(500);
    vi.useFakeTimers();
    await withNuiScope(async () => {
      stashProbe(undefined, 'fresh');
      await vi.advanceTimersByTimeAsync(PROBE_REUSE_MS - 50);
      expect(takeProbe(undefined)).toBe('fresh');
      stashProbe(undefined, 'old');
      await vi.advanceTimersByTimeAsync(PROBE_REUSE_MS + 50);
      expect(takeProbe(undefined)).toBeUndefined();
    });
  });

  it('runVerified takes one probe for its own focus read and hands it to the action', async () => {
    const { ctx } = rig(makeWorld());
    let probes = 0;
    (ctx.bridge as unknown as { input: () => Promise<unknown> }).input = async () => {
      probes++;
      return { nuiFocused: false, pauseMenu: false };
    };
    const { probeBeforeAction } = await import('../src/inputBridge.js');
    await runVerified(ctx, { settleMs: 20 }, async () => {
      const p = await probeBeforeAction(ctx, undefined);
      expect(p.ok).toBe(true);
      return { delivered: true, via: 'control', details: {} };
    });
    // One probe before, one after: the action's own probe was the stashed one.
    expect(probes).toBe(2);
  });
});

describe('review round 4: concurrent leases in one scope', () => {
  it('two leases at the same time share one socket and nothing is left open', async () => {
    const { ctx, log } = rig(makeWorld());
    await withNuiScope(async () => {
      const [a, b] = await Promise.all([uiFrames(ctx), uiFrames(ctx)]);
      expect(a).toHaveLength(2);
      expect(b).toHaveLength(2);
      expect(scopeSessionCount()).toBe(1);
    });
    expect(log.wsUrls).toHaveLength(1);
    expect(log.closed).toBe(1);
  });

  it('a socket in use is not closed under its user when a later lease replaces it', async () => {
    vi.useFakeTimers();
    const { ctx, log } = rig(makeWorld());
    await withNuiScope(async () => {
      const first = await leaseNui(ctx);
      await vi.advanceTimersByTimeAsync(SESSION_MAX_AGE_MS + 100);
      const second = await leaseNui(ctx);
      expect(second.nui).not.toBe(first.nui);
      // The first user is still working on its socket.
      expect(first.nui.usable).toBe(true);
      first.release();
      expect(first.nui.usable).toBe(false);
      second.release();
      expect(second.nui.usable).toBe(true);
    });
    expect(log.wsUrls).toHaveLength(2);
    expect(log.closed).toBe(2);
  });
});

describe('review round 4: a page that does not answer is not closed', () => {
  it('uiFrames marks it unread and diffUi makes no opened, closed or focus claim for it', async () => {
    const { diffUi } = await import('../src/verify.js');
    const world = manyFrames(2);
    const { ctx } = rig(world);
    const before = await uiFrames(ctx);
    expect(before.some((f) => f.unread === true)).toBe(false);
    world.frames[0]!.contextId = undefined as unknown as number;
    const after = await uiFrames(ctx);
    expect(after.find((f) => f.name === 'res0')?.unread).toBe(true);
    expect(diffUi(before, after)).toEqual([]);
    // A real close of a read page is still reported.
    expect(diffUi([{ name: 'x', visible: true, focused: false }], [{ name: 'x', visible: false, focused: false }])).toEqual(['closed: x']);
  });
});
