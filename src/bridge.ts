// HTTP client for the mcp_bridge resource (contract documented in types.ts).
import { request as httpRequest } from 'node:http';
import { networkInterfaces } from 'node:os';
import { BridgeError } from './errors.js';
import type {
  BridgeClientOptions,
  BridgeCanaryRequest,
  BridgeCanaryResponse,
  BridgeCommandRequest,
  BridgeCommandResponse,
  BridgeEvent,
  BridgeEventsResponse,
  BridgeFlushMarkRequest,
  BridgeFlushMarkResponse,
  BridgeExecRequest,
  BridgeExecResponse,
  BridgeInputRequest,
  BridgeInputResponse,
  BridgeOk,
  BridgePingResponse,
  BridgePlayerRequest,
  BridgePlayerResponse,
  BridgeResourcesResponse,
  BridgeScreenshotRequest,
  BridgeScreenshotResponse,
  BridgeTestRequest,
  BridgeTestResponse,
  BridgeWorldRequest,
  BridgeWorldResponse,
  LogEvent,
  WorldAction,
  ReadOptions,
  ReadResult,
} from './types.js';
import { clampLimit, matchesFilter, sanitizeUntrusted, sleep, stripColorCodes } from './util.js';

const DEFAULT_TIMEOUT_MS = 10000;
/** Bridge-side defaults, used for the HTTP timeout when the request has no timeoutMs. */
const EXEC_DEFAULT_MS = 5000;
const TEST_DEFAULT_MS = 15000;
/** The bridge gives screenshot-basic 15 s. */
const SCREENSHOT_SERVER_MS = 15000;
const COMMAND_DEFAULT_CAPTURE_MS = 500;
/** Extra HTTP time on top of the bridge-side timeout for exec, test and screenshot. */
const TIMEOUT_PAD_MS = 2000;
/** Default hold of POST /input, and the HTTP time added on top of it (the bridge waits holdMs + 3000 for the client). */
const INPUT_DEFAULT_HOLD_MS = 100;
const INPUT_TIMEOUT_PAD_MS = 5000;
/** Time the bridge waits for the game per world action, in ms (kept in step with WORLD_TIMEOUT in server/main.lua). */
const WORLD_BRIDGE_MS: Record<WorldAction, number> = {
  teleport: 30000,
  waypoint: 3000,
  look: 4000,
  list: 4000,
  spawn: 8000,
  delete: 4000,
  targetOpen: 4000,
  targetRelease: 3000,
  probe: 3000,
};
const WORLD_TIMEOUT_PAD_MS = 5000;

/** HTTP timeout of POST /world: the bridge wait plus 5 s. targetOpen adds its own waitMs (default 1500). */
export function WORLD_HTTP_MS(action: WorldAction, waitMs?: number): number {
  return WORLD_BRIDGE_MS[action] + (action === 'targetOpen' ? (waitMs ?? 1500) : 0) + WORLD_TIMEOUT_PAD_MS;
}

/** Wait before the single retry after HTTP 429, when Retry-After is missing or unusable. */
const RATE_LIMIT_DEFAULT_WAIT_MS = 500;
const RATE_LIMIT_MAX_WAIT_MS = 3000;

interface RawResponse {
  status: number;
  text: string;
  retryAfter: string | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseJson(text: string): unknown {
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Non-internal interface addresses of this machine for the X-MCP-Local-Addrs header: the bridge uses them to tell
 * players on this machine from players elsewhere. At most 32, each at most 45 characters, IPv6 zone ids removed.
 */
export function localAddresses(): string[] {
  const out: string[] = [];
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list ?? []) {
        if (a.internal) continue;
        const addr = a.address.replace(/%.*$/, '');
        if (addr.length === 0 || addr.length > 45 || out.includes(addr)) continue;
        out.push(addr);
        if (out.length >= 32) return out;
      }
    }
  } catch {
    // no interface info: the header is simply empty
  }
  return out;
}

/** Largest bridge reply read into memory (a screenshot is at most ~12 MB of base64). */
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/**
 * Minimal fetch over node:http for the bridge. Node's built-in fetch adds `Sec-Fetch-Mode: cors`, which the bridge
 * treats as a browser request and refuses. This sends only the headers it is given (plus Host, Content-Length and
 * Connection), never follows redirects and supports what BridgeClient uses: status, text() and headers.get().
 */
