import dgram from 'node:dgram';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createContext, disposeContext } from '../src/context.js';
import type { AppContext } from '../src/context.js';
import { DevconClient } from '../src/devcon.js';
import { explainError } from '../src/explain.js';
import { lateErrorsText } from '../src/tools/common.js';
import { collectLate, fastProven, fastProvenFresh, sessionOf, takeLate } from '../src/lateErrors.js';
import { isCanary } from '../src/canary.js';
import { lostEnsureSentence, pendingWindowOf, probeLostEnsure, restartAndVerify } from '../src/restart.js';
import type { BridgeEvent, Config } from '../src/types.js';

const H = Buffer.from([0xff, 0xff, 0xff, 0xff]);

interface Env {
  dir: string;
  log: string;
  rconGot: string[];
  bridgeGot: string[];
  bridgeEvents: BridgeEvent[];
  ctx: AppContext;
  onCommand: (cmd: string) => string;
  /** RCON commands that get no reply (slow server). */
  rconSilent: (cmd: string) => boolean;
  players: { id: number; name: string }[];
  /** What the mock bridge's /resources route reports; undefined answers not_found. */
  resourceStates?: Record<string, string>;
  /** Reported once by the mock bridge as events lost to its ring. */
  bridgeDropNext?: number;
  /** Runs when the mock bridge gets POST /canary. Without it the route answers not_found, like an older bridge copy. */
  onCanary?: (nonce: string) => void;
  /** Number of POST /canary calls the mock bridge got. */
  canaryCalls?: number;
  /** The mock bridge answers POST /canary with rate_limited (retryAfterSec 10). */
  canaryRateLimited?: boolean;
  /** Reported by the mock bridge ping as bootId, with eventSeq, like a bridge with the bootid feature. */
  bootId?: string;
  close: () => Promise<void>;
}

let env: Env;

function write(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

function pushBridge(kind: BridgeEvent['kind'], text: string, level: BridgeEvent['level'] = 'info', extra: Partial<BridgeEvent> = {}): void {
  const seq = (env.bridgeEvents.at(-1)?.seq ?? 0) + 1;
  env.bridgeEvents.push({ seq, ts: Date.now(), kind, level, text, ...extra });
}

async function setup(opts: { rcon?: boolean; bridge?: boolean } = {}): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), 'fdm-restart-'));
  const res = join(dir, 'resources');
  write(join(res, '[test]', 'myres', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'server/main.lua'\n");
  write(join(res, '[test]', 'myres', 'server', 'main.lua'), "local x = 1\nlocal function f()\n  Foo()\nend\nf()\n");
  write(join(res, '[test]', 'badres', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nclient_script 'client.lua'\n");
  // A broken file the manifest does not load must not block the restart.
  write(join(res, '[test]', 'myres', 'docs', 'example.lua'), 'local y = = 2\n');
  write(join(res, '[test]', 'demo_dead_track', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'server/*.lua'\n");
  write(join(res, '[test]', 'badres', 'client.lua'), 'local x = = 1\n');
  write(join(res, '[core]', 'qb-core', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\n");
  const log = join(dir, 'logs', 'fxserver.log');
  // Old run: its error must never show up in a new verdict.
  write(log, '[           resources] Started resource qb-core\n[script:myres] SCRIPT ERROR: @myres/server/main.lua:1: old error\n');
  const clientLogs = join(dir, 'client-logs');
  mkdirSync(clientLogs);

  const partial: Partial<Env> = { dir, log, rconGot: [], bridgeGot: [], bridgeEvents: [], onCommand: () => '', rconSilent: () => false, players: [] };

  // Bridge HTTP and RCON UDP share one port number, like FXServer.
  const httpSrv = http.createServer((req, resp) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const send = (o: unknown): void => {
        resp.writeHead(200, { 'Content-Type': 'application/json' });
        resp.end(JSON.stringify(o));
      };
      if (!opts.bridge) {
        resp.writeHead(404);
        resp.end('not found');
        return;
      }
      if (url.pathname === '/mcp_bridge/events') {
        const since = Number(url.searchParams.get('since') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 500);
        const all = env.bridgeEvents;
        const nextSeq = (all.at(-1)?.seq ?? 0) + 1;
        const evs = since === 0 ? all.slice(-limit) : all.filter((e) => e.seq >= since).slice(0, limit);
        const dropped = env.bridgeDropNext ?? 0;
        env.bridgeDropNext = 0;
        send({ ok: true, events: evs, next: evs.length ? evs.at(-1)!.seq + 1 : since > 0 ? since : nextSeq, dropped });
      } else if (url.pathname === '/mcp_bridge/ping') {
        send({ ok: true, bridge: 'mcp_bridge', version: 1, serverTime: Date.now(), players: env.players, ...(env.bootId !== undefined ? { bootId: env.bootId, eventSeq: (env.bridgeEvents.at(-1)?.seq ?? 0) + 1, features: ['bootid'] } : {}) });
      } else if (url.pathname === '/mcp_bridge/resources' && env.resourceStates) {
        send({ ok: true, resources: Object.entries(env.resourceStates).map(([name, state]) => ({ name, state, path: '' })) });
      } else if (url.pathname === '/mcp_bridge/canary' && env.canaryRateLimited) {
        env.canaryCalls = (env.canaryCalls ?? 0) + 1;
        send({ ok: false, error: 'rate_limited', message: 'canary lines are printed at most once per 10 seconds', retryAfterSec: 10 });
      } else if (url.pathname === '/mcp_bridge/canary' && env.onCanary) {
        env.canaryCalls = (env.canaryCalls ?? 0) + 1;
        env.onCanary((JSON.parse(body) as { nonce: string }).nonce);
        send({ ok: true, printed: 4 });
      } else if (url.pathname === '/mcp_bridge/command') {
        const cmd = (JSON.parse(body) as { command: string }).command;
        env.bridgeGot.push(cmd);
        send({ ok: true, output: env.onCommand(cmd).split('\n').filter(Boolean) });
      } else {
        send({ ok: false, error: 'not_found' });
      }
    });
  });
  await new Promise<void>((r) => httpSrv.listen(0, '127.0.0.1', r));
  const port = (httpSrv.address() as AddressInfo).port;

  const udp = dgram.createSocket('udp4');
  udp.on('message', (msg, r) => {
    const m = /^rcon (\S+) (.*)$/s.exec(msg.subarray(4).toString());
    const cmd = m?.[2] ?? '';
    env.rconGot.push(cmd);
    const out = env.onCommand(cmd);
    if (env.rconSilent(cmd)) return;
    udp.send(Buffer.concat([H, Buffer.from(`print ${out}`)]), r.port, r.address);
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
    ...(opts.rcon === false ? {} : { rconPassword: 'pw' }),
    ...(opts.bridge ? { bridgeToken: 'token-123456' } : {}),
    bridgeResourceName: 'mcp_bridge',
    protectedResources: ['mcp_bridge', 'qb-core'],
    devconPorts: [1],
    devcon: 'off',
    devconStateDir: join(dir, 'devcon-state'),
    settleMs: 300,
    nativesCacheDir: join(dir, 'natives'),
  };
  // A devcon client that is never started: the game is "closed".
  const ctx = createContext(config, { devcon: new DevconClient({ host: '127.0.0.1', ports: [1] }), rconTimeoutMs: 500 });
  partial.ctx = ctx;
  partial.close = async () => {
    await disposeContext(ctx);
    await new Promise<void>((r) => udp.close(() => r()));
    await new Promise<void>((r) => httpSrv.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  };
  return partial as Env;
}

const fast = { settleMs: 300, pollMs: 50, timeoutMs: 1500 };

afterEach(async () => {
  await env?.close();
});

describe('restart_and_verify', () => {
  beforeEach(async () => {
    env = await setup();
  });

  it('PASS when the resource starts cleanly; server side only without the game', async () => {
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        appendFileSync(env.log, '[    c-scripting-core] Creating script environments for myres\n[           resources] Started resource myres\n');
      }
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(env.rconGot).toEqual(['refresh', 'ensure myres']);
    expect(r.status).toBe('PASS');
    expect(r.started).toBe(true);
    expect(r.restartVia).toBe('rcon');
    expect(r.errors).toEqual([]);
    expect(r.channels).toMatchObject({ server: true, client: false });
    expect(r.coverage).toMatch(/SERVER side only/);
    expect(r.precheck.files).toBe(3);
    expect(r.notes.join('\n')).toMatch(/docs\/example\.lua:1 \(not loaded by the manifest, ignored\)/);
  });

  it('FAIL with a server SCRIPT ERROR resolved to file:line, other resources listed as unrelated', async () => {
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        // Written a moment later, like txAdmin's delayed flush.
        setTimeout(() => {
          appendFileSync(
            env.log,
            [
              '[    c-scripting-core] Creating script environments for myres',
              "[script:myres] SCRIPT ERROR: @myres/server/main.lua:3: attempt to call a nil value (global 'Foo')",
              '[script:myres] > f (@myres/server/main.lua:3)',
              '[script:myres] > fn (@myres/server/main.lua:5)',
              '[           resources] Started resource myres',
              '[script:otherres] SCRIPT ERROR: @otherres/client.lua:9: boom',
              '',
            ].join('\n'),
          );
        }, 150);
      }
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(r.status).toBe('FAIL');
    expect(r.started).toBe(true);
    expect(r.errors).toHaveLength(1);
    const e = r.errors[0]!;
    expect(e).toMatchObject({ file: '@myres/server/main.lua', line: 3, resource: 'myres' });
    expect(e.trace).toHaveLength(2);
    expect(e.location?.absPath).toBe(join(env.dir, 'resources', '[test]', 'myres', 'server', 'main.lua'));
    expect(e.location?.context.find((l) => l.startsWith('>'))).toMatch(/^>\s+3\|\s+Foo\(\)/);
    expect(r.unrelated.map((u) => u.file)).toEqual(['@otherres/client.lua']);
  });

  it('ignores errors from before the restart, including ones flushed after the mark', async () => {
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        appendFileSync(
          env.log,
          [
            // Printed before our restart but flushed late by txAdmin.
            '[script:myres] SCRIPT ERROR: @myres/server/main.lua:2: stale error',
            '[           resources] Stopping resource myres',
            '[    c-scripting-core] Creating script environments for myres',
            '[           resources] Started resource myres',
            '',
          ].join('\n'),
        );
      }
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(r.status).toBe('PASS');
    expect(r.errors).toEqual([]);
    expect(JSON.stringify(r)).not.toMatch(/old error|stale error/);
  });

  it('TIMEOUT when no start signal arrives', async () => {
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 200, pollMs: 50, timeoutMs: 600 });
    expect(r.status).toBe('TIMEOUT');
    expect(r.started).toBe(false);
    expect(r.notes.join('\n')).toMatch(/no "Started resource myres"/);
  });

  it('FAIL on Couldn\'t start', async () => {
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        appendFileSync(env.log, "[ c-resources-core] Could not find dependency foo for resource myres.\n[ citizen-server-impl] Couldn't start resource myres.\n");
      }
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(r.status).toBe('FAIL');
    expect(r.started).toBe(false);
    expect(r.errors.map((e) => e.text).join('\n')).toMatch(/Couldn't start resource myres/);
  });

  it('refuses protected resources and the bridge', async () => {
    await expect(restartAndVerify(env.ctx, { resource: 'qb-core', ...fast })).rejects.toMatchObject({ code: 'PROTECTED' });
    await expect(restartAndVerify(env.ctx, { resource: 'mcp_bridge', force: true, ...fast })).rejects.toMatchObject({ code: 'PROTECTED' });
    expect(env.rconGot).toEqual([]);
    try {
      await restartAndVerify(env.ctx, { resource: 'qb-core', ...fast });
    } catch (e) {
      expect(explainError(e)).toMatch(/force=true/);
    }
  });

  it('force allows a protected resource other than the bridge', async () => {
    env.onCommand = (cmd) => {
      if (cmd === 'ensure qb-core') appendFileSync(env.log, '[           resources] Started resource qb-core\n');
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'qb-core', force: true, ...fast });
    expect(r.status).toBe('PASS');
  });

  it('FAIL from lua pre-check without restarting', async () => {
    const r = await restartAndVerify(env.ctx, { resource: 'badres', ...fast });
    expect(r.status).toBe('FAIL');
    expect(r.started).toBe(false);
    expect(r.errors[0]).toMatchObject({ source: 'lua_check', file: '@badres/client.lua', line: 1 });
    expect(r.errors[0]!.location?.context[0]).toMatch(/local x = = 1/);
    expect(env.rconGot).toEqual([]);
  });

  it('review round 4: a manifest that names a missing script file restarts, and the result names the file first', async () => {
    const dir = join(env.dir, 'resources', '[test]', 'myres');
    write(
      join(dir, 'fxmanifest.lua'),
      ["fx_version 'cerulean'", "game 'gta5'", "server_script 'server/main.lua'", "client_script 'no_such_client_file.lua'", "client_script 'client/*.lua'", "shared_script '@qb-core/shared/locale.lua'", ''].join('\n'),
    );
    env.onCommand = (cmd) => (cmd === 'ensure myres' ? 'Started resource myres' : '');
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(r.precheck.missingScripts).toEqual(['client_script no_such_client_file.lua']);
    expect(r.precheck.missingTotal).toBe(1);
    expect(r.notes.join(' ')).toMatch(/do not exist, so FXServer starts myres without them/);
    const { renderRestart } = await import('../src/tools/restartRender.js');
    const head = renderRestart(r, false).split('\n')[0]!;
    expect(head).toMatch(/1 SCRIPT FILE\(S\) NAMED BY THE MANIFEST DO NOT EXIST and were not loaded: client_script no_such_client_file.lua/);
  });

  it('unknown resource is an actionable error', async () => {
    await expect(restartAndVerify(env.ctx, { resource: 'nope', ...fast })).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
  });
});

