// Server JS flush barrier (S5): the mark lines, the watch decision table, the bridge route text and restart_and_verify with
// a mock server. The barrier is off without a validation record, and a result never says barrier unless a live mark was
// confirmed by both of its copies in fxserver.log.
import dgram from 'node:dgram';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createContext, disposeContext } from '../src/context.js';
import type { AppContext } from '../src/context.js';
import { DevconClient } from '../src/devcon.js';
import type { HubEvent } from '../src/events.js';
import { acceptedFlushCopy, FLUSH_NOTE, flushBarrierState, flushLine, isFlushMark, newFlushNonce, parseFlushMark, recordProblem } from '../src/flushMark.js';
import type { FlushRecord } from '../src/flushMark.js';
import { concerns, restartAndVerify } from '../src/restart.js';
import { RestartWatch } from '../src/restartWatch.js';
import type { WatchConfig } from '../src/restartWatch.js';
import { renderRestart } from '../src/tools/restartRender.js';
import type { BridgeEvent, Config } from '../src/types.js';

const H = Buffer.from([0xff, 0xff, 0xff, 0xff]);
const root = join(import.meta.dirname, '..', 'resource', 'mcp_bridge');

let seq = 0;
const ev = (text: string, over: Partial<HubEvent> = {}): HubEvent => ({ source: 'server', seq: ++seq, ts: 1, level: 'info', text, via: 'fxserver.log', ...over });
const life = (text: string): HubEvent => ev(text, { source: 'bridge', via: 'bridge', channel: 'resources', resource: 'jsres' });
const bridgeLine = (text: string): HubEvent => ev(text, { source: 'bridge', via: 'bridge', channel: 'script:jsres', resource: 'jsres' });
const stderrCopy = (nonce: string): HubEvent => ev(flushLine(nonce, 'stderr'), { channel: 'STDERR' });
const stdoutCopy = (nonce: string): HubEvent => ev(flushLine(nonce, 'stdout'), { channel: 'script:mcp_bridge', resource: 'mcp_bridge' });
const idle = { hasMore: false, bridgeLive: true, anyServerChannel: true, flooded: false };

function watch(over: Partial<WatchConfig> = {}): RestartWatch {
  return new RestartWatch({
    resource: 'jsres',
    t0: 0,
    timeoutMs: 20000,
    settleMs: 6000,
    fast: true,
    minWatchMs: 11000,
    barrier: true,
    isMine: (e) => concerns(e, 'jsres'),
    ...over,
  });
}