export const plainHttpFetch = ((input: string | URL, init: RequestInit = {}): Promise<Response> => {
  return new Promise<Response>((resolve, reject) => {
    const url = new URL(String(input));
    const signal = init.signal ?? undefined;
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) headers[k] = v;
    const body = typeof init.body === 'string' ? init.body : undefined;
    if (body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(body));
    const req = httpRequest(
      {
        host: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || 80,
        path: `${url.pathname}${url.search}`,
        method: init.method ?? 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy(new Error('bridge response too large'));
            return;
          }
          chunks.push(c);
        });
        res.on('error', (e) => reject(new TypeError('fetch failed', { cause: e })));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') resHeaders.set(k, v);
            else if (Array.isArray(v)) resHeaders.set(k, v.join(', '));
          }
          const status = res.statusCode ?? 0;
          resolve({
            status,
            ok: status >= 200 && status < 300,
            headers: resHeaders,
            text: () => Promise.resolve(text),
            json: () => Promise.resolve(JSON.parse(text) as unknown),
          } as unknown as Response);
        });
      },
    );
    const onAbort = (): void => {
      req.destroy();
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => signal?.removeEventListener('abort', onAbort));
    req.on('error', (e) => reject(new TypeError('fetch failed', { cause: e })));
    if (body !== undefined) req.write(body);
    req.end();
  });
}) as typeof fetch;

/** Extra fields of a bridge error body that explain.ts needs. */
function errorDetails(parsed: Record<string, unknown>): Record<string, unknown> {
  const d: Record<string, unknown> = {};
  for (const k of ['reason', 'retryAfterSec', 'lockReason', 'players', 'untrustedPlayers', 'untrusted']) {
    if (parsed[k] !== undefined) d[k] = parsed[k];
  }
  return d;
}

function errorName(err: unknown): string {
  if (isRecord(err) && typeof err.name === 'string') return err.name;
  return '';
}

/** Node puts the socket-level reason (ECONNREFUSED etc.) on `cause` of the fetch TypeError. */
function errorCauseCode(err: unknown): string | undefined {
  if (!isRecord(err) || !isRecord(err.cause)) return undefined;
  return typeof err.cause.code === 'string' ? err.cause.code : undefined;
}

export function toLogEvent(e: BridgeEvent): LogEvent {
  const ev: LogEvent = { source: 'bridge', seq: e.seq, ts: e.ts, level: e.level, text: stripColorCodes(e.text) };
  if (e.channel !== undefined) ev.channel = e.channel;
  if (e.resource !== undefined) ev.resource = e.resource;
  return ev;
}

/**
 * Stateless client. Every call throws NOT_CONFIGURED without a token, so callers can
 * surface a clear setup message. Retries are limited to one 429 wait inside a call.
 */
export class BridgeClient {
  readonly baseUrl: string;
  private readonly host: string;
  private readonly port: number;
  private readonly resourceName: string;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly localAddrs: (() => string[]) | undefined;
  private addrCache: { at: number; value: string } | undefined;

  constructor(opts: BridgeClientOptions) {
    this.host = opts.host;
    this.port = opts.port;
    this.resourceName = opts.resourceName;
    const token = opts.token?.trim();
    this.token = token ? token : undefined;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? plainHttpFetch;
    this.localAddrs = opts.localAddrs;
    const urlHost = opts.host.includes(':') && !opts.host.startsWith('[') ? `[${opts.host}]` : opts.host;
    this.baseUrl = `http://${urlHost}:${opts.port}/${opts.resourceName}`;
  }

  ping(): Promise<BridgePingResponse> {
    return this.request<BridgePingResponse>('GET', '/ping', undefined, this.timeoutMs);
  }

  exec(req: BridgeExecRequest): Promise<BridgeExecResponse> {
    const ms = (req.timeoutMs ?? EXEC_DEFAULT_MS) + TIMEOUT_PAD_MS;
    return this.request<BridgeExecResponse>('POST', '/exec', req, ms);
  }

  events(since?: number, limit?: number): Promise<BridgeEventsResponse> {
    const query = new URLSearchParams();
    if (since !== undefined) query.set('since', String(since));
    if (limit !== undefined) query.set('limit', String(limit));
    const qs = query.toString();
    return this.request<BridgeEventsResponse>('GET', `/events${qs ? `?${qs}` : ''}`, undefined, this.timeoutMs);
  }

  resources(): Promise<BridgeResourcesResponse> {
    return this.request<BridgeResourcesResponse>('GET', '/resources', undefined, this.timeoutMs);
  }