describe('restart_and_verify via bridge', () => {
  it('falls back to the bridge without RCON and sees the start instantly', async () => {
    env = await setup({ rcon: false, bridge: true });
    pushBridge('console', 'old line');
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        pushBridge('console', "SCRIPT ERROR: @myres/server/main.lua:3: attempt to call a nil value (global 'Foo')", 'error', {
          channel: 'script:myres',
        });
        pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
        return 'Started resource myres';
      }
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(env.rconGot).toEqual([]);
    expect(env.bridgeGot).toEqual(['refresh', 'ensure myres']);
    expect(r.restartVia).toBe('bridge');
    expect(r.notes.join('\n')).toMatch(/FIVEM_RCON_PASSWORD/);
    expect(r.channels.bridge).toBe(true);
    expect(r.status).toBe('FAIL');
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ file: '@myres/server/main.lua', line: 3 });
    expect(r.errors[0]!.location?.absPath).toMatch(/main\.lua$/);
  });

  it('PASS via bridge start event', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(r.status).toBe('PASS');
    expect(r.startSignal).toBe('bridge');
  });

  it('reports both channels when neither RCON nor the bridge works', async () => {
    env = await setup({ rcon: false, bridge: false });
    await expect(restartAndVerify(env.ctx, { resource: 'myres', ...fast })).rejects.toThrow(/Neither RCON nor the bridge[\s\S]*RCON:[\s\S]*Bridge:/);
  });
});

