import { createServer, type IncomingMessage, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeClient } from '../src/bridge.js';
import { BridgeError } from '../src/errors.js';

const TOKEN = 'test-token-123';
const RESOURCE = 'mcp_bridge';

interface Recorded {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

type Handler = (req: IncomingMessage, res: ServerResponse, body: string, index: number) => void | Promise<void>;

interface FakeServer {
  port: number;
  requests: Recorded[];
  close(): Promise<void>;
}

const open: FakeServer[] = [];

/** node:http fake bridge on 127.0.0.1 with a random port. */
async function startFake(handler: Handler): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const index = requests.length;
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      void Promise.resolve(handler(req, res, body, index));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const fake: FakeServer = {
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  open.push(fake);
  return fake;
}

afterEach(async () => {
  while (open.length > 0) await open.pop()!.close();
});

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** Mimics the bridge gatekeeping: token check first, then the route table. */
function bridgeLike(routes: Record<string, (body: string) => { status: number; body: unknown }>): Handler {
  return (req, res, body) => {
    if (req.headers['x-mcp-token'] !== TOKEN) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    const path = ((req.url ?? '').split('?')[0] ?? '').replace(`/${RESOURCE}`, '');
    const route = routes[`${req.method} ${path}`];
    if (!route) return sendJson(res, 404, { ok: false, error: 'not_found' });
    const out = route(body);
    sendJson(res, out.status, out.body);
  };
}

function client(port: number, overrides: Partial<{ token: string; timeoutMs: number; fetchImpl: typeof fetch }> = {}): BridgeClient {
  return new BridgeClient({
    host: '127.0.0.1',
    port,
    resourceName: RESOURCE,
    token: TOKEN,
    timeoutMs: 2000,
    ...overrides,
  });
}

async function expectBridgeError(p: Promise<unknown>): Promise<BridgeError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof BridgeError) return e;
    throw e;
  }
  throw new Error('expected a BridgeError rejection');
}

/** A port with nothing listening: bind, read the port, close. */
async function closedPort(): Promise<number> {
  const fake = await startFake(() => undefined);
  const port = fake.port;
  await fake.close();
  open.pop();
  return port;
}

describe('BridgeClient: configuration', () => {
  it('builds baseUrl from host, port and resource name', () => {
    expect(client(30120).baseUrl).toBe(`http://127.0.0.1:30120/${RESOURCE}`);
  });

  it('throws NOT_CONFIGURED for every call when no token is set, without sending anything', async () => {
    const fake = await startFake(bridgeLike({ 'GET /ping': () => ({ status: 200, body: { ok: true } }) }));
    const c = client(fake.port, { token: '' });
    const errors = await Promise.all([
      expectBridgeError(c.ping()),
      expectBridgeError(c.events()),
      expectBridgeError(c.exec({ side: 'server', code: 'return 1' })),
      expectBridgeError(c.readSince(undefined)),
    ]);
    for (const e of errors) {
      expect(e.code).toBe('NOT_CONFIGURED');
      expect(e.message).toBe('MCP_BRIDGE_TOKEN not set');
    }
    expect(fake.requests).toHaveLength(0);
  });
});

describe('BridgeClient: headers', () => {
  it('sends X-MCP-Token and Accept on GET, and Content-Type on POST', async () => {
    const fake = await startFake(
      bridgeLike({
        'GET /ping': () => ({ status: 200, body: { ok: true, bridge: RESOURCE, version: 1, serverTime: 1, players: [] } }),
        'POST /player': () => ({ status: 200, body: { ok: true, action: 'jobs', data: [] } }),
      }),
    );
    const c = client(fake.port);
    await c.ping();
    await c.player({ action: 'jobs' });
    const [get, post] = fake.requests;
    expect(get!.headers['x-mcp-token']).toBe(TOKEN);
    expect(get!.headers.accept).toBe('application/json');
    expect(get!.headers['content-type']).toBeUndefined();
    expect(post!.headers['x-mcp-token']).toBe(TOKEN);
    expect(post!.headers['content-type']).toBe('application/json');
    expect(JSON.parse(post!.body)).toEqual({ action: 'jobs' });
  });
});