  test(req: BridgeTestRequest): Promise<BridgeTestResponse> {
    // timeoutMs is per side on the bridge: 'both' runs the server suite, then the client suite.
    const sides = req.side === 'both' ? 2 : 1;
    const ms = (req.timeoutMs ?? TEST_DEFAULT_MS) * sides + TIMEOUT_PAD_MS;
    return this.request<BridgeTestResponse>('POST', '/test', req, ms);
  }

  screenshot(req: BridgeScreenshotRequest = {}): Promise<BridgeScreenshotResponse> {
    return this.request<BridgeScreenshotResponse>('POST', '/screenshot', req, SCREENSHOT_SERVER_MS + TIMEOUT_PAD_MS);
  }

  /** POST /input. The HTTP wait covers the hold plus the bridge's own 3 s wait for the player's game. */
  input(req: BridgeInputRequest): Promise<BridgeInputResponse> {
    const ms = (req.holdMs ?? INPUT_DEFAULT_HOLD_MS) + INPUT_TIMEOUT_PAD_MS;
    return this.request<BridgeInputResponse>('POST', '/input', req, ms);
  }

  /** POST /world: teleport, waypoint, camera aim, entity list and spawn, target key hold. */
  world(req: BridgeWorldRequest): Promise<BridgeWorldResponse> {
    return this.request<BridgeWorldResponse>('POST', '/world', req, WORLD_HTTP_MS(req.action, req.waitMs));
  }

  player(req: BridgePlayerRequest): Promise<BridgePlayerResponse> {
    return this.request<BridgePlayerResponse>('POST', '/player', req, this.timeoutMs);
  }

  /** POST /canary: the bridge prints its fixed, marked canary lines (see canary.ts). Dev gate and token apply. */
  canary(req: BridgeCanaryRequest): Promise<BridgeCanaryResponse> {
    // No wait and retry on a 429: a rate limited canary is a final answer (it carries its own retryAfterSec).
    return this.request<BridgeCanaryResponse>('POST', '/canary', req, this.timeoutMs, false);
  }

  /** POST /flushmark: a fixed mark line to stdout and to the node stderr stream (see flushMark.ts). Dev gate and token apply. */
  flushMark(req: BridgeFlushMarkRequest): Promise<BridgeFlushMarkResponse> {
    // Like the canary, a rate limited mark is a final answer: the restart falls back to the fixed rule.
    return this.request<BridgeFlushMarkResponse>('POST', '/flushmark', req, this.timeoutMs, false);
  }

  command(req: BridgeCommandRequest): Promise<BridgeCommandResponse> {
    // The bridge holds the request open for captureMs, so the HTTP timeout must outlast it.
    const capture = req.captureMs ?? COMMAND_DEFAULT_CAPTURE_MS;
    const ms = Math.max(this.timeoutMs, capture + TIMEOUT_PAD_MS);
    return this.request<BridgeCommandResponse>('POST', '/command', req, ms);
  }

  /**
   * Reads bridge events with seq >= seq (undefined or 0 gives the last `limit` events).
   * Unreachable or unauthorized bridges throw; the caller decides how to report that.
   */
  async readSince(seq: number | undefined, opts?: ReadOptions): Promise<ReadResult<number>> {
    const limit = clampLimit(opts?.limit);
    const res = await this.events(seq, limit);
    const events: LogEvent[] = [];
    for (const e of res.events) {
      const ev = toLogEvent(e);
      if (matchesFilter(ev, opts)) events.push(ev);
    }
    // A full page with a non-zero `since` may mean more events are waiting on the bridge.
    const hasMore = seq !== undefined && seq > 0 && res.events.length >= limit;
    const result: ReadResult<number> = { events, next: res.next, hasMore };
    if (res.dropped > 0) result.skipped = res.dropped;
    return result;
  }

  private async request<T extends BridgeOk>(
    method: 'GET' | 'POST',
    route: string,
    body: unknown,
    timeoutMs: number,
    retry429 = true,
  ): Promise<T> {
    const token = this.token;
    if (token === undefined) throw new BridgeError('NOT_CONFIGURED', 'MCP_BRIDGE_TOKEN not set');

    let raw = await this.send(method, route, body, timeoutMs, token);
    if (raw.status === 429 && retry429) {
      // A "too_many_failures" lock lasts a minute: waiting a few seconds would not help.
      const reply = parseJson(raw.text);
      if (!(isRecord(reply) && reply.error === 'too_many_failures')) {
        await sleep(retryWaitMs(raw.retryAfter));
        raw = await this.send(method, route, body, timeoutMs, token);
      }
    }
    return this.interpret<T>(raw, route);
  }