describe('restart_and_verify review regressions', () => {
  it('attributes cut channel tags, "(1 warning)" and "@res/" lines to the resource', async () => {
    env = await setup();
    env.onCommand = (cmd) => {
      if (cmd === 'ensure demo_dead_track') {
        appendFileSync(
          env.log,
          [
            '[    c-scripting-core] Creating script environments for demo_dead_track',
            '[    c-scripting-core] Failed to load script @demo_dead_track/server/x.lua.',
            '[resources:demo_dead_] Warning: could not find server_script `server/modules/*.lua` (defined in fxmanifest.lua:17)',
            '[           resources] Started resource demo_dead_track (1 warning)',
            '',
          ].join('\n'),
        );
      }
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'demo_dead_track', ...fast });
    expect(r.status).toBe('FAIL');
    expect(r.errors.map((e) => e.text)).toEqual(['Failed to load script @demo_dead_track/server/x.lua.']);
    expect(r.warnings.map((w) => w.text)).toEqual([
      'Warning: could not find server_script `server/modules/*.lua` (defined in fxmanifest.lua:17)',
      'Started resource demo_dead_track (1 warning)',
    ]);
    expect(r.unrelated).toEqual([]);
  });

  it('rejoins a traceback flushed after its SCRIPT ERROR', async () => {
    env = await setup();
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        appendFileSync(
          env.log,
          '[           resources] Started resource myres\n[ script:ox_inventory] SCRIPT ERROR: @ox_inventory/server.lua:339: No such export\n',
        );
        setTimeout(() => appendFileSync(env.log, '[ script:ox_inventory] > fn (@myres/server/main.lua:3)\n'), 150);
      }
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(r.status).toBe('FAIL');
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ file: '@ox_inventory/server.lua', trace: ['> fn (@myres/server/main.lua:3)'] });
  });

  it('F8 connected but no player in game covers the server side only', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.ctx.hub.devconConnected = () => true;
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(r.status).toBe('PASS');
    expect(r.channels).toMatchObject({ client: true, playerInGame: false });
    expect(r.coverage).toMatch(/no player is in game[\s\S]*SERVER side only/);

    env.players = [{ id: 1, name: 'dev' }];
    const r2 = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(r2.channels.playerInGame).toBe(true);
    expect(r2.coverage).toMatch(/player in game/);
  });

  it('a client log file with a player in game covers the client side and the restart holds the F8 gate', async () => {
    env = await setup({ rcon: false, bridge: true });
    writeFileSync(join(env.dir, 'client-logs', 'CitizenFX_log_x.log'), 'boot\n');
    env.players = [{ id: 1, name: 'dev' }];
    const calls: string[] = [];
    (env.ctx as unknown as { devconGate: unknown }).devconGate = { hold: () => (calls.push('hold'), () => calls.push('release')), dispose: async () => undefined };
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(r.status).toBe('PASS');
    expect(r.channels).toMatchObject({ client: true, clientVia: 'file', playerInGame: true });
    expect(r.coverage).toMatch(/Server and client \(client log file, player in game\) were watched/);
    expect(calls).toEqual(['hold', 'release']);
    calls.length = 0;
    await expect(restartAndVerify(env.ctx, { resource: 'nope', ...fast })).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    expect(calls).toEqual(['hold', 'release']);
  });

  it('a client-forwarded "Started resource" is not a start signal', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') pushBridge('resource', 'Started resource myres', 'info', { channel: 'client:3', resource: 'myres' });
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 200, pollMs: 50, timeoutMs: 600 });
    expect(r.status).toBe('TIMEOUT');
  });

  it('a player-controlled log line is not a start signal; the resources channel is', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        appendFileSync(env.log, "[ script:chat_logger] Player 'evil\nStarted resource myres' said hi\n[ script:chat_logger] Started resource myres\nStarted resource myres\n");
      }
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 200, pollMs: 50, timeoutMs: 1200 });
    expect(r.status).toBe('TIMEOUT');
    expect(r.started).toBe(false);

    env = await setup({ rcon: false, bridge: true });
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') appendFileSync(env.log, '[           resources] Started resource myres\n');
      return '';
    };
    const ok = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(ok.status).toBe('PASS');
  });

  it('a forged "[ resources] Started resource" line in fxserver.log is checked with the bridge', async () => {
    // A chat logger printed "hi\n[      resources] Started resource myres": the file gets a real-looking resources line.
    const forged = "[ script:chat_logger] Player said: hi\n[      resources] Started resource myres\n";
    env = await setup({ bridge: true });
    env.resourceStates = { myres: 'stopped' };
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') appendFileSync(env.log, forged);
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 200, pollMs: 50, timeoutMs: 800 });
    expect(r.status).toBe('TIMEOUT');
    expect(r.started).toBe(false);
    expect(r.notes.join('\n')).toMatch(/bridge reports the resource as "stopped"/);

    env = await setup({ bridge: true });
    env.resourceStates = { myres: 'started' };
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') appendFileSync(env.log, '[           resources] Started resource myres\n');
      return '';
    };
    const ok = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(ok.status).toBe('PASS');
    expect(ok.startSignal).toBe('fxserver.log (confirmed by the bridge)');
  });

  it('the bridge command capture cannot carry a start signal either', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCommand = (cmd) => (cmd === 'ensure myres' ? '[      resources] Started resource myres' : '');
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 200, pollMs: 50, timeoutMs: 600 });
    expect(r.status).toBe('TIMEOUT');
  });

  it('does not re-send ensure through the bridge after an RCON timeout', async () => {
    env = await setup({ bridge: true });
    env.rconSilent = (cmd) => cmd.startsWith('ensure');
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') appendFileSync(env.log, '[           resources] Started resource myres\n');
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(env.rconGot).toEqual(['refresh', 'ensure myres']);
    expect(env.bridgeGot).toEqual([]);
    expect(r.status).toBe('PASS');
    expect(r.notes.join('\n')).toMatch(/not re-sent/);
  });

  it('live: an ensure whose RCON reply timed out and that never ran says so in the TIMEOUT notes', async () => {
    env = await setup({ bridge: true });
    env.resourceStates = { myres: 'started' };
    env.rconSilent = (cmd) => cmd.startsWith('ensure');
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast, timeoutMs: 600 });
    expect(r.status).toBe('TIMEOUT');
    expect(r.notes.join('\n')).toMatch(/most likely never ran/);
    expect(r.notes.join('\n')).toMatch(/no stop and no start/);
    expect(env.rconGot.filter((c) => c.startsWith('ensure'))).toHaveLength(1);
    expect(env.bridgeGot).toEqual([]);
  });

  it('review round 4: a lost reply that the bridge shows never ran ends early, and the retry in the same process goes through the bridge', async () => {
    env = await setup({ bridge: true });
    env.resourceStates = { myres: 'started' };
    env.rconSilent = (cmd) => cmd.startsWith('ensure');
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres' && env.bridgeGot.includes(cmd)) {
        pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
        pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
        appendFileSync(env.log, '[           resources] Starting resource myres\n[           resources] Started resource myres\n');
      }
      return '';
    };
    const t = Date.now();
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 20000 });
    expect(r.status).toBe('TIMEOUT');
    expect(Date.now() - t).toBeLessThan(9000);
    const notes = r.notes.join('\n');
    expect(notes).toMatch(/the wait ended early: 2 bridge probes/);
    expect(notes).toMatch(/most likely never ran/);
    expect(notes).not.toMatch(/within 20000 ms/);
    expect(env.rconGot.filter((c) => c.startsWith('ensure'))).toHaveLength(1);
    expect(env.bridgeGot).toEqual([]);
    // The retry: RCON is treated as busy for a few seconds, so the ensure goes through the bridge and is not dropped.
    const again = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 6000 });
    expect(again.status).toBe('PASS');
    expect(env.bridgeGot).toContain('ensure myres');
    expect(again.notes.join('\n')).toMatch(/an RCON reply timed out moments ago/);
  }, 30_000);

  it('review round 4: a lost reply is not ended early while the resource is starting', async () => {
    env = await setup({ bridge: true });
    env.resourceStates = { myres: 'starting' };
    env.rconSilent = (cmd) => cmd.startsWith('ensure');
    const t = Date.now();
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 7000, hungStartMs: 60000 });
    expect(r.status).toBe('TIMEOUT');
    expect(Date.now() - t).toBeGreaterThanOrEqual(7000);
    expect(r.notes.join('\n')).not.toMatch(/ended early/);
  }, 30_000);

  it('R3: a lost reply with a stop line in the bridge ring is never called "never ran"', async () => {
    env = await setup({ bridge: true });
    env.resourceStates = { myres: 'stopped' };
    env.rconSilent = (cmd) => cmd.startsWith('ensure');
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') pushBridge('resource', 'Stopping resource myres', 'info', { channel: 'resources', resource: 'myres' });
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast, timeoutMs: 3000 });
    expect(r.status).toBe('TIMEOUT');
    const notes = r.notes.join('\n');
    expect(notes).not.toMatch(/never ran/);
    expect(notes).toMatch(/DID run/);
    expect(env.rconGot.filter((c) => c.startsWith('ensure'))).toHaveLength(1);
    expect(env.bridgeGot).toEqual([]);
  });

  it('R3: a lost reply with a start in the bridge ring is a trusted start, the ensure is not sent again', async () => {
    env = await setup({ bridge: true });
    env.resourceStates = { myres: 'started' };
    env.rconSilent = (cmd) => cmd.startsWith('ensure');
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
        pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
        appendFileSync(env.log, '[           resources] Starting resource myres\n[           resources] Started resource myres\n');
      }
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', ...fast });
    expect(r.status).toBe('PASS');
    expect(r.startSignal).toBe('bridge');
    expect(env.rconGot.filter((c) => c.startsWith('ensure'))).toHaveLength(1);
    expect(env.bridgeGot).toEqual([]);
  });

  it('R3: the probe finds lifecycle lines after the mark and ignores other resources and earlier seqs', async () => {
    env = await setup({ bridge: true });
    env.resourceStates = { myres: 'started' };
    const life = { channel: 'resources' };
    pushBridge('resource', 'Started resource myres', 'info', life);
    pushBridge('resource', 'Started resource myres2', 'info', life);
    pushBridge('resource', 'Starting resource myres', 'info', life);
    pushBridge('console', 'Starting resource myres', 'info', { channel: 'script:other' });
    const p = await probeLostEnsure(env.ctx, 'myres', 2);
    expect(p.asked).toBe(true);
    expect(p.startSeen).toBe(true);
    expect(p.stopSeen).toBe(false);
    expect(p.events.map((e) => e.seq)).toEqual([3]);
    expect(p.state).toBe('started');
    const none = await probeLostEnsure(env.ctx, 'myres', 5);
    expect(none.asked).toBe(true);
    expect(none.startSeen).toBe(false);
    expect(lostEnsureSentence('myres', 600, none)).toMatch(/most likely never ran/);
    expect(lostEnsureSentence('myres', 600, p)).toMatch(/DID run/);
    const unknown = await probeLostEnsure(env.ctx, 'myres', undefined);
    expect(unknown.asked).toBe(false);
    expect(lostEnsureSentence('myres', 600, unknown)).not.toMatch(/never ran/);
  });
});

