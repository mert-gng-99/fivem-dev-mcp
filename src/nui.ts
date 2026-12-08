// Chrome DevTools Protocol client for the FiveM NUI (nui_devtools). Loopback only, a short allowlist of methods, fixed
// page scripts only (nuiScripts.ts). One websocket per tool call, closed in finally.
import { FivemMcpError } from './errors.js';
import type { ScriptName } from './nuiScripts.js';
import { buildExpression } from './nuiScripts.js';

/** The host is a constant: neither config nor tool arguments can point this client anywhere else. */
export const NUI_HOST = '127.0.0.1';
export const ROOT_URL_PREFIX = 'nui://game/ui/root.html';

/**
 * Everything this client may send. Never Page.navigate, Page.reload, Browser.*, Target.*, Network.*, Fetch.*, Storage.*, Emulation.*.
 * Page.captureScreenshot only reads pixels, and send() refuses it with any params other than SCREENSHOT_PARAMS. In a
 * live probe fromSurface false got no reply and the game closed soon after (the cause was not proven), and a clip makes
 * Chromium set a temporary viewport emulation on the page. Neither is ever sent.
 */
export const SCREENSHOT_PARAMS: Readonly<Record<string, unknown>> = Object.freeze({ format: 'png', fromSurface: true });

function isScreenshotParams(p: Record<string, unknown>): boolean {
  const keys = Object.keys(p);
  return keys.length === 2 && p['format'] === 'png' && p['fromSurface'] === true;
}

export const METHOD_ALLOWLIST: ReadonlySet<string> = new Set([
  'Page.getFrameTree',
  'Page.captureScreenshot',
  'Runtime.enable',
  'Runtime.evaluate',
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
]);

export const LIMITS = {
  commandMs: 3000,
  sessionMs: 10000,
  inboundBytes: 1024 * 1024,
  /**
   * Reply size allowed while a screenshot is pending. A busy 4K PNG can be close to its raw size (33 MB), and base64
   * adds a third, so 8 MiB was too small for a full-screen menu with a photo background.
   */
  screenshotBytes: 48 * 1024 * 1024,
  resultBytes: 64 * 1024,
  evalTimeoutMs: 3000,
} as const;

const RESOURCE_RE = /^[\w.-]{1,64}$/;

/** Resource name for a frame URL, or undefined for a foreign origin. Allowed: https://cfx-nui-<res>, nui://<res>, nui://game. */
export function resourceOfUrl(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  let res: string | undefined;
  if (u.protocol === 'https:' && u.hostname.startsWith('cfx-nui-') && u.port === '') res = u.hostname.slice('cfx-nui-'.length);
  else if (u.protocol === 'nui:') res = u.hostname;
  return res !== undefined && RESOURCE_RE.test(res) ? res : undefined;
}

/** Resource name for the host of an iframe src as the root page reports it ("cfx-nui-foo" or "foo"). */
export function resourceOfHost(host: string): string | undefined {
  const res = host.startsWith('cfx-nui-') ? host.slice('cfx-nui-'.length) : host;
  return RESOURCE_RE.test(res) ? res : undefined;
}

export interface NuiFrame {
  id: string;
  /** Resource name, or "game" for the root page. */
  resource: string;
  url: string;
  isRoot: boolean;
  contextId?: number;
}

/** Minimal shape of the WebSocket this client needs (the Node 22 global one, or a test fake). */
export interface WebSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (ev: { data?: unknown; message?: string }) => void): void;
}

