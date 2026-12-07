// A fake FiveM NUI debugger: fetch for /json/*, a WebSocket class that answers the allowed CDP methods from a "world".
import { randomFillSync } from 'node:crypto';
import { NuiDevtools } from '../src/nui.js';
import { encodePng } from '../src/png.js';
import type { WebSocketLike } from '../src/nui.js';

export interface FakeFrame {
  id: string;
  url: string;
  contextId: number;
}

export interface World {
  port: number;
  version: unknown;
  /** false: the port is closed (fetch throws). */
  open: boolean;
  targets: unknown[];
  frames: FakeFrame[];
  rootUrl: string;
  rootContext: number;
  rootInfo: Record<string, unknown>;
  summaries: Record<string, Record<string, unknown>>;
  /** Answers FIND, FRAME_POINT, DOM_CLICK, FOCUS_FIELD, FIELD_READ and so on, by frame id. */
  script: (name: string, frameId: string, args: Record<string, unknown>) => unknown;
  hit: (points: { x: number; y: number }[]) => unknown[];
  /** The PNG a Page.captureScreenshot returns. Gets the CDP params. */
  capture: (params: Record<string, unknown>) => Buffer;
}

/** An RGBA PNG of w x h: transparent, with opaque rects drawn in the given color (x, y, w, h in pixels). */
export function fakePng(w: number, h: number, rects: { x: number; y: number; w: number; h: number; rgb?: [number, number, number] }[] = [], noise = false): Buffer {
  const data = Buffer.alloc(w * h * 4);
  for (const r of rects) {
    for (let y = r.y; y < Math.min(h, r.y + r.h); y++) {
      for (let x = r.x; x < Math.min(w, r.x + r.w); x++) {
        const i = (y * w + x) * 4;
        const c = r.rgb ?? [255, 255, 255];
        data[i] = c[0];
        data[i + 1] = c[1];
        data[i + 2] = c[2];
        data[i + 3] = 255;
        if (noise) randomFillSync(data, i, 3);
      }
    }
  }
  return encodePng({ width: w, height: h, data }, { alpha: true });
}

export interface Log {
  fetched: string[];
  wsUrls: string[];
  sent: { method: string; params: Record<string, unknown> }[];
  scripts: { name: string; frameId: string; args: Record<string, unknown> }[];
  closed: number;
}

export const FIVEM_VERSION = { Browser: 'Chrome/103.0.5060.134 CitizenFX/1.0.0', 'User-Agent': 'Mozilla/5.0 CitizenFX/1.0.0 Chrome/103' };

export function newLog(): Log {
  return { fetched: [], wsUrls: [], sent: [], scripts: [], closed: 0 };
}