describe('restart_and_verify timing, windows and early exits', () => {
  /** Starting and Started reach the bridge at once and the file gets its own lifecycle lines. `extra` runs between them (errors, prints). */
  function startOk(extra: () => void = () => undefined): void {
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
        extra();
        pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
        appendFileSync(env.log, '[           resources] Starting resource myres\n[           resources] Started resource myres\n');
      }
      return '';
    };
  }
  /** Makes the pending record of the last restart old enough for the self-check to judge it. */
  function ageLastRestart(): void {
    const p = sessionOf(env.ctx).pending;
    if (p) p.endedAt -= 20_000;
  }

  it('regression (live): an onResourceStop error of the OLD instance is not blamed on the new start', async () => {
    env = await setup({ rcon: true, bridge: true });
    env.onCommand = (cmd) => {
      if (cmd !== 'ensure myres') return '';
      // The bridge console sees the stop handler error before FXServer prints "Stopping resource".
      pushBridge('console', 'SCRIPT ERROR: @myres/server/main.lua:30: TRAP error in onResourceStop of the old instance', 'error', { channel: 'rcon/script:myres' });
      pushBridge('console', '> handler (@myres/server/main.lua:30)', 'warn', { channel: 'rcon/script:myres' });
      pushBridge('resource', 'Stopped resource myres', 'info', { channel: 'resources', resource: 'myres' });
      pushBridge('console', 'Stopping resource myres', 'info', { channel: 'rcon/resources' });
      pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
      pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
      appendFileSync(
        env.log,
        '[rcon/script:myres] SCRIPT ERROR: @myres/server/main.lua:30: TRAP error in onResourceStop of the old instance\n[rcon/script:myres] > handler (@myres/server/main.lua:30)\n' +
          '[      rcon/resources] Stopping resource myres\n[rcon/citizen-scripti] Creating script environments for myres\n[      rcon/resources] Started resource myres\n',
      );
      return [
        'SCRIPT ERROR: @myres/server/main.lua:30: TRAP error in onResourceStop of the old instance',
        '> handler (@myres/server/main.lua:30)',
        'Stopping resource myres',
        'Creating script environments for myres',
        'Started resource myres',
      ].join('\n');
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(r.status).toBe('PASS');
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.oldInstanceErrors?.[0]).toMatchObject({ file: '@myres/server/main.lua', line: 30 });
    expect(r.notes.join('\n')).toMatch(/OLD instance of myres/);

    // An error after the stop line is the new instance's and still fails.
    env.onCommand = (cmd) => {
      if (cmd !== 'ensure myres') return '';
      pushBridge('console', 'Stopping resource myres', 'info', { channel: 'rcon/resources' });
      pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
      pushBridge('console', 'SCRIPT ERROR: @myres/server/main.lua:3: new instance error', 'error', { channel: 'rcon/script:myres' });
      pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
      return 'Stopping resource myres\nSCRIPT ERROR: @myres/server/main.lua:3: new instance error\nStarted resource myres';
    };
    const r2 = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(r2.status).toBe('FAIL');
    expect(r2.errors[0]).toMatchObject({ line: 3 });
    expect(r2.oldInstanceErrors).toBeUndefined();
  });

  it('regression (live): with a player in game, a client that never starts the resource gives INCOMPLETE, not PASS', async () => {
    env = await setup({ rcon: false, bridge: true });
    write(join(env.dir, 'resources', '[test]', 'clires', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 's.lua'\nclient_script 'c.lua'\n");
    write(join(env.dir, 'resources', '[test]', 'clires', 's.lua'), 'local a = 1\n');
    write(join(env.dir, 'resources', '[test]', 'clires', 'c.lua'), 'local b = 2\n');
    writeFileSync(join(env.dir, 'client-logs', 'CitizenFX_log_x.log'), 'boot\n');
    env.players = [{ id: 1, name: 'dev' }];
    let clientStarts = false;
    env.onCommand = (cmd) => {
      if (cmd !== 'ensure clires') return '';
      pushBridge('resource', 'Starting resource clires', 'info', { channel: 'resources', resource: 'clires' });
      pushBridge('resource', 'Started resource clires', 'info', { channel: 'resources', resource: 'clires' });
      if (clientStarts) setTimeout(() => pushBridge('resource', 'client Started resource clires', 'info', { channel: 'client:1', resource: 'clires' }), 150);
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'clires', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(r.status).toBe('INCOMPLETE');
    expect(r.clientStart).toBe('not seen');
    expect(r.notes.join('\n')).toMatch(/client never reported starting clires/);
    expect(r.coverage).toMatch(/SERVER side only/);

    clientStarts = true;
    const ok = await restartAndVerify(env.ctx, { resource: 'clires', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(ok.status).toBe('PASS');
    expect(ok.clientStart).toBe('bridge (client event)');
    expect(ok.coverage).toMatch(/player in game/);

    // The client log line counts as well.
    clientStarts = false;
    const base = env.onCommand;
    env.onCommand = (cmd) => {
      const out = base(cmd);
      if (cmd === 'ensure clires') appendFileSync(join(env.dir, 'client-logs', 'CitizenFX_log_x.log'), '[   2794016] [b3258_GTAProce]             MainThrd/ Creating script environments for clires\n');
      return out;
    };
    const viaLog = await restartAndVerify(env.ctx, { resource: 'clires', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(viaLog.status).toBe('PASS');
    expect(viaLog.clientStart).toBe('client log');
  });

  it('regression (live): an unhandled promise rejection that only reaches fxserver.log (STDERR) fails the restart with its file', async () => {
    env = await setup({ rcon: true, bridge: false });
    write(join(env.dir, 'resources', '[test]', 'jsres', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'trap.js'\n");
    write(join(env.dir, 'resources', '[test]', 'jsres', 'trap.js'), Array.from({ length: 20 }, (_, i) => `// line ${i + 1}`).join('\n'));
    env.onCommand = (cmd) => {
      if (cmd !== 'ensure jsres') return '';
      appendFileSync(env.log, '[rcon/citizen-scripti] Creating script environments for jsres\n[      rcon/resources] Started resource jsres\n');
      setTimeout(
        () =>
          appendFileSync(
            env.log,
            [
              '║              STDERR║ (node:27756) UnhandledPromiseRejectionWarning: Error: TRAP js unhandled rejection after 3 s',
              '║              STDERR║     at @jsres/trap.js:14:37',
              '║              STDERR║     at Object.callback (citizen:/scripting/v8/timer.js:145:21)',
              '║              STDERR║ (Use `FXServer --trace-warnings ...` to show where the warning was created)',
              '║              STDERR║ (node:27756) UnhandledPromiseRejectionWarning: Unhandled promise rejection. This error originated either by throwing inside of an async function without a catch block. (rejection id: 1)',
              '',
            ].join('\n'),
          ),
        150,
      );
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'jsres', settleMs: 600, pollMs: 50, timeoutMs: 3000 });
    expect(r.status).toBe('FAIL');
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ file: '@jsres/trap.js', line: 14 });
    expect(r.errors[0]!.location?.absPath).toBe(join(env.dir, 'resources', '[test]', 'jsres', 'trap.js'));
  });

  it('regression (live): a node DeprecationWarning with no resource name counts as a warning of the JS resource, not unrelated', async () => {
    env = await setup({ rcon: true, bridge: false });
    write(join(env.dir, 'resources', '[test]', 'jsres', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'trap.js'\n");
    write(join(env.dir, 'resources', '[test]', 'jsres', 'trap.js'), 'Buffer(4)\n');
    env.onCommand = (cmd) => {
      if (cmd !== 'ensure jsres') return '';
      appendFileSync(
        env.log,
        [
          '[rcon/citizen-scripti] Creating script environments for jsres',
          '[      rcon/resources] Started resource jsres',
          '║              STDERR║ (node:27756) [DEP0005] DeprecationWarning: Buffer() is deprecated due to security and usability issues.',
          '║              STDERR║ (Use `FXServer --trace-deprecation ...` to show where the warning was created)',
          '',
        ].join('\n'),
      );
      return 'Started resource jsres';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'jsres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(r.status).toBe('PASS');
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]!.text).toMatch(/DEP0005/);
    expect(r.unrelated.filter((i) => /DEP0005/.test(i.text))).toEqual([]);
    expect(r.notes.join(' ')).toMatch(/name no resource/);
  });

  it('a node STDERR line that names another resource stays unrelated, and a Lua-only resource never claims STDERR lines', async () => {
    env = await setup({ rcon: true, bridge: false });
    write(join(env.dir, 'resources', '[test]', 'jsres', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'trap.js'\n");
    write(join(env.dir, 'resources', '[test]', 'jsres', 'trap.js'), '\n');
    const stderr = [
      '║              STDERR║ (node:27756) UnhandledPromiseRejectionWarning: Error: other',
      '║              STDERR║     at @otherjs/x.js:3:1',
      '║              STDERR║ (node:27756) [DEP0005] DeprecationWarning: Buffer() is deprecated.',
      '',
    ].join('\n');
    env.onCommand = (cmd) => {
      if (cmd === 'ensure jsres') appendFileSync(env.log, `[rcon/citizen-scripti] Creating script environments for jsres\n[      rcon/resources] Started resource jsres\n${stderr}`);
      if (cmd === 'ensure myres') appendFileSync(env.log, `[      rcon/resources] Started resource myres\n${stderr}`);
      return cmd.startsWith('ensure ') ? `Started resource ${cmd.slice('ensure '.length)}` : '';
    };
    const js = await restartAndVerify(env.ctx, { resource: 'jsres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(js.status).toBe('PASS');
    expect(js.unrelated.some((i) => i.text.includes('Error: other'))).toBe(true);
    const lua = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(lua.warnings).toEqual([]);
    expect(lua.unrelated.some((i) => /DEP0005/.test(i.text))).toBe(true);
  });

  it('regression (live): a JS load error is one error with the file and line of its stack', async () => {
    env = await setup({ rcon: true, bridge: false });
    write(join(env.dir, 'resources', '[test]', 'jsres', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'trap.js'\n");
    write(join(env.dir, 'resources', '[test]', 'jsres', 'trap.js'), 'a\nb\nc\nthrow new Error("x")\n');
    env.onCommand = (cmd) => {
      if (cmd !== 'ensure jsres') return '';
      appendFileSync(
        env.log,
        [
          '[rcon/citizen-scripti] Creating script environments for jsres',
          '[rcon/script:jsres] Error loading script trap.js in resource jsres: Error: TRAP js throws at load',
          '[rcon/script:jsres] stack:',
          '[rcon/script:jsres] Error: TRAP js throws at load',
          '[rcon/script:jsres]     at @jsres/trap.js:4:9',
          '[rcon/citizen-scripti] Failed to load script trap.js.',
          '[      rcon/resources] Started resource jsres',
          '',
        ].join('\n'),
      );
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'jsres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(r.status).toBe('FAIL');
    const mine = r.errors.filter((e) => /TRAP js throws/.test(e.text));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ file: '@jsres/trap.js', line: 4 });
  });

  it('reports phaseMs and the window it watched, first restart always full', async () => {
    env = await setup({ rcon: false, bridge: true });
    startOk();
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 400, pollMs: 50, timeoutMs: 3000 });
    expect(r.status).toBe('PASS');
    expect(Object.keys(r.phaseMs).sort()).toEqual(['analyse', 'ensure', 'precheck', 'quiet', 'refresh', 'startSignal']);
    expect(r.phaseMs.quiet).toBeGreaterThanOrEqual(350);
    expect(r.phaseMs.precheck + r.phaseMs.refresh + r.phaseMs.ensure + r.phaseMs.startSignal + r.phaseMs.quiet + r.phaseMs.analyse).toBeLessThanOrEqual(r.elapsedMs + 5);
    expect(r.window).toMatchObject({ mode: 'full', quietMs: 400, endedBy: 'quiet' });
    expect(r.window.reason).toMatch(/first restart in this session/);
    expect(r.coverage).toMatch(/Log window: full, 0\.4 s quiet/);
  });

  it('early FAIL: returns about 500 ms after the first error instead of waiting out the settle time', async () => {
    env = await setup({ rcon: false, bridge: true });
    startOk(() => pushBridge('console', 'SCRIPT ERROR: @myres/server/main.lua:3: boom', 'error', { channel: 'script:myres' }));
    const t = Date.now();
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 4000, pollMs: 50, timeoutMs: 8000 });
    expect(Date.now() - t).toBeLessThan(2500);
    expect(r.status).toBe('FAIL');
    expect(r.errors[0]).toMatchObject({ file: '@myres/server/main.lua', line: 3 });
    expect(r.window.endedBy).toBe('early-fail');
    expect(r.coverage).toMatch(/Stopped early because the verdict was already FAIL/);
    expect(r.cursor).toMatch(/\S/);
  });

  it('an error of the old instance while it stops does not end the wait early (it still counts for the verdict)', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        pushBridge('console', 'SCRIPT ERROR: @myres/server/main.lua:9: onResourceStop failed', 'error', { channel: 'script:myres' });
        setTimeout(() => {
          pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
          pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
        }, 200);
      }
      return '';
    };
    const t = Date.now();
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 1500, pollMs: 50, timeoutMs: 6000 });
    expect(Date.now() - t).toBeGreaterThanOrEqual(1500);
    expect(r.window.endedBy).toBe('quiet');
  });

  it('a warning does not end the wait early', async () => {
    env = await setup({ rcon: false, bridge: true });
    startOk(() => pushBridge('console', 'Warning: something is odd in myres', 'warn', { channel: 'script:myres' }));
    const t = Date.now();
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 1200, pollMs: 50, timeoutMs: 6000 });
    expect(Date.now() - t).toBeGreaterThanOrEqual(1200);
    expect(r.status).toBe('PASS');
    expect(r.window.endedBy).toBe('quiet');
  });

  it('fast window only after a passed self-check, file twins do not extend it, thorough forces the full one', async () => {
    env = await setup({ rcon: false, bridge: true });
    startOk();
    const first = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(first.window.mode).toBe('full');
    expect(sessionOf(env.ctx).pending).toBeDefined();

    // Too soon: the file may not have flushed, so the check is not conclusive and the window stays full.
    // This restart prints three warnings that reach both channels: the evidence the next self-check needs.
    startOk();
    const base = env.onCommand;
    env.onCommand = (cmd) => {
      const out = base(cmd);
      if (cmd === 'ensure myres') {
        for (let i = 1; i <= 3; i++) {
          pushBridge('console', `Warning: proof line ${i}`, 'warn', { channel: 'script:myres' });
          appendFileSync(env.log, `[script:myres] Warning: proof line ${i}
`);
        }
      }
      return out;
    };
    const soon = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(soon.window.mode).toBe('full');
    expect(soon.window.reason).toMatch(/not conclusive.*only .* s ago/);

    ageLastRestart();
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
        pushBridge('console', 'hello world', 'info', { channel: 'script:myres' });
        pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
        appendFileSync(env.log, '[           resources] Starting resource myres\n[           resources] Started resource myres\n');
        // The file copy of the bridge line arrives later and would restart a full quiet window.
        setTimeout(() => appendFileSync(env.log, '[script:myres] hello world\n'), 1500);
      }
      return '';
    };
    const t = Date.now();
    const fastRun = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 9000, pollMs: 50, timeoutMs: 12000 });
    const took = Date.now() - t;
    expect(fastRun.status).toBe('PASS');
    expect(fastRun.window).toMatchObject({ mode: 'fast', quietMs: 4000, endedBy: 'quiet' });
    expect(fastRun.window.reason).toMatch(/self-check .* passed/);
    expect(took).toBeLessThan(6000);
    expect(fastRun.coverage).toMatch(/Log window: SHORT, 4\.0 s quiet/);
    expect(fastRun.coverage).toMatch(/Errors that come later .* were not watched by this verdict/);

    ageLastRestart();
    startOk();
    const thorough = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000, thorough: true });
    expect(thorough.window.mode).toBe('full');
    expect(thorough.window.reason).toBe('thorough true was passed');
  });

  it('regression: clean restarts never turn the short window on (nothing compared, nothing proven)', async () => {
    env = await setup({ rcon: false, bridge: true });
    for (let i = 0; i < 3; i++) {
      startOk();
      const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
      expect(r.window.mode).toBe('full');
      if (i > 0) expect(r.window.reason).toMatch(/not conclusive.*3 are needed/);
      ageLastRestart();
    }
  });

  it('regression: a bridge ring overflow without the file covering it is INCOMPLETE, not PASS', async () => {
    env = await setup({ rcon: false, bridge: true });
    startOk();
    const base = env.onCommand;
    env.onCommand = (cmd) => {
      // The ring overflows while the resource starts: the next events read reports the loss.
      if (cmd === 'ensure myres') env.bridgeDropNext = 2500;
      return base(cmd);
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(r.status).toBe('INCOMPLETE');
    expect(r.bridgeRingOverflow).toBe(2500);
    expect(r.coverage).toMatch(/fxserver\.log did not cover them/);
  });

  it('a file error the bridge never delivered marks a bridge gap, keeps fast mode off for the session and says so', async () => {
    env = await setup({ rcon: false, bridge: true });
    startOk();
    await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    // After that restart returned, fxserver.log gets an error line the bridge never saw.
    appendFileSync(env.log, '[script:myres] SCRIPT ERROR: @myres/server/native.lua:4: engine side error\n');
    ageLastRestart();
    startOk();
    const r2 = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(r2.window.mode).toBe('full');
    expect(r2.window.reason).toMatch(/bridge gap/);
    expect(r2.bridgeGap).toMatch(/never the bridge channel/);
    expect(r2.coverage).toMatch(/bridge gap was flagged/);

    ageLastRestart();
    startOk();
    const r3 = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(r3.window.mode).toBe('full');
    expect(r3.window.reason).toMatch(/bridge gap was flagged earlier/);
    expect(r3.bridgeGap).toBeDefined();
  });

  it('a file-only error inside the window also marks the gap', async () => {
    env = await setup({ rcon: false, bridge: true });
    startOk();
    const base = env.onCommand;
    env.onCommand = (cmd) => {
      const out = base(cmd);
      if (cmd === 'ensure myres') appendFileSync(env.log, '[script:myres] Warning: only in the file\n');
      return out;
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(r.bridgeGap).toMatch(/never the bridge channel/);
  });

  it('false-PASS case: an error after the short window shows up at the top of the next verifying tool, once', async () => {
    env = await setup({ rcon: false, bridge: true });
    startOk();
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(r.status).toBe('PASS');
    // A Wait(3000) thread fails after the window closed.
    pushBridge('console', 'SCRIPT ERROR: @myres/server/main.lua:12: late thread failed', 'error', { channel: 'script:myres' });
    const text = await lateErrorsText(env.ctx);
    expect(text).toMatch(/^LATE ERRORS from earlier calls/);
    expect(text).toMatch(/Earlier call: restart_and_verify myres \(verdict PASS/);
    expect(text).toMatch(/late thread failed/);
    expect(await lateErrorsText(env.ctx)).toBeUndefined();
  });

  it('false-PASS case: an error only in fxserver.log after the window is kept in the ledger', async () => {
    env = await setup({ rcon: false, bridge: true });
    startOk();
    await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    appendFileSync(env.log, '[script:myres] SCRIPT ERROR: @myres/server/main.lua:30: file only\n');
    await collectLate(env.ctx);
    const e = takeLate(env.ctx);
    expect(e).toHaveLength(1);
    expect(e[0]!.errors[0]!.text).toMatch(/file only/);
  });

  it('a start that hangs after Starting is reported once the bridge confirms "starting", well before the timeout', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.resourceStates = { myres: 'starting' };
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
      return '';
    };
    const t = Date.now();
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 15000, hungStartMs: 400 });
    expect(Date.now() - t).toBeLessThan(3000);
    expect(r.status).toBe('TIMEOUT');
    expect(r.hungStart).toBe(true);
    expect(r.window.endedBy).toBe('hung-start');
    expect(r.notes.join('\n')).toMatch(/hung start: the bridge reported "Starting resource myres"/);
  });

  it('a possibly hung start the bridge cannot confirm waits for the normal timeout', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
      return '';
    };
    const t = Date.now();
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 1500, hungStartMs: 300 });
    expect(Date.now() - t).toBeGreaterThanOrEqual(1500);
    expect(r.status).toBe('TIMEOUT');
    expect(r.hungStart).toBeUndefined();
    expect(r.notes.join('\n')).toMatch(/no "Started resource myres" within 1500 ms/);
  });

  it('when the bridge says the resource is started, the late Started event is not a hang', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.resourceStates = { myres: 'started' };
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 4000, hungStartMs: 300 });
    expect(r.status).toBe('PASS');
    expect(r.startSignal).toMatch(/bridge/);
    expect(r.hungStart).toBeUndefined();
  });
});

