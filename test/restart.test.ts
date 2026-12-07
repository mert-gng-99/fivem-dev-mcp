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
import { restartAndVerify } from '../src/restart.js';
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
        send({ ok: true, events: evs, next: evs.length ? evs.at(-1)!.seq + 1 : since > 0 ? since : nextSeq, dropped: 0 });
      } else if (url.pathname === '/mcp_bridge/ping') {
        send({ ok: true, bridge: 'mcp_bridge', version: 1, serverTime: Date.now(), players: env.players });
      } else if (url.pathname === '/mcp_bridge/resources' && env.resourceStates) {
        send({ ok: true, resources: Object.entries(env.resourceStates).map(([name, state]) => ({ name, state, path: '' })) });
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
});