  private async send(
    method: 'GET' | 'POST',
    route: string,
    body: unknown,
    timeoutMs: number,
    token: string,
  ): Promise<RawResponse> {
    // Never send Origin, Sec-Fetch-*, Forwarded or X-Forwarded-*: the bridge refuses requests that look proxied or browser-made.
    const headers: Record<string, string> = {
      'X-MCP-Token': token,
      'X-MCP-Local-Addrs': this.localAddrsHeader(),
      Accept: 'application/json',
    };
    let payload: string | undefined;
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body ?? {});
    }
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${route}`, {
        method,
        headers,
        body: payload,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      return { status: res.status, text, retryAfter: res.headers.get('retry-after') };
    } catch (err) {
      throw this.transportError(err, timeoutMs);
    }
  }

  private localAddrsHeader(): string {
    const now = Date.now();
    if (this.addrCache && now - this.addrCache.at < 30000) return this.addrCache.value;
    const value = (this.localAddrs ? this.localAddrs() : localAddresses()).slice(0, 32).filter((a) => a.length <= 45).join(',');
    this.addrCache = { at: now, value };
    return value;
  }

  private transportError(err: unknown, timeoutMs: number): BridgeError {
    const name = errorName(err);
    if (name === 'TimeoutError' || name === 'AbortError') {
      return new BridgeError('TIMEOUT', `bridge request timed out after ${timeoutMs} ms`);
    }
    const code = errorCauseCode(err);
    const suffix = code ? ` (${code})` : '';
    return new BridgeError('UNREACHABLE', `FXServer not reachable at ${this.host}:${this.port}${suffix}`);
  }

  private interpret<T extends BridgeOk>(raw: RawResponse, route: string): T {
    const { status } = raw;
    const parsed = parseJson(raw.text);

    const remote = isRecord(parsed) && parsed.ok !== true && typeof parsed.error === 'string' ? parsed.error : undefined;
    const bodyMessage = isRecord(parsed) && typeof parsed.message === 'string' ? parsed.message : undefined;
    if (status === 429) {
      const code = remote ?? 'rate_limited';
      throw new BridgeError('REMOTE', bodyMessage ?? 'bridge rate limited (HTTP 429); wait a moment and retry', {
        remoteCode: code,
        httpStatus: 429,
        details: isRecord(parsed) ? errorDetails(parsed) : undefined,
      });
    }
    if (status === 401) {
      throw new BridgeError(
        'UNAUTHORIZED',
        'bridge rejected the token (HTTP 401); MCP_BRIDGE_TOKEN must match mcp_bridge_token in server.cfg',
        { httpStatus: 401 },
      );
    }
    if (status === 403 && remote !== undefined && remote !== 'forbidden') {
      throw new BridgeError('REMOTE', bodyMessage ?? remote, {
        remoteCode: remote,
        httpStatus: 403,
        details: isRecord(parsed) ? errorDetails(parsed) : undefined,
      });
    }
    if (status === 403) {
      throw new BridgeError('FORBIDDEN', 'bridge refused the request (HTTP 403)', {
        remoteCode: 'forbidden',
        httpStatus: 403,
        details: isRecord(parsed) ? errorDetails(parsed) : undefined,
      });
    }
    // FXServer answers 404 with a plain body when the resource is not started.
    if (status === 404 && !isRecord(parsed)) {
      throw new BridgeError('NOT_STARTED', `resource ${this.resourceName} not started (HTTP 404 from FXServer)`, {
        httpStatus: 404,
      });
    }
    if (isRecord(parsed) && (parsed.ok === false || status === 404) && parsed.ok !== true) {
      const remoteCode = typeof parsed.error === 'string' ? parsed.error : status === 404 ? 'not_found' : 'internal';
      const message = sanitizeUntrusted(typeof parsed.message === 'string' ? parsed.message : remoteCode, 1000);
      throw new BridgeError('REMOTE', message, { remoteCode, httpStatus: status, details: errorDetails(parsed) });
    }
    if (isRecord(parsed) && parsed.ok === true) return parsed as unknown as T;

    throw new BridgeError('BAD_RESPONSE', `unexpected bridge response for ${route} (HTTP ${status})`, {
      httpStatus: status,
    });
  }
}

function retryWaitMs(retryAfter: string | null): number {
  if (retryAfter === null) return RATE_LIMIT_DEFAULT_WAIT_MS;
  const seconds = Number(retryAfter.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return RATE_LIMIT_DEFAULT_WAIT_MS;
  return Math.min(seconds * 1000, RATE_LIMIT_MAX_WAIT_MS);
}