/** The four canary lines as the bridge prints them: to its own event ring and, a little later, to fxserver.log. */
function printCanary(nonce: string, over: { skipBridge?: string; skipFile?: string } = {}): void {
  const none = (id: string, skip: string | undefined): boolean => skip === 'all' || id === skip;
  const note = ' (printed by the MCP server canary check, not a real %s)';
  const lines: { id: string; level: 'warn' | 'error'; text: string }[] = [
    { id: 'warn-1', level: 'warn', text: `Warning: MCP-CANARY ${nonce} warn-1${note.replace('%s', 'warning')}` },
    { id: 'warn-2', level: 'warn', text: `Warning: MCP-CANARY ${nonce} warn-2${note.replace('%s', 'warning')}` },
    { id: 'error-1', level: 'error', text: `SCRIPT ERROR: @mcp_bridge/canary.lua:1: MCP-CANARY ${nonce} error-1${note.replace('%s', 'error')}` },
    { id: 'error-2', level: 'error', text: `SCRIPT ERROR: @mcp_bridge/canary.lua:2: MCP-CANARY ${nonce} error-2${note.replace('%s', 'error')}` },
  ];
  for (const l of lines) {
    if (!none(l.id, over.skipBridge)) pushBridge('console', l.text, l.level, { channel: 'script:mcp_bridge', resource: 'mcp_bridge' });
    if (!none(l.id, over.skipFile)) appendFileSync(env.log, `[script:mcp_bridge] ${l.text}\n`);
  }
}