describe('flush mark lines', () => {
  it('a mark line is exactly the fixed text with a 16 hex nonce', () => {
    const n = newFlushNonce();
    expect(n).toMatch(/^[0-9a-f]{16}$/);
    expect(parseFlushMark({ text: flushLine(n, 'stderr') })).toEqual({ nonce: n, stream: 'stderr' });
    expect(parseFlushMark({ text: flushLine(n, 'stdout') })).toEqual({ nonce: n, stream: 'stdout' });
    // Text before or after, a short nonce, upper case and another stream name are not marks.
    expect(isFlushMark({ text: `x ${flushLine(n, 'stderr')}` })).toBe(false);
    expect(isFlushMark({ text: `${flushLine(n, 'stderr')} extra` })).toBe(false);
    expect(isFlushMark({ text: `MCP-FLUSH abcdef stderr (${FLUSH_NOTE})` })).toBe(false);
    expect(isFlushMark({ text: flushLine(n.toUpperCase(), 'stderr') })).toBe(false);
    expect(isFlushMark({ text: `MCP-FLUSH ${n} stdin (${FLUSH_NOTE})` })).toBe(false);
  });

  it('only a copy of a nonce this process issued, from the right stream and place, is accepted', () => {
    const n = newFlushNonce();
    expect(acceptedFlushCopy(stderrCopy(n), 'mcp_bridge')?.stream).toBe('stderr');
    expect(acceptedFlushCopy(stdoutCopy(n), 'mcp_bridge')?.stream).toBe('stdout');
    // The stderr text on a normal channel, the stdout text on STDERR or from another resource, a bridge copy and a foreign nonce.
    expect(acceptedFlushCopy(ev(flushLine(n, 'stderr'), { channel: 'script:evil', resource: 'evil' }), 'mcp_bridge')).toBeUndefined();
    expect(acceptedFlushCopy(ev(flushLine(n, 'stdout'), { channel: 'STDERR' }), 'mcp_bridge')).toBeUndefined();
    expect(acceptedFlushCopy(ev(flushLine(n, 'stdout'), { channel: 'script:evil', resource: 'evil' }), 'mcp_bridge')).toBeUndefined();
    expect(acceptedFlushCopy({ ...stdoutCopy(n), via: 'bridge' }, 'mcp_bridge')).toBeUndefined();
    expect(acceptedFlushCopy(stderrCopy('0123456789abcdef'), 'mcp_bridge')).toBeUndefined();
  });

  it('the record must pass, cover this build and this log file', () => {
    const rec: FlushRecord = { schema: 1, passed: true, trials: 30, failures: 0, fxserver: 'FXServer-x v1', layer: 'txadmin', logPath: 'C:\\a\\fxserver.log', validatedAt: 'now' };
    expect(recordProblem(rec, 'FXServer-x v1', 'c:/a/fxserver.log')).toBeUndefined();
    expect(recordProblem(rec, 'FXServer-x v2', 'c:/a/fxserver.log')).toMatch(/another FXServer build/);
    expect(recordProblem(rec, undefined, 'c:/a/fxserver.log')).toMatch(/could not be read/);
    expect(recordProblem(rec, 'FXServer-x v1', 'c:/b/fxserver.log')).toMatch(/another fxserver.log/);
    expect(recordProblem({ ...rec, failures: 1 }, 'FXServer-x v1', 'c:/a/fxserver.log')).toMatch(/did not pass/);
    expect(recordProblem({ ...rec, passed: false }, 'FXServer-x v1', 'c:/a/fxserver.log')).toMatch(/did not pass/);
    expect(recordProblem({ ...rec, trials: 29 }, 'FXServer-x v1', 'c:/a/fxserver.log')).toMatch(/fewer than 30/);
    expect(recordProblem({ ...rec, layer: 'plain' }, 'FXServer-x v1', 'c:/a/fxserver.log')).toMatch(/txAdmin/);
    expect(recordProblem(null, 'FXServer-x v1', 'c:/a/fxserver.log')).toMatch(/not readable/);
  });
});