export interface NuiOptions {
  port: number;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: new (url: string) => WebSocketLike;
  /** Connect and HTTP timeout. Default 3000. */
  timeoutMs?: number;
  /** Test hook: whole-session limit. Default 10000. */
  sessionMs?: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class NuiDevtools {
  private readonly port: number;
  private readonly fetchImpl: typeof fetch;
  private readonly WS: new (url: string) => WebSocketLike;
  private readonly timeoutMs: number;
  private readonly sessionMs: number;
  private ws: WebSocketLike | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly contexts = new Map<string, number>();
  private startedAt = 0;
  private closed = false;
  private failure: Error | undefined;
  /** True while a Page.captureScreenshot is pending: its reply may be larger than other replies. */
  private capturing = false;
  /** Foreign frames skipped by frames(), for notes. */
  skippedFrames = 0;

  constructor(opts: NuiOptions) {
    this.port = opts.port;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.WS = opts.WebSocketImpl ?? (globalThis.WebSocket as unknown as new (url: string) => WebSocketLike);
    this.timeoutMs = opts.timeoutMs ?? 3000;
    this.sessionMs = opts.sessionMs ?? LIMITS.sessionMs;
  }

  private async getJson(path: string): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`http://${NUI_HOST}:${this.port}${path}`, { signal: AbortSignal.timeout(this.timeoutMs) });
    } catch {
      throw new FivemMcpError('NUI_UNAVAILABLE', `nothing answers on ${NUI_HOST}:${this.port}`);
    }
    if (!res.ok) throw new FivemMcpError('NUI_UNAVAILABLE', `${NUI_HOST}:${this.port}${path} answered HTTP ${res.status}`);
    try {
      return (await res.json()) as unknown;
    } catch {
      throw new FivemMcpError('NUI_NOT_FIVEM', `${NUI_HOST}:${this.port}${path} did not answer with JSON`);
    }
  }

  /** GET /json/version: true when the browser calls itself CitizenFX. Used by status and connect. */
  async probeVersion(): Promise<{ browser: string }> {
    const v = await this.getJson('/json/version');
    const browser = isRecord(v) && typeof v['Browser'] === 'string' ? v['Browser'] : '';
    const ua = isRecord(v) && typeof v['User-Agent'] === 'string' ? v['User-Agent'] : '';
    if (!/CitizenFX/i.test(browser) && !/CitizenFX/i.test(ua)) {
      throw new FivemMcpError('NUI_NOT_FIVEM', `port ${this.port} is a browser debugging port, but not FiveM's (no CitizenFX in /json/version)`);
    }
    return { browser: browser.slice(0, 80) };
  }

  /** Checks the version and the single root page, opens the socket and enables the Runtime domain. */
  async connect(): Promise<void> {
    this.startedAt = Date.now();
    await this.probeVersion();
    const list = await this.getJson('/json/list');
    const pages = Array.isArray(list) ? list.filter((t) => isRecord(t) && t['type'] === 'page') : [];
    if (pages.length === 0) throw new FivemMcpError('NUI_UNAVAILABLE', 'the NUI debugger has no page target (is a player in game?)');
    const roots = pages.filter((t) => isRecord(t) && typeof t['url'] === 'string' && t['url'].startsWith(ROOT_URL_PREFIX));
    if (roots.length !== 1) {
      throw new FivemMcpError(
        'NUI_NOT_FIVEM',
        roots.length === 0
          ? `no page target has the root url ${ROOT_URL_PREFIX}: the game may be in the main menu`
          : `${roots.length} page targets have the root url ${ROOT_URL_PREFIX}: expected exactly one`,
      );
    }
    const wsUrl = (roots[0] as Record<string, unknown>)['webSocketDebuggerUrl'];
    let u: URL | undefined;
    try {
      u = typeof wsUrl === 'string' ? new URL(wsUrl) : undefined;
    } catch {
      u = undefined;
    }
    if (!u || u.protocol !== 'ws:' || u.hostname !== NUI_HOST || u.port !== String(this.port)) {
      throw new FivemMcpError('NUI_NOT_FIVEM', `the debugger websocket is not ws://${NUI_HOST}:${this.port}/...: refused`);
    }
    await this.open(u.toString());
    await this.send('Runtime.enable');
  }

  private open(url: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => fail(new FivemMcpError('NUI_UNAVAILABLE', 'timed out opening the NUI debugger websocket')), this.timeoutMs);
      const fail = (e: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.dropSocket();
        reject(e);
      };
      let ws: WebSocketLike;
      try {
        ws = new this.WS(url);
      } catch {
        fail(new FivemMcpError('NUI_UNAVAILABLE', 'could not open the NUI debugger websocket'));
        return;
      }
      this.ws = ws;
      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', () => {
        fail(new FivemMcpError('NUI_UNAVAILABLE', 'the NUI debugger websocket failed'));
        this.abort(new FivemMcpError('NUI_UNAVAILABLE', 'the NUI debugger websocket failed'));
      });
      ws.addEventListener('close', () => {
        fail(new FivemMcpError('NUI_UNAVAILABLE', 'the NUI debugger websocket closed'));
        this.abort(new FivemMcpError('NUI_UNAVAILABLE', 'the NUI debugger websocket closed'));
      });
      ws.addEventListener('message', (ev) => this.onMessage(ev.data));
    });
  }

  private onMessage(data: unknown): void {
    const size = typeof data === 'string' ? data.length : data instanceof ArrayBuffer ? data.byteLength : Number.POSITIVE_INFINITY;
    const limit = this.capturing ? LIMITS.screenshotBytes : LIMITS.inboundBytes;
    if (size > limit) {
      this.abort(new FivemMcpError('NUI_UNAVAILABLE', `a NUI debugger message was larger than ${limit / (1024 * 1024)} MiB`));
      this.dropSocket();
      return;
    }
    if (typeof data !== 'string') return;
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(msg)) return;
    if (typeof msg['id'] === 'number') {
      const p = this.pending.get(msg['id']);
      if (!p) return;
      this.pending.delete(msg['id']);
      clearTimeout(p.timer);
      if (isRecord(msg['error'])) p.reject(new FivemMcpError('NUI_UNAVAILABLE', `NUI debugger error: ${String(msg['error']['message'] ?? 'unknown').slice(0, 200)}`));
      else p.resolve(msg['result']);
      return;
    }
    const params = msg['params'];
    if (msg['method'] === 'Runtime.executionContextCreated' && isRecord(params) && isRecord(params['context'])) {
      const c = params['context'];
      const aux = isRecord(c['auxData']) ? c['auxData'] : {};
      if (aux['isDefault'] === true && typeof aux['frameId'] === 'string' && typeof c['id'] === 'number') this.contexts.set(aux['frameId'], c['id']);
    } else if (msg['method'] === 'Runtime.executionContextDestroyed' && isRecord(params) && typeof params['executionContextId'] === 'number') {
      for (const [k, v] of this.contexts) if (v === params['executionContextId']) this.contexts.delete(k);
    }
  }

  private abort(e: Error): void {
    this.failure ??= e;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(e);
      this.pending.delete(id);
    }
  }

  private dropSocket(): void {
    const ws = this.ws;
    this.ws = undefined;
    try {
      ws?.close();
    } catch {
      // already closed
    }
  }

  /** Sends one allowlisted CDP command and waits at most 3 s for the reply. */
  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (!METHOD_ALLOWLIST.has(method)) {
      return Promise.reject(new FivemMcpError('BAD_ARGS', `CDP method "${method.slice(0, 60)}" is not allowed (allowlist: ${[...METHOD_ALLOWLIST].join(', ')})`));
    }
    if (method === 'Page.captureScreenshot' && !isScreenshotParams(params)) {
      return Promise.reject(new FivemMcpError('BAD_ARGS', 'Page.captureScreenshot is only sent as { format: "png", fromSurface: true }'));
    }
    if (this.closed || !this.ws) return Promise.reject(this.failure ?? new FivemMcpError('NUI_UNAVAILABLE', 'the NUI debugger session is closed'));
    if (Date.now() - this.startedAt > this.sessionMs) {
      return Promise.reject(new FivemMcpError('NUI_UNAVAILABLE', `the NUI session ran longer than ${this.sessionMs} ms: stopped`));
    }
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new FivemMcpError('NUI_UNAVAILABLE', `${method} got no reply in ${LIMITS.commandMs} ms`));
      }, LIMITS.commandMs);
      this.pending.set(id, { resolve: (v) => resolve(isRecord(v) ? v : {}), reject, timer });
      try {
        this.ws!.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new FivemMcpError('NUI_UNAVAILABLE', `could not send ${method}: ${(e as Error).message}`));
      }
    });
  }

  /** The root page and the direct child frames of an allowed origin. Foreign frames are skipped and counted. */
  async frames(): Promise<NuiFrame[]> {
    const r = await this.send('Page.getFrameTree');
    const tree = r['frameTree'];
    const rootFrame = isRecord(tree) && isRecord(tree['frame']) ? tree['frame'] : undefined;
    if (!rootFrame || typeof rootFrame['id'] !== 'string' || typeof rootFrame['url'] !== 'string' || !rootFrame['url'].startsWith(ROOT_URL_PREFIX)) {
      throw new FivemMcpError('NUI_NOT_FIVEM', `the page is not ${ROOT_URL_PREFIX}`);
    }
    const out: NuiFrame[] = [{ id: rootFrame['id'], resource: 'game', url: rootFrame['url'], isRoot: true, ...ctxOf(this.contexts, rootFrame['id']) }];
    this.skippedFrames = 0;
    const kids = isRecord(tree) && Array.isArray(tree['childFrames']) ? tree['childFrames'] : [];
    for (const k of kids) {
      const f = isRecord(k) && isRecord(k['frame']) ? k['frame'] : undefined;
      if (!f || typeof f['id'] !== 'string' || typeof f['url'] !== 'string') continue;
      const resource = resourceOfUrl(f['url']);
      if (resource === undefined) {
        this.skippedFrames++;
        continue;
      }
      out.push({ id: f['id'], resource, url: f['url'], isRoot: false, ...ctxOf(this.contexts, f['id']) });
    }
    return out;
  }

  /**
   * PNG of the whole NUI root page (every resource frame inside it, transparent where nothing is drawn). Always the
   * plain form that was tried live: format png, fromSurface true, no clip. A clip makes Chromium set a temporary
   * viewport emulation on the page, so it is never sent; callers make smaller pictures themselves.
   */
  async captureScreenshot(): Promise<Buffer> {
    this.capturing = true;
    let r: Record<string, unknown>;
    try {
      r = await this.send('Page.captureScreenshot', SCREENSHOT_PARAMS);
    } finally {
      this.capturing = false;
    }
    const data = r['data'];
    if (typeof data !== 'string' || data.length === 0) throw new FivemMcpError('NUI_UNAVAILABLE', 'the NUI debugger returned no image');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length < 33 || bytes[0] !== 0x89 || bytes[1] !== 0x50) throw new FivemMcpError('NUI_UNAVAILABLE', 'the NUI debugger returned data that is not a PNG');
    return bytes;
  }

  /** Runs one fixed template in a frame. The args are JSON; the result is the page's JSON value (untrusted). */
  async evaluate<T = unknown>(frame: NuiFrame, script: ScriptName, args: unknown = {}): Promise<T> {
    if (frame.contextId === undefined) throw new FivemMcpError('NUI_FRAME_NOT_FOUND', `frame "${frame.resource}" has no script context yet (still loading?)`);
    if (!frame.isRoot && resourceOfUrl(frame.url) === undefined) throw new FivemMcpError('NUI_NOT_FIVEM', 'refusing to run a script in a foreign frame');
    const r = await this.send('Runtime.evaluate', {
      expression: buildExpression(script, args),
      contextId: frame.contextId,
      returnByValue: true,
      awaitPromise: false,
      timeout: LIMITS.evalTimeoutMs,
      silent: true,
    });
    if (isRecord(r['exceptionDetails'])) throw new FivemMcpError('NUI_UNAVAILABLE', `the page script ${script} failed`);
    const result = r['result'];
    const value = isRecord(result) ? result['value'] : undefined;
    const size = JSON.stringify(value ?? null).length;
    if (size > LIMITS.resultBytes) throw new FivemMcpError('NUI_UNAVAILABLE', `the page script ${script} returned ${size} bytes (limit ${LIMITS.resultBytes})`);
    if (isRecord(value) && typeof value['error'] === 'string') {
      const err = value['error'];
      if (err === 'bad_selector') throw new FivemMcpError('BAD_ARGS', 'the CSS selector is not valid');
      throw new FivemMcpError('NUI_UNAVAILABLE', `the page script ${script} failed: ${err.slice(0, 200)}`);
    }
    return value as T;
  }

  /** True while the socket is open and nothing broke it. A shared session checks this before it reuses a client. */
  get usable(): boolean {
    return !this.closed && this.ws !== undefined && this.failure === undefined;
  }

  /** Milliseconds since connect() started. */
  get ageMs(): number {
    return this.startedAt === 0 ? 0 : Date.now() - this.startedAt;
  }

  close(): void {
    this.closed = true;
    this.abort(new FivemMcpError('NUI_UNAVAILABLE', 'the NUI debugger session is closed'));
    this.dropSocket();
  }
}