describe('BridgeClient: success paths', () => {
  it('ping', async () => {
    const fake = await startFake(
      bridgeLike({
        'GET /ping': () => ({
          status: 200,
          body: { ok: true, bridge: RESOURCE, version: 1, serverTime: 1700, players: [{ id: 1, name: 'A' }] },
        }),
      }),
    );
    const r = await client(fake.port).ping();
    expect(r).toMatchObject({ ok: true, version: 1, players: [{ id: 1, name: 'A' }] });
  });

  it('exec posts the request body and returns results', async () => {
    const fake = await startFake(
      bridgeLike({
        'POST /exec': (body) => ({
          status: 200,
          body: { ok: true, side: 'server', results: [JSON.parse(body).code.length], prints: ['hi'], durationMs: 3 },
        }),
      }),
    );
    const r = await client(fake.port).exec({ side: 'server', code: 'return 42', timeoutMs: 1000 });
    expect(r).toMatchObject({ side: 'server', results: [9], prints: ['hi'] });
    expect(JSON.parse(fake.requests[0]!.body)).toEqual({ side: 'server', code: 'return 42', timeoutMs: 1000 });
  });

  it('events passes since and limit in the query string, and omits them when undefined', async () => {
    const fake = await startFake(
      bridgeLike({ 'GET /events': () => ({ status: 200, body: { ok: true, events: [], next: 1, dropped: 0 } }) }),
    );
    const c = client(fake.port);
    await c.events(7, 50);
    await c.events();
    expect(fake.requests[0]!.url).toBe(`/${RESOURCE}/events?since=7&limit=50`);
    expect(fake.requests[1]!.url).toBe(`/${RESOURCE}/events`);
  });

  it('resources, test, screenshot, player and command', async () => {
    const fake = await startFake(
      bridgeLike({
        'GET /resources': () => ({ status: 200, body: { ok: true, resources: [{ name: 'a', state: 'started' }] } }),
        'POST /test': () => ({ status: 200, body: { ok: true, resource: 'a', status: 'PASS', passed: 1, failed: 0, results: [] } }),
        'POST /screenshot': () => ({ status: 200, body: { ok: true, player: 1, mimeType: 'image/jpeg', base64: 'QQ==' } }),
        'POST /player': () => ({ status: 200, body: { ok: true, action: 'get', framework: 'qb', inventory: 'qb-inventory', data: { source: 1, ids: { charId: 'X' } } } }),
        'POST /command': () => ({ status: 200, body: { ok: true, output: ['line'] } }),
      }),
    );
    const c = client(fake.port);
    expect((await c.resources()).resources[0]).toMatchObject({ name: 'a', state: 'started' });
    expect(await c.test({ resource: 'a', side: 'both' })).toMatchObject({ status: 'PASS' });
    expect(await c.screenshot({ player: 1, quality: 0.5 })).toMatchObject({ base64: 'QQ==' });
    expect(await c.player({ action: 'get', player: 1 })).toMatchObject({ framework: 'qb', data: { ids: { charId: 'X' } } });
    expect(await c.command({ command: 'status' })).toMatchObject({ output: ['line'] });
    expect(JSON.parse(fake.requests[2]!.body)).toEqual({ player: 1, quality: 0.5 });
  });
});