describe('quiet window extended only by relevant lines', () => {
  function startOk2(extra: () => void = () => undefined): void {
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
        extra();
        pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
        appendFileSync(env.log, '[           resources] Starting resource myres\n[           resources] Started resource myres\n');
      }
      return '';
    };
  }

  it('chatter of another resource does not stretch the window, the result says how it ended', async () => {
    env = await setup({ rcon: false, bridge: true });
    startOk2();
    // Another resource prints every 100 ms for the whole test: it used to keep the window open until the cap.
    const timer = setInterval(() => pushBridge('console', 'tick from other', 'info', { channel: 'script:otherres', resource: 'otherres' }), 100);
    try {
      const t = Date.now();
      const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 600, pollMs: 50, timeoutMs: 5000 });
      const took = Date.now() - t;
      expect(r.status).toBe('PASS');
      expect(r.window.endedBy).toBe('quiet');
      expect(took).toBeLessThan(1500);
      expect(r.window.quiet?.ignoredLines).toBeGreaterThan(0);
      expect(r.window.quiet?.ended).toMatch(/ended quiet/);
      expect(r.coverage).toMatch(/did not extend it/);
    } finally {
      clearInterval(timer);
    }
  });

  it('an error of an unrelated resource does not extend it, a warning of no resource does', async () => {
    env = await setup({ rcon: false, bridge: true });
    startOk2();
    const w = setTimeout(() => pushBridge('console', 'Warning: something in the core', 'warn', { channel: 'citizen-server-impl' }), 350);
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 500, pollMs: 50, timeoutMs: 5000 });
    clearTimeout(w);
    expect(r.window.quiet?.extendedBy.unattributed).toBeGreaterThanOrEqual(1);
    expect(r.window.quiet?.relatedKnown).toBe(true);
  });
});

describe('quick restarts and the fxserver.log lag', () => {
  const fileBlock = (err: boolean): string =>
    [
      '[           resources] Stopping resource myres',
      '[citizen-scripting-] Creating script environments for myres',
      ...(err ? ['[      script:myres] SCRIPT ERROR: @myres/client.lua:1: TRAP top-level error', '[      script:myres] > fn (@myres/client.lua:1)'] : []),
      '[           resources] Started resource myres',
      '',
    ].join('\n');
  const bridgeBlock = (err: boolean): void => {
    pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
    if (err) pushBridge('console', 'SCRIPT ERROR: @myres/client.lua:1: TRAP top-level error', 'error', { channel: 'script:myres', resource: 'myres' });
    pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
  };

  it('regression (live): the failed run that flushes late is not blamed on the next clean restart, and is no bridge gap', async () => {
    env = await setup({ rcon: false, bridge: true });
    // Run 1 fails. Its file copy is not flushed before run 2 begins (txAdmin writes about every 5 s).
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') bridgeBlock(true);
      return '';
    };
    const first = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(first.status).toBe('FAIL');
    // Run 2 is clean. The file now gets run 1's block, and run 2's block a moment later.
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        appendFileSync(env.log, fileBlock(true));
        bridgeBlock(false);
        setTimeout(() => appendFileSync(env.log, fileBlock(false)), 150);
      }
      return '';
    };
    const second = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 600, pollMs: 50, timeoutMs: 3000 });
    expect(second.status).toBe('PASS');
    expect(second.errors).toEqual([]);
    expect(second.bridgeGap).toBeUndefined();
    expect(sessionOf(env.ctx).bridgeGap).toBeUndefined();
    expect(second.notes.join(' ')).toMatch(/earlier restart\(s\) of myres had not reached fxserver\.log/);
  });

  it('an error of the new start that only the file has still fails it after the skipped block', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') bridgeBlock(false);
      return '';
    };
    expect((await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 })).status).toBe('PASS');
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        appendFileSync(env.log, fileBlock(false));
        bridgeBlock(false);
        // The bridge missed this one: only the file has it, inside the new start's own block.
        setTimeout(() => appendFileSync(env.log, fileBlock(true)), 150);
      }
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 600, pollMs: 50, timeoutMs: 3000 });
    expect(r.status).toBe('FAIL');
    expect(r.errors[0]?.text).toMatch(/TRAP top-level error/);
  });

  it('file lines before this start are not counted when its own block is not in the file yet', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        // An old instance thread error that flushes after the mark, and no block of this start yet.
        appendFileSync(env.log, '[      script:myres] SCRIPT ERROR: @myres/client.lua:1: old thread error after 8 s\n');
        bridgeBlock(false);
      }
      return '';
    };
    const r = await restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    expect(r.status).toBe('PASS');
    expect(r.notes.join(' ')).toMatch(/printed before it/);
  });
});