describe('RestartWatch flush barrier decision table', () => {
  /** A watch whose start came at 1000 and that has seen nothing since. */
  function started(over: Partial<WatchConfig> = {}): RestartWatch {
    const w = watch(over);
    w.feed([life('Starting resource jsres'), life('Started resource jsres')], 1000);
    return w;
  }

  it('sends a mark when the quiet period is over before the fixed minimum, and stops when both copies are in', () => {
    const w = started();
    expect(w.check(4999, idle)).toEqual({});
    // Fast window, tentative off: quiet 4 s after the start.
    expect(w.check(5000, idle)).toEqual({ sendMark: true });
    const n = newFlushNonce();
    w.markSent(n, 5000);
    expect(w.check(5100, idle)).toEqual({});
    w.feedRead([stderrCopy(n)], 'mcp_bridge', 6000);
    expect(w.check(6000, idle)).toEqual({});
    w.feedRead([stdoutCopy(n)], 'mcp_bridge', 6200);
    expect(w.check(6200, idle)).toEqual({ stop: 'barrier' });
    expect(w.barrierConfirmedAt).toBe(6200);
  });

  it('review: a live line read in the same millisecond as the mark was sent makes it stale too', () => {
    const w = started();
    const n = newFlushNonce();
    w.markSent(n, 5000);
    w.feedRead([bridgeLine('same ms')], 'mcp_bridge', 5000);
    w.feedRead([stderrCopy(n), stdoutCopy(n)], 'mcp_bridge', 5400);
    expect(w.check(5400, idle)).toEqual({});
    expect(w.marksStale).toBe(1);
  });

  it('the stdout copy alone, or a copy of another nonce, does not stop it', () => {
    const w = started();
    const n = newFlushNonce();
    w.markSent(n, 5000);
    w.feedRead([stdoutCopy(n), stderrCopy(newFlushNonce())], 'mcp_bridge', 6000);
    expect(w.check(6000, idle)).toEqual({});
  });

  it('without both copies the fixed minimum ends the window as before, labelled quiet, never barrier', () => {
    const w = started();
    w.markSent(newFlushNonce(), 5000);
    expect(w.check(11999, idle)).toEqual({});
    expect(w.check(12000, idle)).toEqual({ stop: 'quiet' });
  });

  it('a live line after the mark makes it stale: its copies no longer count and a new mark is asked for', () => {
    const w = started();
    const n = newFlushNonce();
    w.markSent(n, 5000);
    w.feedRead([bridgeLine('still working')], 'mcp_bridge', 5300);
    w.feedRead([stderrCopy(n), stdoutCopy(n)], 'mcp_bridge', 5400);
    // Quiet restarts at 5300, so 9300. The old mark is gone.
    expect(w.check(9299, idle)).toEqual({});
    expect(w.check(9300, idle)).toEqual({ sendMark: true });
    expect(w.marksStale).toBe(1);
    const n2 = newFlushNonce();
    w.markSent(n2, 9300);
    w.feedRead([stderrCopy(n2), stdoutCopy(n2)], 'mcp_bridge', 9500);
    expect(w.check(9500, idle)).toEqual({ stop: 'barrier' });
  });

  it('a warning in the file that comes before the STDERR copy does not make the mark stale, one after it does', () => {
    const w = started();
    const n = newFlushNonce();
    w.markSent(n, 5000);
    const warn = ev('(node:1) [DEP0005] DeprecationWarning: Buffer() is deprecated.', { channel: 'STDERR', level: 'warn' });
    w.feedRead([warn, stderrCopy(n), stdoutCopy(n)], 'mcp_bridge', 6000);
    expect(w.marksStale).toBe(0);
    // lastRelevantAt moved (the warning is a file gap) so the fast quiet restarts, but the mark stays valid.
    expect(w.check(6000 + 4000, idle)).toEqual({ stop: 'barrier' });
    expect(w.marksStale).toBe(0);
    const w2 = started();
    const n2 = newFlushNonce();
    w2.markSent(n2, 5000);
    const warn2 = ev('(node:1) [DEP0005] DeprecationWarning: another', { channel: 'STDERR', level: 'warn' });
    w2.feedRead([stderrCopy(n2), warn2, stdoutCopy(n2)], 'mcp_bridge', 6000);
    w2.check(6000, idle);
    expect(w2.marksStale).toBe(1);
  });

  it('at most three marks, then the fixed rule', () => {
    const w = started({ minWatchMs: 40000 });
    for (let i = 0; i < 3; i++) {
      const t = 5000 + i * 4100;
      expect(w.check(t, idle)).toEqual({ sendMark: true });
      w.markSent(newFlushNonce(), t);
      w.feedRead([bridgeLine('more')], 'mcp_bridge', t + 100);
    }
    expect(w.check(5000 + 3 * 4100 + 100 + 4000, idle)).toEqual({});
    expect(w.marksSent).toBe(3);
  });

  it('a failed mark gives the barrier up and the fixed rule goes on', () => {
    const w = started();
    w.markSent(newFlushNonce(), 5000);
    w.markFailed('the bridge refused the mark');
    expect(w.barrierFailure).toMatch(/refused/);
    expect(w.check(6000, idle)).toEqual({});
    expect(w.check(12000, idle)).toEqual({ stop: 'quiet' });
  });

  it('without the barrier flag nothing changes: no mark, the fixed minimum decides', () => {
    const w = started({ barrier: false });
    expect(w.check(5000, idle)).toEqual({});
    expect(w.check(11999, idle)).toEqual({});
    expect(w.check(12000, idle)).toEqual({ stop: 'quiet' });
  });

  it('a tentative fast window asks for its canary proof before a mark is sent', () => {
    const w = started({ tentative: true });
    expect(w.check(5000, idle)).toEqual({ checkProof: true });
    w.confirmFast();
    expect(w.check(5000, idle)).toEqual({ sendMark: true });
  });

  it('a failed canary proof falls back to the full window and the mark waits for its quiet period', () => {
    const w = started({ tentative: true });
    expect(w.check(5000, idle)).toEqual({ checkProof: true });
    w.downgrade();
    // Full: quiet 6 s from the last extending line (the start at 1000).
    expect(w.check(6999, idle)).toEqual({});
    expect(w.check(7000, idle)).toEqual({ sendMark: true });
  });

  it('an error in the window still ends it early, the barrier does not hide it', () => {
    const w = started();
    w.feed([ev('SCRIPT ERROR: @jsres/a.js:1: boom', { level: 'error', source: 'bridge', via: 'bridge', channel: 'script:jsres', resource: 'jsres', file: '@jsres/a.js', line: 1 })], 1500);
    expect(w.check(2000, idle)).toEqual({ stop: 'early-fail' });
  });
});