describe('BridgeClient: error mapping', () => {
  it('lua_error arrives as HTTP 200 ok:false and maps to REMOTE', async () => {
    const fake = await startFake(
      bridgeLike({
        'POST /exec': () => ({ status: 200, body: { ok: false, error: 'lua_error', message: 'boom' } }),
      }),
    );
    const e = await expectBridgeError(client(fake.port).exec({ side: 'server', code: 'error("boom")' }));
    expect(e.code).toBe('REMOTE');
    expect(e.remoteCode).toBe('lua_error');
    expect(e.httpStatus).toBe(200);
    expect(e.message).toBe('boom');
  });

  it('compile_error arrives as HTTP 400 and maps to REMOTE', async () => {
    const fake = await startFake(
      bridgeLike({ 'POST /exec': () => ({ status: 400, body: { ok: false, error: 'compile_error', message: 'syntax' } }) }),
    );
    const e = await expectBridgeError(client(fake.port).exec({ side: 'server', code: 'x x' }));
    expect(e).toMatchObject({ code: 'REMOTE', remoteCode: 'compile_error', httpStatus: 400 });
  });

  it('503 bridge_disabled (token convar unset on the server) maps to REMOTE', async () => {
    const fake = await startFake(
      bridgeLike({
        'GET /ping': () => ({ status: 503, body: { ok: false, error: 'bridge_disabled', message: 'set mcp_bridge_token in server.cfg' } }),
      }),
    );
    const e = await expectBridgeError(client(fake.port).ping());
    expect(e).toMatchObject({ code: 'REMOTE', remoteCode: 'bridge_disabled', httpStatus: 503 });
    expect(e.message).toContain('mcp_bridge_token');
  });

  it('a JSON 404 is a remote not_found, not NOT_STARTED', async () => {
    const fake = await startFake(
      bridgeLike({ 'POST /test': () => ({ status: 404, body: { ok: false, error: 'not_found', message: 'no such test' } }) }),
    );
    const e = await expectBridgeError(client(fake.port).test({ resource: 'x', side: 'server' }));
    expect(e).toMatchObject({ code: 'REMOTE', remoteCode: 'not_found', httpStatus: 404 });
  });

  it('a plain-text 404 (FXServer, resource not started) maps to NOT_STARTED', async () => {
    const fake = await startFake((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    });
    const e = await expectBridgeError(client(fake.port).ping());
    expect(e.code).toBe('NOT_STARTED');
    expect(e.message).toBe(`resource ${RESOURCE} not started (HTTP 404 from FXServer)`);
  });

  it('wrong token gives UNAUTHORIZED and never echoes the token', async () => {
    const fake = await startFake(bridgeLike({ 'GET /ping': () => ({ status: 200, body: { ok: true } }) }));
    const e = await expectBridgeError(client(fake.port, { token: 'wrong-token-xyz' }).ping());
    expect(e.code).toBe('UNAUTHORIZED');
    expect(e.httpStatus).toBe(401);
    expect(e.message).not.toContain('wrong-token-xyz');
    expect(JSON.stringify(e)).not.toContain('wrong-token-xyz');
  });

  it('403 gives FORBIDDEN', async () => {
    const fake = await startFake((_req, res) => sendJson(res, 403, { ok: false, error: 'forbidden' }));
    const e = await expectBridgeError(client(fake.port).ping());
    expect(e).toMatchObject({ code: 'FORBIDDEN', httpStatus: 403 });
  });

  it('a non-JSON 200 body gives BAD_RESPONSE', async () => {
    const fake = await startFake((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>oops</html>');
    });
    const e = await expectBridgeError(client(fake.port).ping());
    expect(e.code).toBe('BAD_RESPONSE');
  });

  it('a JSON body without ok gives BAD_RESPONSE', async () => {
    const fake = await startFake(bridgeLike({ 'GET /ping': () => ({ status: 200, body: { bridge: 'x' } }) }));
    const e = await expectBridgeError(client(fake.port).ping());
    expect(e.code).toBe('BAD_RESPONSE');
  });

  it('a 500 with a non-JSON body gives BAD_RESPONSE', async () => {
    const fake = await startFake((_req, res) => {
      res.writeHead(500);
      res.end('crash');
    });
    const e = await expectBridgeError(client(fake.port).player({ action: 'jobs' }));
    expect(e).toMatchObject({ code: 'BAD_RESPONSE', httpStatus: 500 });
  });

  it('a slow server gives TIMEOUT using the client timeout', async () => {
    const fake = await startFake((_req, res) => {
      setTimeout(() => sendJson(res, 200, { ok: true }), 1500).unref();
    });
    const started = Date.now();
    const e = await expectBridgeError(client(fake.port, { timeoutMs: 150 }).ping());
    expect(e.code).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(1400);
  });

  it('exec HTTP timeout is the bridge timeoutMs plus the 2 s pad', async () => {
    // Fake fetch: signals a timeout the way AbortSignal.timeout does, and checks the signal is passed.
    const fetchImpl = ((_url: unknown, init?: RequestInit) => {
      expect(init?.signal).toBeDefined();
      return Promise.reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    }) as typeof fetch;
    const e = await expectBridgeError(client(1, { fetchImpl }).exec({ side: 'server', code: 'x', timeoutMs: 100 }));
    expect(e.code).toBe('TIMEOUT');
    expect(e.message).toContain('2100 ms');
  });

  it('a refused connection gives UNREACHABLE', async () => {
    const port = await closedPort();
    const e = await expectBridgeError(client(port).ping());
    expect(e.code).toBe('UNREACHABLE');
    expect(e.message).toContain(`127.0.0.1:${port}`);
  });

  it('a 429 is retried once and then succeeds', async () => {
    const fake = await startFake((req, res, _body, index) => {
      if (index === 0) {
        res.writeHead(429, { 'Retry-After': '0' });
        res.end();
        return;
      }
      sendJson(res, 200, { ok: true, bridge: RESOURCE, version: 1, serverTime: 1, players: [] });
    });
    const r = await client(fake.port).ping();
    expect(r.ok).toBe(true);
    expect(fake.requests).toHaveLength(2);
  });

  it('a 429 that repeats gives REMOTE rate_limited after one retry', async () => {
    const fake = await startFake((_req, res) => {
      res.writeHead(429, { 'Retry-After': '0' });
      res.end();
    });
    const e = await expectBridgeError(client(fake.port).ping());
    expect(e).toMatchObject({ code: 'REMOTE', remoteCode: 'rate_limited', httpStatus: 429 });
    expect(fake.requests).toHaveLength(2);
  });
});