describe('canary proof for the short window', () => {
  const age = (): void => {
    const s = sessionOf(env.ctx);
    if (s.pending) s.pending.endedAt -= 20_000;
    if (s.canary.sentAt !== undefined) s.canary.sentAt -= 20_000;
  };
  function startQuiet(): void {
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
        pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
        appendFileSync(env.log, '[           resources] Starting resource myres\n[           resources] Started resource myres\n');
      }
      return '';
    };
  }
  const go = (extra: Record<string, unknown> = {}) => restartAndVerify(env.ctx, { resource: 'myres', settleMs: 300, pollMs: 50, timeoutMs: 3000, ...extra });

  it('the canary starts with the first restart and proves the channel at once: the first restart already gets the short window, canary lines never show up in results', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCanary = (n) => printCanary(n);
    startQuiet();
    const first = await go();
    expect(sessionOf(env.ctx).canaryProven).toBe(true);
    expect(first.window.mode).toBe('fast');
    expect(first.window.reason).toMatch(/canary lines proved the bridge channel/);
    const second = await go();
    expect(second.window.mode).toBe('fast');
    expect(env.canaryCalls).toBe(1);
    for (const r of [first, second]) {
      expect(JSON.stringify(r)).not.toMatch(/MCP-CANARY/);
      expect(r.errors).toEqual([]);
      expect(r.unrelated).toEqual([]);
    }
    expect(fastProvenForTest()).toBe(true);
  });

  /** Canary lines that reach the bridge ring at once and fxserver.log only after `fileDelayMs`, as txAdmin flushes. */
  function lateFileCanary(fileDelayMs: number | undefined): void {
    env.onCanary = (n) => {
      printCanary(n, { skipFile: 'all' });
      if (fileDelayMs !== undefined) setTimeout(() => printCanary(n, { skipBridge: 'all' }), fileDelayMs);
    };
  }

  it('a canary that is only sent starts a tentative fast window, and the proof landing before its end keeps it fast', async () => {
    env = await setup({ rcon: false, bridge: true });
    lateFileCanary(400);
    startQuiet();
    const first = await go({ settleMs: 1200 });
    expect(first.window.mode).toBe('fast');
    expect(first.window.reason).toMatch(/tentative/);
    expect(first.window.reason).toMatch(/proof was confirmed before the fast window ended/);
    expect(sessionOf(env.ctx).canaryProven).toBe(true);
    expect(JSON.stringify(first)).not.toMatch(/MCP-CANARY/);
  });

  it('a canary still missing at the fast end downgrades to the full window, measured from the last extending line', async () => {
    env = await setup({ rcon: false, bridge: true });
    lateFileCanary(undefined);
    startQuiet();
    const first = await go({ settleMs: 600 });
    expect(first.window.mode).toBe('full');
    expect(first.window.reason).toMatch(/proof was still missing/);
    // The full quiet period counts from the start signal: the window was not cut short by the switch.
    expect(first.window.watchedAfterStartMs).toBeGreaterThanOrEqual(580);
    expect(sessionOf(env.ctx).bridgeGap).toBeUndefined();
    expect(sessionOf(env.ctx).canaryProven).toBe(false);
  });

  it('a rate limited canary is final: full window that says so, no gap, and no second request before retryAfter', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.canaryRateLimited = true;
    startQuiet();
    const first = await go();
    expect(first.window.mode).toBe('full');
    expect(first.window.reason).toMatch(/rate limited/);
    const second = await go();
    expect(second.window.mode).toBe('full');
    expect(env.canaryCalls).toBe(1);
    expect(sessionOf(env.ctx).canary.status).toBe('rate_limited');
    expect(sessionOf(env.ctx).bridgeGap).toBeUndefined();
  });

  it('a canary line a foreign resource prints with any nonce is not hidden', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCanary = (n) => printCanary(n);
    startQuiet();
    await go();
    const foreign = 'ffffffffffffffff';
    expect(isCanary({ text: `Warning: MCP-CANARY ${foreign} warn-1`, channel: 'script:evil', resource: 'evil' })).toBe(false);
  });

  it('a different boot id of the bridge drops the proof: full window at the next restart, new canary asked for', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.bootId = 'aaaaaaaaaaaaaaaa';
    env.onCanary = (n) => printCanary(n);
    startQuiet();
    const first = await go();
    expect(first.window.mode).toBe('fast');
    expect(sessionOf(env.ctx).proofBootId).toBe('aaaaaaaaaaaaaaaa');
    env.bootId = 'bbbbbbbbbbbbbbbb';
    lateFileCanary(undefined);
    const second = await go({ settleMs: 400 });
    expect(second.window.mode).toBe('full');
    expect(second.window.reason).toMatch(/boot id changed/);
    expect(env.canaryCalls).toBe(2);
  });

  it('review: a bridge that restarts after the precheck (new boot id) makes the fast end downgrade to the full window', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.bootId = 'aaaaaaaaaaaaaaaa';
    env.onCanary = (n) => printCanary(n);
    startQuiet();
    const first = await go();
    expect(first.window.mode).toBe('fast');
    lateFileCanary(undefined);
    const quiet = env.onCommand;
    env.onCommand = (cmd) => {
      const out = quiet(cmd);
      // The bridge restarts while this window runs: the precheck still saw the old boot id.
      if (cmd === 'ensure myres') env.bootId = 'bbbbbbbbbbbbbbbb';
      return out;
    };
    const second = await go({ settleMs: 600 });
    expect(second.window.mode).toBe('full');
    expect(second.window.reason).toMatch(/checked once more and did not hold/);
    expect(second.window.watchedAfterStartMs).toBeGreaterThanOrEqual(580);
    expect(fastProven(env.ctx)).toBe(false);
  });

  it('review: fastProvenFresh drops a proof of an earlier bridge run and keeps a current one', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.bootId = 'aaaaaaaaaaaaaaaa';
    env.onCanary = (n) => printCanary(n);
    startQuiet();
    await go();
    expect(await fastProvenFresh(env.ctx)).toBe(true);
    env.bootId = 'cccccccccccccccc';
    lateFileCanary(undefined);
    expect(await fastProvenFresh(env.ctx)).toBe(false);
    expect(fastProven(env.ctx)).toBe(false);
  });

  it('an event counter that went back (old bridge without a boot id) drops the proof as well', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCanary = (n) => printCanary(n);
    startQuiet();
    const first = await go();
    expect(first.window.mode).toBe('fast');
    // The bridge restarted: its ring starts again.
    env.bridgeEvents.length = 0;
    lateFileCanary(undefined);
    const second = await go({ settleMs: 400 });
    expect(second.window.mode).toBe('full');
    expect(second.window.reason).toMatch(/went back/);
  });

  it('thorough, an old bridge without the route and server JS stay on the full window', async () => {
    env = await setup({ rcon: false, bridge: true });
    startQuiet();
    await go();
    await sessionOf(env.ctx).canaryTask;
    expect(sessionOf(env.ctx).canary.status).toBe('unsupported');
    age();
    const r = await go();
    expect(r.window.mode).toBe('full');
    expect(r.window.reason).toMatch(/not conclusive/);
  });

  it('a canary line that reached fxserver.log but not the bridge is a gap: fast mode off for the session', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCanary = (n) => printCanary(n, { skipBridge: 'error-2' });
    startQuiet();
    await go();
    await sessionOf(env.ctx).canaryTask;
    age();
    const r = await go();
    expect(r.window.mode).toBe('full');
    expect(sessionOf(env.ctx).bridgeGap).toMatch(/canary lines reached fxserver.log but not the bridge/);
    expect(sessionOf(env.ctx).canaryProven).toBe(false);
    expect(r.bridgeGap).toBeDefined();
  });

  it('canary proof only counts while no real gap shows up: a later real gap turns it off', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCanary = (n) => printCanary(n);
    startQuiet();
    await go();
    await sessionOf(env.ctx).canaryTask;
    age();
    const second = await go();
    expect(second.window.mode).toBe('fast');
    // A real warning that only the file has.
    appendFileSync(env.log, '[script:myres] Warning: only in the file\n');
    age();
    const third = await go();
    expect(third.window.mode === 'fast' || third.window.mode === 'full').toBe(true);
    age();
    const fourth = await go();
    expect(fourth.window.mode).toBe('full');
    expect(sessionOf(env.ctx).bridgeGap).toMatch(/never the bridge channel/);
    expect(fastProvenForTest()).toBe(false);
  });

  it('in a proven session a restart right after the previous one keeps the short window, and its deferred check still finds a gap later', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCanary = (n) => printCanary(n);
    startQuiet();
    await go();
    await sessionOf(env.ctx).canaryTask;
    age();
    const proven = await go();
    expect(proven.window.mode).toBe('fast');
    const markAfterProof = sessionOf(env.ctx).pending!.mark;
    // Live: restarts sent less than 8 s after the previous one always took the full 11 s window.
    const quick = await go();
    expect(quick.window.mode).toBe('fast');
    expect(quick.window.reason).toMatch(/not due yet/);
    // The waiting check kept the older mark, so it covers both restarts.
    expect(sessionOf(env.ctx).pending!.mark).toEqual(markAfterProof);
    // A warning that only the file has, printed during the quick restarts, is still found once the check runs.
    appendFileSync(env.log, '[script:myres] Warning: only in the file after quick restarts\n');
    age();
    const later = await go();
    expect(later.window.mode).toBe('full');
    expect(sessionOf(env.ctx).bridgeGap).toMatch(/only in the file after quick restarts/);
  });

  it('quick restarts cannot put the deferred check off for good', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCanary = (n) => printCanary(n);
    startQuiet();
    await go();
    await sessionOf(env.ctx).canaryTask;
    age();
    expect((await go()).window.mode).toBe('fast');
    expect((await go()).window.mode).toBe('fast');
    // The chain of waiting checks started more than a minute ago: the next quick restart waits for the check again.
    sessionOf(env.ctx).pending!.firstEndedAt! -= 61_000;
    const r = await go();
    expect(r.window.mode).toBe('full');
    expect(r.window.reason).toMatch(/not conclusive/);
  });
});

function fastProvenForTest(): boolean {
  return fastProven(env.ctx);
}