function ctxOf(contexts: Map<string, number>, frameId: string): { contextId?: number } {
  const id = contexts.get(frameId);
  return id === undefined ? {} : { contextId: id };
}

/** Opens a session, runs `fn` and always closes it. */
export async function withNui<T>(nui: NuiDevtools, fn: (n: NuiDevtools) => Promise<T>): Promise<T> {
  try {
    await nui.connect();
    return await fn(nui);
  } finally {
    nui.close();
  }
}

// ---------------------------------------------------------------------------
// Coordinates
// ---------------------------------------------------------------------------

/** Largest difference between the aspect ratio of the screenshot and of the NUI viewport that still counts as the same screen. */
export const MAX_ASPECT_DRIFT = 0.02;

export interface Viewport {
  iw: number;
  ih: number;
}

export function checkScale(image: { width: number; height: number }, vp: Viewport): void {
  const a = image.width / image.height;
  const b = vp.iw / vp.ih;
  if (!(Math.abs(a - b) / b <= MAX_ASPECT_DRIFT)) {
    throw new FivemMcpError(
      'SCALE_MISMATCH',
      `the image is ${image.width}x${image.height} but the NUI viewport is ${vp.iw}x${vp.ih} (different aspect ratio): take a new screenshot or pass the right imageWidth and imageHeight`,
    );
  }
}

/** Screenshot pixels to CSS pixels of the root page: css = px * innerWidth / imageWidth. */
export function imageToCss(x: number, y: number, image: { width: number; height: number }, vp: Viewport): { x: number; y: number } {
  return { x: (x * vp.iw) / image.width, y: (y * vp.ih) / image.height };
}

/** CSS pixels of the root page to screenshot pixels: image = css * imageWidth / innerWidth. */
export function cssToImage(x: number, y: number, image: { width: number; height: number }, vp: Viewport): { x: number; y: number } {
  return { x: Math.round((x * image.width) / vp.iw), y: Math.round((y * image.height) / vp.ih) };
}