describe('BridgeClient: readSince', () => {
  const sample = {
    ok: true,
    events: [
      { seq: 5, ts: 1000, kind: 'console', channel: 'resources', level: 'info', text: '^2Started^7 x' },
      { seq: 6, ts: 1000, kind: 'resource', resource: 'qb-core', level: 'error', text: 'SCRIPT ERROR: boom' },
      { seq: 7, ts: 1000, kind: 'exec', level: 'warn', text: 'careful' },
    ],
    next: 8,
    dropped: 0,
  };

  it('maps BridgeEvent to LogEvent with source bridge and color codes stripped', async () => {
    const fake = await startFake(bridgeLike({ 'GET /events': () => ({ status: 200, body: sample }) }));
    const r = await client(fake.port).readSince(5);
    expect(r.next).toBe(8);
    expect(r.hasMore).toBe(false);
    expect(r.skipped).toBeUndefined();
    expect(r.events[0]).toEqual({ source: 'bridge', seq: 5, ts: 1000, channel: 'resources', level: 'info', text: 'Started x' });
    expect(r.events[1]).toMatchObject({ resource: 'qb-core', level: 'error', seq: 6 });
    expect(fake.requests[0]!.url).toContain('since=5');
  });

  it('applies minLevel and grep filters after mapping', async () => {
    const fake = await startFake(bridgeLike({ 'GET /events': () => ({ status: 200, body: sample }) }));
    const r = await client(fake.port).readSince(5, { minLevel: 'warn' });
    expect(r.events.map((e) => e.seq)).toEqual([6, 7]);
    const g = await client(fake.port).readSince(5, { grep: 'CAREFUL' });
    expect(g.events.map((e) => e.seq)).toEqual([7]);
  });

  it('reports dropped events as skipped and hasMore when a full page came back', async () => {
    const fake = await startFake(
      bridgeLike({
        'GET /events': () => ({
          status: 200,
          body: { ok: true, events: [{ seq: 10, ts: 1, kind: 'console', level: 'info', text: 'a' }], next: 11, dropped: 4 },
        }),
      }),
    );
    const r = await client(fake.port).readSince(6, { limit: 1 });
    expect(r.skipped).toBe(4);
    expect(r.hasMore).toBe(true);
    expect(r.next).toBe(11);
    expect(fake.requests[0]!.url).toContain('limit=1');
  });

  it('an undefined cursor reads the tail and is never hasMore', async () => {
    const fake = await startFake(bridgeLike({ 'GET /events': () => ({ status: 200, body: sample }) }));
    const r = await client(fake.port).readSince(undefined, { limit: 3 });
    expect(r.events).toHaveLength(3);
    expect(r.hasMore).toBe(false);
    expect(fake.requests[0]!.url).not.toContain('since=');
  });

  it('propagates UNREACHABLE when the server is down', async () => {
    const port = await closedPort();
    const e = await expectBridgeError(client(port).readSince(1));
    expect(e.code).toBe('UNREACHABLE');
  });
});