describe('refresh only when the resource folder changed', () => {
  it('a second restart with the same manifest and files skips refresh, a new file or manifest edit refreshes again', async () => {
    env = await setup({ rcon: true, bridge: false });
    const cmds: string[] = [];
    env.onCommand = (cmd) => {
      cmds.push(cmd);
      if (cmd === 'ensure myres') return 'Started resource myres';
      return '';
    };
    const go = () => restartAndVerify(env.ctx, { resource: 'myres', settleMs: 200, pollMs: 50, timeoutMs: 3000 });
    await go();
    const second = await go();
    expect(cmds.filter((c) => c === 'refresh')).toHaveLength(1);
    expect(second.notes.join(' ')).toMatch(/refresh skipped/);
    // A script edit alone needs no refresh.
    write(join(env.dir, 'resources', '[test]', 'myres', 'server', 'main.lua'), 'local x = 2\n');
    await go();
    expect(cmds.filter((c) => c === 'refresh')).toHaveLength(1);
    // A new file does.
    write(join(env.dir, 'resources', '[test]', 'myres', 'server', 'extra.lua'), 'local y = 1\n');
    await go();
    expect(cmds.filter((c) => c === 'refresh')).toHaveLength(2);
    // So does a manifest edit.
    write(join(env.dir, 'resources', '[test]', 'myres', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_scripts { 'server/*.lua' }\n");
    await go();
    expect(cmds.filter((c) => c === 'refresh')).toHaveLength(3);
  }, 40_000);
});

describe('the manifest is re-read on every restart', () => {
  it('a server JS file added after the first scan gets the full JS rule at the next restart', async () => {
    env = await setup({ rcon: true, bridge: false });
    env.onCommand = (cmd) => (cmd === 'ensure myres' ? 'Started resource myres' : '');
    const go = () => restartAndVerify(env.ctx, { resource: 'myres', settleMs: 200, pollMs: 50, timeoutMs: 3000 });
    const first = await go();
    expect(first.notes.join(' ')).not.toMatch(/server JS/);
    write(join(env.dir, 'resources', '[test]', 'myres', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'server/main.lua'\nserver_script 'server/x.js'\n");
    write(join(env.dir, 'resources', '[test]', 'myres', 'server', 'x.js'), 'console.log(1)\n');
    const second = await go();
    expect(second.notes.join(' ')).toMatch(/server JS/);
    expect(second.window.mode).toBe('full');
  }, 30_000);

  it('a client_script added after the first scan makes the client start expected', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.players = [{ id: 1, name: 'dev' }];
    env.onCommand = (cmd) => {
      if (cmd === 'ensure myres') {
        pushBridge('resource', 'Starting resource myres', 'info', { channel: 'resources', resource: 'myres' });
        pushBridge('resource', 'Started resource myres', 'info', { channel: 'resources', resource: 'myres' });
      }
      return '';
    };
    const go = () => restartAndVerify(env.ctx, { resource: 'myres', settleMs: 200, pollMs: 50, timeoutMs: 3000 });
    const first = await go();
    expect(first.clientStart).toBeUndefined();
    write(join(env.dir, 'resources', '[test]', 'myres', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'server/main.lua'\nclient_script 'c.lua'\n");
    write(join(env.dir, 'resources', '[test]', 'myres', 'c.lua'), 'local b = 2\n');
    const second = await go();
    expect(second.clientStart).toBe('not seen');
    expect(second.status).toBe('INCOMPLETE');
  }, 30_000);
});

describe('deferWindow: the window keeps running after an early return', () => {
  const startsAt = (extra: () => void = () => undefined, res = 'myres'): void => {
    env.onCommand = (cmd) => {
      if (cmd === `ensure ${res}`) {
        pushBridge('resource', `Starting resource ${res}`, 'info', { channel: 'resources', resource: res });
        pushBridge('resource', `Started resource ${res}`, 'info', { channel: 'resources', resource: res });
        appendFileSync(env.log, `[           resources] Starting resource ${res}\n[           resources] Started resource ${res}\n`);
        extra();
      }
      return '';
    };
  };
  const bridgeError = (res: string, text: string): void => {
    pushBridge('console', `SCRIPT ERROR: @${res}/server/main.lua:5: ${text}`, 'error', { channel: `script:${res}`, resource: res });
    appendFileSync(env.log, `[script:${res}] SCRIPT ERROR: @${res}/server/main.lua:5: ${text}\n`);
  };
  const go = (extra: Record<string, unknown> = {}, res = 'myres') => restartAndVerify(env.ctx, { resource: res, settleMs: 1500, pollMs: 50, timeoutMs: 5000, ...extra });

  it('clean case: returns about 500 ms after the start, the window finishes in the background and gives the same final result', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCanary = (n) => printCanary(n);
    startsAt();
    const t0 = Date.now();
    const early = await go({ deferWindow: true });
    const earlyMs = Date.now() - t0;
    const pw = pendingWindowOf(early);
    expect(pw).toBeDefined();
    expect(early.status).toBe('PASS');
    expect(early.window.endedBy).toBe('deferred');
    expect(earlyMs).toBeLessThan(1300);
    const final = await pw!.done;
    expect(final.status).toBe('PASS');
    expect(final.window.endedBy).toBe('quiet');
    expect(final.window.watchedAfterStartMs).toBeGreaterThanOrEqual(1400);
    expect(final.elapsedMs).toBeGreaterThan(earlyMs);
    expect(pw!.result).toBe(final);
    // The same restart without deferWindow blocks for the whole window and has no pending part.
    startsAt();
    const blocking = await go();
    expect(pendingWindowOf(blocking)).toBeUndefined();
    expect(blocking.window.watchedAfterStartMs).toBeGreaterThanOrEqual(1400);
  }, 30_000);

  it('an error 1 s after the start, while the next step would run, makes the restart FAIL, attributed to the restart', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCanary = (n) => printCanary(n);
    startsAt(() => void setTimeout(() => bridgeError('myres', 'late boom'), 1000));
    const early = await go({ deferWindow: true, settleMs: 3000 });
    expect(early.status).toBe('PASS');
    const final = await pendingWindowOf(early)!.done;
    expect(final.status).toBe('FAIL');
    expect(final.errors).toHaveLength(1);
    expect(final.errors[0]!.text).toMatch(/late boom/);
    expect(final.window.endedBy).toBe('early-fail');
  }, 30_000);

  it('first restart of a session (canary unsupported, full window) still gets the full coverage', async () => {
    env = await setup({ rcon: false, bridge: true });
    startsAt(() => void setTimeout(() => bridgeError('myres', 'late boom in the full window'), 1200));
    const early = await go({ deferWindow: true, settleMs: 1800 });
    const final = await pendingWindowOf(early)!.done;
    expect(final.window.mode).toBe('full');
    expect(final.status).toBe('FAIL');
    expect(final.errors[0]!.text).toMatch(/full window/);
    expect(sessionOf(env.ctx).watching).toBe(0);
  }, 30_000);

  it('a resource with server JS is covered for its full rule: a STDERR rejection 3 s after the start still fails it', async () => {
    env = await setup({ rcon: false, bridge: true });
    write(join(env.dir, 'resources', '[test]', 'jsres', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'trap.js'\n");
    write(join(env.dir, 'resources', '[test]', 'jsres', 'trap.js'), '// trap\n');
    startsAt(
      () =>
        void setTimeout(
          () => appendFileSync(env.log, ['║              STDERR║ (node:1) UnhandledPromiseRejectionWarning: Error: JS boom', '║              STDERR║     at @jsres/trap.js:3:9', ''].join('\n')),
          3000,
        ),
      'jsres',
    );
    const t0 = Date.now();
    const early = await go({ deferWindow: true, settleMs: 300 }, 'jsres');
    expect(Date.now() - t0).toBeLessThan(2500);
    const final = await pendingWindowOf(early)!.done;
    expect(final.status).toBe('FAIL');
    expect(final.errors[0]).toMatchObject({ file: '@jsres/trap.js', line: 3 });
    expect(final.window.watchedAfterStartMs).toBeGreaterThanOrEqual(3000);
  }, 40_000);

  it('runTests, a missing client start and an error before the grace keep the restart blocking', async () => {
    env = await setup({ rcon: false, bridge: true });
    env.onCanary = (n) => printCanary(n);
    startsAt();
    const tests = await go({ deferWindow: true, runTests: true, settleMs: 400 });
    expect(pendingWindowOf(tests)).toBeUndefined();
    // An error right at the start: FAIL at once, nothing deferred.
    startsAt(() => bridgeError('myres', 'boom at start'));
    const failing = await go({ deferWindow: true, settleMs: 400 });
    expect(pendingWindowOf(failing)).toBeUndefined();
    expect(failing.status).toBe('FAIL');
  }, 30_000);
});

describe('serverOnly flag of the restart result', () => {
  it('true when the resource has client code and the client start was not seen, status stays PASS', async () => {
    env = await setup({ rcon: false, bridge: true });
    write(join(env.dir, 'resources', '[test]', 'clires', 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 's.lua'\nclient_script 'c.lua'\n");
    write(join(env.dir, 'resources', '[test]', 'clires', 's.lua'), 'local a = 1\n');
    write(join(env.dir, 'resources', '[test]', 'clires', 'c.lua'), 'local b = 2\n');
    let clientStarts = false;
    env.onCommand = (cmd) => {
      if (cmd === 'ensure clires' || cmd === 'ensure myres') {
        const res = cmd.slice(7);
        pushBridge('resource', `Starting resource ${res}`, 'info', { channel: 'resources', resource: res });
        pushBridge('resource', `Started resource ${res}`, 'info', { channel: 'resources', resource: res });
        if (clientStarts && res === 'clires') setTimeout(() => pushBridge('resource', 'client Started resource clires', 'info', { channel: 'client:1', resource: 'clires' }), 100);
      }
      return '';
    };
    const go = (resource: string) => restartAndVerify(env.ctx, { resource, settleMs: 300, pollMs: 50, timeoutMs: 3000 });
    const noPlayer = await go('clires');
    expect(noPlayer.status).toBe('PASS');
    expect(noPlayer.serverOnly).toBe(true);
    const serverOnlyRes = await go('myres');
    expect(serverOnlyRes.status).toBe('PASS');
    expect(serverOnlyRes.serverOnly).toBe(false);
    env.players = [{ id: 1, name: 'dev' }];
    clientStarts = true;
    const seen = await go('clires');
    expect(seen.status).toBe('PASS');
    expect(seen.clientStart).toBe('bridge (client event)');
    expect(seen.serverOnly).toBe(false);
  }, 30_000);
});