export function makeWorld(over: Partial<World> = {}): World {
  const port = over.port ?? 13172;
  const rootUrl = 'nui://game/ui/root.html';
  return {
    port,
    version: FIVEM_VERSION,
    open: true,
    targets: [{ type: 'page', url: rootUrl, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/ROOT` }],
    frames: [
      { id: 'F-menu', url: 'https://cfx-nui-menu/ui/index.html', contextId: 2 },
      { id: 'F-shop', url: 'https://cfx-nui-shop/html/index.html', contextId: 3 },
    ],
    rootUrl,
    rootContext: 1,
    rootInfo: {
      iw: 1920,
      ih: 1080,
      dpr: 1,
      iframes: [
        { host: 'cfx-nui-menu', index: 0, id: '', rect: { x: 0, y: 0, w: 1920, h: 1080 }, visible: true },
        { host: 'cfx-nui-shop', index: 0, id: '', rect: { x: 0, y: 0, w: 1920, h: 1080 }, visible: false },
      ],
    },
    summaries: {
      'F-menu': { href: 'https://cfx-nui-menu/ui/index.html', title: 'Menu', iw: 1920, ih: 1080, visible: true, hasFocus: true, active: null },
      'F-shop': { href: 'https://cfx-nui-shop/html/index.html', title: 'Shop', iw: 1920, ih: 1080, visible: false, hasFocus: false, active: null },
    },
    script: () => ({}),
    hit: (points) => points.map(() => ({ iframe: true, host: 'cfx-nui-menu', index: 0 })),
    capture: () => fakePng(1920, 1080, [{ x: 100, y: 100, w: 400, h: 200 }]),
    ...over,
  };
}

export function fakeFetch(world: World, log: Log): typeof fetch {
  return (async (input: string | URL) => {
    const url = String(input);
    log.fetched.push(url);
    if (!world.open) throw new TypeError('fetch failed');
    const path = new URL(url).pathname;
    const body = path === '/json/version' ? world.version : path === '/json/list' ? world.targets : undefined;
    if (body === undefined) return { ok: false, status: 404, json: async () => ({}) } as Response;
    return { ok: true, status: 200, json: async () => body } as Response;
  }) as typeof fetch;
}

export function fakeWebSocket(world: World, log: Log): new (url: string) => WebSocketLike {
  return class FakeWS implements WebSocketLike {
    private readonly handlers = new Map<string, ((ev: { data?: unknown }) => void)[]>();
    constructor(url: string) {
      log.wsUrls.push(url);
      queueMicrotask(() => this.emit('open', {}));
    }
    addEventListener(type: string, fn: (ev: { data?: unknown }) => void): void {
      this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
    }
    private emit(type: string, ev: { data?: unknown }): void {
      for (const f of this.handlers.get(type) ?? []) f(ev);
    }
    close(): void {
      log.closed++;
    }
    send(data: string): void {
      const m = JSON.parse(data) as { id: number; method: string; params: Record<string, unknown> };
      log.sent.push({ method: m.method, params: m.params });
      const reply = (result: unknown): void => queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id: m.id, result }) }));
      switch (m.method) {
        case 'Runtime.enable': {
          const ctxs = [{ id: world.rootContext, frameId: 'ROOT' }, ...world.frames.map((f) => ({ id: f.contextId, frameId: f.id }))];
          for (const c of ctxs) {
            this.emit('message', { data: JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: c.id, auxData: { isDefault: true, frameId: c.frameId } } } }) });
          }
          reply({});
          return;
        }
        case 'Page.getFrameTree':
          reply({ frameTree: { frame: { id: 'ROOT', url: world.rootUrl }, childFrames: world.frames.map((f) => ({ frame: { id: f.id, url: f.url } })) } });
          return;
        case 'Runtime.evaluate': {
          const expr = String(m.params['expression']);
          const name = /^\/\*nui:(\w+)\*\//.exec(expr)?.[1] ?? '';
          const args = JSON.parse(expr.slice(expr.lastIndexOf(')(') + 2, -1)) as Record<string, unknown>;
          const ctxId = m.params['contextId'];
          const frameId = ctxId === world.rootContext ? 'ROOT' : (world.frames.find((f) => f.contextId === ctxId)?.id ?? '?');
          log.scripts.push({ name, frameId, args });
          let value: unknown;
          if (name === 'ROOT_INFO') value = world.rootInfo;
          else if (name === 'HIT_ROOT') value = { hits: world.hit((args['points'] as { x: number; y: number }[]) ?? []) };
          else if (name === 'FRAME_SUMMARY') value = world.summaries[frameId] ?? { href: '', title: '', iw: 0, ih: 0, visible: false, hasFocus: false, active: null };
          else value = world.script(name, frameId, args);
          reply({ result: { type: 'object', value } });
          return;
        }
        case 'Page.captureScreenshot':
          reply({ data: world.capture(m.params).toString('base64') });
          return;
        default:
          reply({});
      }
    }
  };
}

export function makeNui(world: World, opts: { timeoutMs?: number; sessionMs?: number } = {}): { nui: NuiDevtools; log: Log } {
  const log = newLog();
  const nui = new NuiDevtools({ port: world.port, fetchImpl: fakeFetch(world, log), WebSocketImpl: fakeWebSocket(world, log), ...opts });
  return { nui, log };
}