describe('bridge route and node part (static)', () => {
  const main = readFileSync(join(root, 'server', 'main.lua'), 'utf8');
  const js = readFileSync(join(root, 'server', 'flush.js'), 'utf8');
  const manifest = readFileSync(join(root, 'fxmanifest.lua'), 'utf8');
  const route = main.slice(main.indexOf("H.POST['/flushmark']"), main.indexOf('-- canary -----'));

  it('the route checks the dev gate first, accepts only 16 lower case hex characters and is rate limited', () => {
    expect(route.indexOf('requireDev(ctx, false)')).toBeGreaterThan(0);
    expect(route.indexOf('requireDev(ctx, false)')).toBeLessThan(route.indexOf('body.nonce'));
    expect(main).toContain("('[0-9a-f]'):rep(16)");
    expect(route).toContain("'bad_request'");
    expect(route).toContain("'rate_limited'");
    expect(route).toContain('FLUSH_MAX_PER_WINDOW');
    expect(main).toContain("'flushmark' }");
  });

  it('the route runs no text of the caller: the nonce goes into a fixed template only', () => {
    expect(route).not.toMatch(/load\(|loadstring|assert\(load|ExecuteCommand|TriggerClientEvent/);
    expect(route).toContain("print(('MCP-FLUSH %s stdout (printed by the MCP server flush check, not a real log line)'):format(nonce))");
    expect(route).toContain('exports[RES]:flushMark(nonce)');
    // Nothing else of the body is read.
    expect(route.match(/body\.\w+/g)).toEqual(['body.nonce']);
  });

  it('flush.js validates the nonce itself, limits itself and writes the fixed stderr line', () => {
    expect(js).toContain('/^[0-9a-f]{16}$/');
    expect(js).toContain('process.stderr.write(`MCP-FLUSH ${nonce} stderr (printed by the MCP server flush check, not a real log line)\\n`)');
    expect(js).toContain("exports('flushMark'");
    expect(js).toContain('MAX_PER_WINDOW');
    expect(js).not.toMatch(/eval\(|new Function|require\(/);
  });

  it('the texts in Lua, JS and the MCP server are the same words', () => {
    const n = '0123456789abcdef';
    expect(flushLine(n, 'stdout')).toBe(`MCP-FLUSH ${n} stdout (${FLUSH_NOTE})`);
    expect(main).toContain(FLUSH_NOTE);
    expect(js).toContain(FLUSH_NOTE);
  });

  it('the manifest loads flush.js as a server script', () => {
    expect(manifest).toContain("'server/flush.js'");
  });
});

// --- restart_and_verify with a mock server ------------------------------------------------------------------------

interface Env {
  dir: string;
  log: string;
  ctx: AppContext;
  events: BridgeEvent[];
  markCalls: string[];
  /** What the mock does when it gets a mark. Default: both copies in fxserver.log after 150 ms. */
  onMark: (nonce: string) => void;
  features: string[];
  /** The mock answers POST /flushmark with this status. */
  markFails: boolean;
  close: () => Promise<void>;
}

const envs: Env[] = [];

function pushBridge(env: Env, kind: BridgeEvent['kind'], text: string, extra: Partial<BridgeEvent> = {}): void {
  const s = (env.events.at(-1)?.seq ?? 0) + 1;
  env.events.push({ seq: s, ts: Date.now(), kind, level: 'info', text, ...extra });
}

const copies = (env: Env, nonce: string, before: string[] = []): void => {
  appendFileSync(env.log, `${[...before, `║              STDERR║ ${flushLine(nonce, 'stderr')}`, `[script:mcp_bridge] ${flushLine(nonce, 'stdout')}`].join('\n')}\n`);
};

async function setup(opts: { record?: Partial<FlushRecord> | false; features?: string[] } = {}): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), 'fdm-flush-'));
  const res = join(dir, 'resources');
  mkdirSync(join(res, '[test]', 'jsres'), { recursive: true });
  writeFileSync(join(res, '[test]', 'jsres', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'trap.js'\n");
  writeFileSync(join(res, '[test]', 'jsres', 'trap.js'), Array.from({ length: 20 }, (_, i) => `// line ${i + 1}`).join('\n'));
  mkdirSync(join(res, '[test]', 'luares'), { recursive: true });
  writeFileSync(join(res, '[test]', 'luares', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'a.lua'\n");
  writeFileSync(join(res, '[test]', 'luares', 'a.lua'), 'local x = 1\n');
  const log = join(dir, 'logs', 'fxserver.log');
  mkdirSync(join(dir, 'logs'));
  writeFileSync(log, '[           resources] Started resource qb-core\n');
  const clientLogs = join(dir, 'client-logs');
  mkdirSync(clientLogs);
  const state = join(dir, 'state');
  mkdirSync(state);
  const env = { dir, log, events: [], markCalls: [], features: opts.features ?? ['bootid', 'flushmark'], markFails: false } as unknown as Env;
  env.onMark = (nonce) => {
    setTimeout(() => copies(env, nonce), 150);
  };

  const httpSrv = http.createServer((req, resp) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const send = (o: unknown): void => {
        resp.writeHead(200, { 'Content-Type': 'application/json' });
        resp.end(JSON.stringify(o));
      };
      if (url.pathname === '/info.json') return send({ server: 'FXServer-test v1' });
      if (url.pathname === '/mcp_bridge/events') {
        const since = Number(url.searchParams.get('since') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 500);
        const all = env.events;
        const nextSeq = (all.at(-1)?.seq ?? 0) + 1;
        const evs = since === 0 ? all.slice(-limit) : all.filter((e) => e.seq >= since).slice(0, limit);
        return send({ ok: true, events: evs, next: evs.length ? evs.at(-1)!.seq + 1 : since > 0 ? since : nextSeq, dropped: 0 });
      }
      if (url.pathname === '/mcp_bridge/ping') {
        return send({ ok: true, bridge: 'mcp_bridge', version: 2, serverTime: Date.now(), players: [], features: env.features, bootId: 'boot-1', eventSeq: (env.events.at(-1)?.seq ?? 0) + 1 });
      }
      if (url.pathname === '/mcp_bridge/resources') return send({ ok: true, resources: [{ name: 'jsres', state: 'started', path: '' }] });
      if (url.pathname === '/mcp_bridge/flushmark') {
        const nonce = (JSON.parse(body) as { nonce: string }).nonce;
        env.markCalls.push(nonce);
        if (env.markFails) return send({ ok: false, error: 'internal', message: 'no' });
        // The stdout copy is also a console event of the ring, like the real bridge prints it.
        pushBridge(env, 'console', flushLine(nonce, 'stdout'), { channel: 'script:mcp_bridge', resource: 'mcp_bridge' });
        env.onMark(nonce);
        return send({ ok: true, printed: 1, stderr: true });
      }
      return send({ ok: false, error: 'not_found' });
    });
  });
  await new Promise<void>((r) => httpSrv.listen(0, '127.0.0.1', r));
  const port = (httpSrv.address() as AddressInfo).port;

  const udp = dgram.createSocket('udp4');
  udp.on('message', (msg, r) => {
    const m = /^rcon (\S+) (.*)$/s.exec(msg.subarray(4).toString());
    const cmd = m?.[2] ?? '';
    const name = /^ensure (\S+)$/.exec(cmd)?.[1];
    if (name) {
      appendFileSync(log, `[rcon/citizen-scripti] Creating script environments for ${name}\n[      rcon/resources] Started resource ${name}\n`);
      pushBridge(env, 'resource', `Starting resource ${name}`, { channel: 'resources', resource: name });
      pushBridge(env, 'resource', `Started resource ${name}`, { channel: 'resources', resource: name });
    }
    udp.send(Buffer.concat([H, Buffer.from('print ')]), r.port, r.address);
  });
  await new Promise<void>((r) => udp.bind(port, '127.0.0.1', r));

  const config: Config = {
    projectRoot: dir,
    serverDataDir: dir,
    resourcesDir: res,
    fxserverLogPath: log,
    clientLogDir: clientLogs,
    host: '127.0.0.1',
    port,
    rconPassword: 'pw',
    bridgeToken: 'token-123456',
    bridgeResourceName: 'mcp_bridge',
    protectedResources: ['mcp_bridge', 'qb-core'],
    devconPorts: [1],
    devcon: 'off',
    devconStateDir: state,
    settleMs: 300,
    nativesCacheDir: join(dir, 'natives'),
  };
  if (opts.record !== false) {
    const rec: FlushRecord = { schema: 1, passed: true, trials: 30, failures: 0, fxserver: 'FXServer-test v1', layer: 'txadmin', logPath: log, validatedAt: 'now', ...opts.record };
    writeFileSync(join(state, 'flush-validation.json'), JSON.stringify(rec));
  }
  const ctx = createContext(config, { devcon: new DevconClient({ host: '127.0.0.1', ports: [1] }), rconTimeoutMs: 500 });
  env.ctx = ctx;
  env.close = async () => {
    await disposeContext(ctx);
    await new Promise<void>((r) => udp.close(() => r()));
    await new Promise<void>((r) => httpSrv.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  };
  envs.push(env);
  return env;
}

afterEach(async () => {
  await Promise.all(envs.splice(0).map((e) => e.close()));
});

const args = { resource: 'jsres', settleMs: 300, pollMs: 50, timeoutMs: 3000 };

describe('restart_and_verify with the flush barrier', () => {
  it('with a validation record the window ends by the mark long before the fixed rule, and no mark line is shown anywhere', async () => {
    const env = await setup();
    const r = await restartAndVerify(env.ctx, args);
    expect(r.status).toBe('PASS');
    expect(env.markCalls).toHaveLength(1);
    expect(r.window.endedBy).toBe('barrier');
    expect(r.window.flushBarrier?.state).toBe('confirmed');
    // The fixed rule would hold the window for 5.3 s.
    expect(r.elapsedMs).toBeLessThan(4000);
    expect(r.notes.join('\n')).toMatch(/flush barrier is on/);
    // Review: a barrier stop covers what was raised before the mark, not the fixed minimum, so it is labelled short.
    expect(renderRestart(r, false).split('\n')[0]).toMatch(/short window: the flush barrier ended it/);
    expect(JSON.stringify(r)).not.toMatch(/MCP-FLUSH/);
    expect(r.errors).toEqual([]);
    expect(r.unrelated).toEqual([]);
    expect(r.warnings).toEqual([]);
    // Other readers never see the lines either, and a reader that asks for them does.
    const plain = await env.ctx.hub.read(undefined, { sources: ['server'], bridgeConsole: 'include', limit: 500 });
    expect(plain.events.some((e) => /MCP-FLUSH/.test(e.text))).toBe(false);
    const kept = await env.ctx.hub.read(undefined, { sources: ['server'], bridgeConsole: 'include', limit: 500, keepFlush: true });
    expect(kept.events.some((e) => /MCP-FLUSH/.test(e.text))).toBe(true);
  });

  it('a STDERR rejection that reaches the file before the mark copy fails the restart', async () => {
    const env = await setup();
    env.onMark = (nonce) => {
      setTimeout(
        () =>
          copies(env, nonce, [
            '║              STDERR║ (node:27756) UnhandledPromiseRejectionWarning: Error: rejected after 3 s',
            '║              STDERR║     at @jsres/trap.js:14:37',
          ]),
        150,
      );
    };
    const r = await restartAndVerify(env.ctx, args);
    expect(r.status).toBe('FAIL');
    expect(r.errors.map((e) => e.text).join('\n')).toMatch(/rejected after 3 s/);
    expect(JSON.stringify(r)).not.toMatch(/MCP-FLUSH/);
  });

  it('a line of the resource after the mark makes it stale and a second mark ends the window', async () => {
    const env = await setup();
    let calls = 0;
    env.onMark = (nonce) => {
      calls++;
      if (calls === 1) {
        // Activity after the first mark: its copies come later and do not count.
        pushBridge(env, 'console', 'still initialising', { channel: 'script:jsres', resource: 'jsres' });
        setTimeout(() => copies(env, nonce), 300);
      } else setTimeout(() => copies(env, nonce), 100);
    };
    const r = await restartAndVerify(env.ctx, args);
    expect(r.status).toBe('PASS');
    expect(env.markCalls).toHaveLength(2);
    expect(r.window.endedBy).toBe('barrier');
    expect(r.window.flushBarrier?.detail).toMatch(/2 mark\(s\) sent, 1 made stale/);
  });

  it('every case without a confirmed mark keeps the fixed rule and never says barrier', async () => {
    const noRecord = await setup({ record: false });
    const otherBuild = await setup({ record: { fxserver: 'FXServer-test v0' } });
    const oldBridge = await setup({ features: ['bootid'] });
    const lost = await setup();
    lost.onMark = () => undefined;
    const refused = await setup();
    refused.markFails = true;
    const [a, b, c, d, e] = await Promise.all([noRecord, otherBuild, oldBridge, lost, refused].map((env) => restartAndVerify(env.ctx, args)));
    for (const r of [a!, b!, c!, d!, e!]) {
      expect(r.status).toBe('PASS');
      expect(r.window.endedBy).toBe('quiet');
      // The old rule: settleMs 300 plus 5000.
      expect(r.window.watchedAfterStartMs).toBeGreaterThanOrEqual(5000);
      expect(JSON.stringify(r)).not.toMatch(/"state":"confirmed"|ended by the flush barrier/);
    }
    expect(a!.window.flushBarrier).toMatchObject({ state: 'off' });
    expect(a!.window.flushBarrier?.detail).toMatch(/no validation record/);
    expect(noRecord.markCalls).toHaveLength(0);
    expect(b!.window.flushBarrier?.detail).toMatch(/another FXServer build/);
    expect(c!.window.flushBarrier?.detail).toMatch(/no flushmark feature/);
    expect(oldBridge.markCalls).toHaveLength(0);
    expect(d!.window.flushBarrier).toMatchObject({ state: 'fixed-rule' });
    expect(d!.window.flushBarrier?.detail).toMatch(/did not all reach/);
    expect(d!.window.flushBarrier?.detail).toMatch(/not by the barrier/);
    expect(e!.window.flushBarrier).toMatchObject({ state: 'fixed-rule' });
    expect(e!.window.flushBarrier?.detail).toMatch(/refused/);
    expect(refused.markCalls).toHaveLength(1);
  }, 20000);

  it('a resource without server JS never sends a mark, also with a valid record', async () => {
    const env = await setup();
    const r = await restartAndVerify(env.ctx, { ...args, resource: 'luares' });
    expect(r.status).toBe('PASS');
    expect(env.markCalls).toHaveLength(0);
    expect(r.window.flushBarrier).toBeUndefined();
  });

  it('flushBarrierState says why it is off', async () => {
    const env = await setup({ record: false });
    expect(await flushBarrierState(env.ctx, undefined)).toMatchObject({ on: false, why: expect.stringMatching(/did not answer/) });
    const on = await setup();
    expect((await flushBarrierState(on.ctx, await on.ctx.bridge.ping())).on).toBe(true);
  });
});
