import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import luaparse from 'luaparse';

const root = join(import.meta.dirname, '..', 'resource', 'mcp_bridge');

function luaFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...luaFiles(p));
    else if (name.endsWith('.lua')) out.push(p);
  }
  return out;
}

describe('mcp_bridge Lua sources', () => {
  const files = luaFiles(root);

  it('finds the expected files', () => {
    const rel = files.map((f) => f.slice(root.length + 1).replaceAll('\\', '/')).sort();
    expect(rel).toEqual([
      'client/main.lua',
      'client/world.lua',
      'fxmanifest.lua',
      'lib/mcptest.lua',
      'server/frameworks/esx.lua',
      'server/frameworks/inventory.lua',
      'server/frameworks/ox.lua',
      'server/frameworks/qb.lua',
      'server/frameworks/qbx.lua',
      'server/frameworks/registry.lua',
      'server/main.lua',
      'shared/util.lua',
    ]);
  });

  for (const file of files) {
    it(`parses ${file.slice(root.length + 1)}`, () => {
      const src = readFileSync(file, 'utf8');
      expect(() => luaparse.parse(src, { luaVersion: '5.3' })).not.toThrow();
    });
  }

  describe('security layer (static)', () => {
    const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
    const main = read('server/main.lua');
    const mainLower = main.toLowerCase();
    const util = read('shared/util.lua');
    const client = read('client/main.lua');

    for (const needle of [
      'too_many_failures',
      'dev_mode_off',
      'dev_locked',
      'target_untrusted',
      'command_refused',
      'weak_token',
      'x-forwarded',
      'mcp_bridge_trust_linklocal',
      'x-mcp-local-addrs',
      'mcp_bridge_dev',
      'mcp_bridge_allow_os',
    ]) {
      it(`server/main.lua mentions ${needle}`, () => {
        expect(mainLower.includes(needle) || util.toLowerCase().includes(needle)).toBe(true);
      });
    }

    it('server/main.lua itself handles the headers and lock codes', () => {
      for (const needle of ['too_many_failures', 'dev_mode_off', 'dev_locked', 'target_untrusted', 'command_refused', 'weak_token', 'mcp_bridge_trust_linklocal', 'x-mcp-local-addrs']) {
        expect(mainLower).toContain(needle);
      }
      expect(util.toLowerCase()).toContain("'x-forwarded'");
    });

    it('proxy detection works on header name prefixes, and a proxy setup in server.cfg disables the bridge', () => {
      for (const p of ["'x-forwarded'", "'x-real'", "'x-original'", "'x-client'", "'x-originating'", "'cf-'", "'fastly-'"]) {
        expect(util).toContain(p);
      }
      expect(util).toContain('for k in pairs(headers) do');
      for (const cv of ['sv_proxyIPRanges', 'sv_forceIndirectListing']) expect(util).toContain(cv);
      expect(main).toContain("reason = 'proxy_setup'");
    });

    it('a missing token is not counted and the correct token works during the lock', () => {
      const missing = main.indexOf("'missing X-MCP-Token'");
      const lockCheck = main.indexOf('local locked = lockRemaining()');
      const compare = main.indexOf("if not constantTimeEq(given, GetConvar('mcp_bridge_token', '')) then");
      expect(missing).toBeGreaterThan(0);
      expect(compare).toBeGreaterThan(missing);
      // The lock is only consulted for a wrong token, after the comparison.
      expect(lockCheck).toBeGreaterThan(compare);
      expect(main.slice(missing - 200, missing)).not.toContain('noteFailure');
    });

    it('pending client requests end when their player drops, and request ids are random', () => {
      const dropped = main.slice(main.indexOf("AddEventHandler('playerDropped'"));
      expect(dropped).toMatch(/p\.player == src/);
      expect(dropped).toMatch(/p\.drop\(\)/);
      expect(main).toMatch(/%08x%08x%08x%08x/);
      expect(main).not.toMatch(/math\.randomseed\(os\.time\(\)\)/);
    });

    it('exec chunks are instrumented with a time limit, and the client gets the same timeout', () => {
      // FiveM's Lua has no debug.sethook: the limit must not depend on it.
      expect(util).not.toMatch(/debug\.sethook\s*\(/);
      expect(util).toContain('function U.instrument(code, T)');
      expect(util).toContain("local fn, cerr = compileLimited('return ' .. code, '=mcp_exec', env)");
      expect(util).toContain("return compileLimited(chunk, chunkname or '=(load)', e)");
      expect(util).toContain("limiterOf[co] = newLimiter('chunk', timeoutMs)");
      expect(util).toContain('env.pcall = function');
      expect(util).toContain('env.CreateThread = function(f) return CreateThread(limitedThread(f)) end');
      expect(util).toContain('string.rep = function');
      expect(main).toContain('timeoutMs = timeoutMs }');
      expect(main).toContain('end, code, timeoutMs)');
      expect(client).toContain('{ timeoutMs = tonumber(timeoutMs) or 5000 }');
    });

    it('the sandbox wraps ExecuteCommand, hides secret convars and blocks writes, HTTP and InvokeNative', () => {
      expect(util).toMatch(/env\.ExecuteCommand = function\(cmd\)\s+if U\.guardCommand\(cmd, bridge\)/);
      expect(util).toContain('U.secretConvarName(cv)');
      expect(util).toContain('U.convarWriteRefused(cv)');
      expect(util).toContain('U.resourcePathAllowed(path)');
      for (const n of ['SaveResourceFile', 'StartResource', 'StopResource', 'PerformHttpRequest', 'SetHttpHandler']) {
        expect(util).toContain(`'${n}'`);
      }
      expect(util).toContain('InvokeNative = true');
    });

    it('util.lua blocks the dangerous names in the exec sandbox', () => {
      for (const name of ['io', 'package', 'debug', 'require', 'dofile', 'loadfile']) {
        expect(util).toContain(`'${name}'`);
      }
      expect(util).toContain('BLOCKED_NAMES');
    });

    it('client/main.lua ignores locally triggered exec/test events', () => {
      expect((client.match(/GetInvokingResource\(\) ~= nil/g) ?? []).length).toBeGreaterThanOrEqual(2);
    });

    it('the link-local pattern is only used behind the convar', () => {
      const lines = main.split(String.fromCharCode(10)).filter((l) => l.includes('169%.254'));
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain("convarTrue('mcp_bridge_trust_linklocal')");
      expect(util).not.toContain('169%.254');
    });

    it('touchesBridge is gone and the guard is used', () => {
      expect(main).not.toContain('touchesBridge');
      expect(main).toContain('guardBridgeCommand');
    });
  });
  describe('/world route (static)', () => {
    const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
    const main = read('server/main.lua');
    const util = read('shared/util.lua');
    const world = read('client/world.lua');
    const manifest = read('fxmanifest.lua');

    it('the /world handler is gated before the player and the spec are touched', () => {
      const start = main.indexOf("H.POST['/world']");
      expect(start).toBeGreaterThan(0);
      const next = main.indexOf('H.POST[', start + 10);
      const slice = main.slice(start, next === -1 ? undefined : next);
      expect(slice.indexOf('requireDev(ctx, true)')).toBeGreaterThan(0);
      expect(slice.indexOf('requireDev(ctx, true)')).toBeLessThan(slice.indexOf('resolvePlayer'));
      expect(slice.indexOf('resolvePlayer')).toBeLessThan(slice.indexOf('validateWorldSpec'));
      expect(slice.indexOf('validateWorldSpec')).toBeLessThan(slice.indexOf('callClient'));
      for (const n of ['world_busy', 'rate_limited', 'limit_reached', 'spec.method, spec.holdId = nil, nil', 'teleportMethod']) {
        expect(slice).toContain(n);
      }
      for (const code of ['world_busy', 'limit_reached', 'model_not_loaded', 'too_far', 'no_waypoint', 'target_unavailable']) {
        expect(main).toMatch(new RegExp(code + ' = 4\\d\\d'));
      }
      expect(main).toContain('worldLimits = U.WORLD_LIMITS');
      for (const n of ['IsPlayerAceAllowed', "c.resource == 'qb-core'", "'command.' .. name"]) expect(main).toContain(n);
      expect(main).toMatch(/features = \{[^}]*'world'/);
      expect(main).toMatch(/playerDropped[\s\S]{0,400}worldBusy\[src\] = nil/);
    });

    it('the client file is in the manifest and only takes server events', () => {
      expect(manifest).toContain("'client/world.lua'");
      expect(world).toContain("RegisterNetEvent('mcp_bridge:world'");
      for (const n of ['GetInvokingResource() ~= nil', 'validateWorldSpec', 'Wait(', 'onResourceStop']) expect(world).toContain(n);
    });

    it('every loop in the client file waits, and no code or free text is run', () => {
      const loops = [...world.matchAll(/\b(while|repeat)\b/g)];
      expect(loops.length).toBeGreaterThan(0);
      for (const l of loops) {
        const after = world.slice(l.index);
        const endAt = after.search(l[1] === 'repeat' ? /\buntil\b/ : /\bend\b/);
        expect(endAt).toBeGreaterThan(0);
        expect(after.slice(0, endAt)).toContain('Wait(');
      }
      for (const n of ['load(', 'loadstring', 'runChunk', 'InvokeNative', 'ExecuteCommand(spec', 'ExecuteCommand(body']) expect(world).not.toContain(n);
      // The only commands: the formatted tp or tpm text, the fixed release names, and the validated allow list command.
      const args = [...world.matchAll(/ExecuteCommand,\s*(\w+)/g)].map((m) => m[1]);
      expect(args.length).toBeGreaterThan(0);
      for (const a of args) expect(['text', 'relCmd', 'cmd']).toContain(a);
      expect(world).toContain("('tp %.3f %.3f %.3f')");
    });

    it('DeleteEntity is only reached through the spawned table', () => {
      const hits = world.match(/DeleteEntity\(/g) ?? [];
      expect(hits.length).toBe(1);
      const fnStart = world.indexOf('local function deleteSpawned');
      const fnEnd = world.indexOf('\nend', fnStart);
      expect(world.indexOf('DeleteEntity(')).toBeGreaterThan(fnStart);
      expect(world.indexOf('DeleteEntity(')).toBeLessThan(fnEnd);
      expect(world.slice(fnStart, fnEnd)).toContain('spawned[id]');
    });

    describe('live test and review fixes', () => {
      const fnBody = (src: string, name: string) => {
        const s = src.indexOf(`local function ${name}`);
        expect(s).toBeGreaterThanOrEqual(0);
        return src.slice(s, src.indexOf('\nend', s));
      };

      it('B1: fnum hands natives a float, and the world defaults are floats', () => {
        expect(fnBody(util, 'fnum')).toContain('return v + 0.0');
        expect(util).toContain("a.radius == nil and 30.0");
        expect(util).toContain("spec.rayLength == nil and 20.0");
        expect(util).toContain("spec.heading == nil and 0.0");
      });

      it('B5: the pitch loop builds on the last value it set, not on the read back value (they differ by an offset)', () => {
        expect(world).not.toContain('SetGameplayCamRelativePitch(GetGameplayCamRelativePitch()');
        const nudge = fnBody(world, 'nudgeCamera');
        expect(nudge).toContain('pitchCmd = math.max(-89.0, math.min(89.0, pitchCmd + ep))');
        expect(nudge).toContain('SetGameplayCamRelativePitch(pitchCmd, 1.0)');
        expect(world).toContain('nudgeCamera(ey, ep, i == 1)');
        expect(world.match(/SetGameplayCamRelativePitch\(/g)).toHaveLength(1);
      });

      it('B2: the camera ray reads the model only for a real entity type, inside try()', () => {
        expect(world).toContain("local model = t ~= 0 and try(GetEntityModel, ent) or nil");
      });

      it('B3: spawns are deleted on onResourceStop of the bridge itself', () => {
        expect(world).toMatch(/AddEventHandler\('onResourceStop', function\(name\)\s*if name ~= GetCurrentResourceName\(\) then return end[\s\S]{0,200}deleteSpawned/);
        expect(world).not.toContain("AddEventHandler('onClientResourceStop'");
      });

      it('review: a stored handle is only used after type, model and net id match', () => {
        const live = fnBody(world, 'liveHandle');
        for (const n of ['GetEntityType, e) == s.etype', 'GetEntityModel, e) or 0) == s.hash', 'NetworkGetNetworkIdFromEntity, e) == s.netId', 'spawned[id] = nil']) {
          expect(live).toContain(n);
        }
        const del = fnBody(world, 'deleteSpawned');
        expect(del.indexOf('liveHandle(id)')).toBeGreaterThan(0);
        expect(del.indexOf('liveHandle(id)')).toBeLessThan(del.indexOf('SetEntityAsMissionEntity'));
        expect(del).toContain("return 'gone'");
        // every other user of a stored handle goes through liveHandle too
        expect(fnBody(world, 'aliveCount')).toContain('liveHandle(id)');
        expect(fnBody(world, 'spawnIdOf')).toContain('liveHandle(id)');
        expect(world).toContain('e = liveHandle(aim.spawnId)');
        expect(world).not.toMatch(/spawned\[aim\.spawnId\]/);
        expect(world).toMatch(/etype = GetEntityType\(e\)/);
        expect(util).toMatch(/gone = 'strs'/);
      });

      it('review: the client teleport budget ends well before the server timeout', () => {
        const budget = Number(/TELEPORT_BUDGET_MS = (\d+)/.exec(world)?.[1]);
        const server = Number(/teleport = (\d+), waypoint/.exec(main)?.[1]);
        const cmdWait = Number(/isWp and (\d+) or (\d+)/.exec(world)?.[1]);
        expect(budget).toBeGreaterThan(cmdWait);
        expect(server - budget).toBeGreaterThanOrEqual(5000);
        expect(fnBody(world, 'nativeMove')).toContain('if GetGameTimer() > budgetEnd then break end');
      });

      it('live test: teleport reads the coords again within half a second and only counts a stable arrival', () => {
        const h = world.slice(world.indexOf('HANDLERS.teleport'), world.indexOf('HANDLERS.look'));
        // R1: the fixed Wait(500) became a per-frame wait that ends early once the entity has stopped and never runs longer.
        expect(h).not.toContain('Wait(500)');
        expect(h).toContain('waitSettled()');
        expect(h).toContain('and drift < 2.0');
        expect(util).toMatch(/settled = 'vec', drift = 'num'/);
        const w = fnBody(world, 'waitSettled');
        expect(world).toContain('local SETTLE_MIN_MS, SETTLE_QUIET_MS, SETTLE_MAX_MS = 300, 200, 500');
        expect(w).toContain('if elapsed >= SETTLE_MAX_MS then return end');
        expect(w).toContain('nt(HasCollisionLoadedAroundEntity(ent))');
        expect(w).toContain('not nt(IsEntityInAir(ent))');
        expect(w).toContain('now - movedAt >= SETTLE_QUIET_MS');
        expect(w).toContain('Wait(0)');
      });

      it('R1: the command wait polls every frame and qb-target skips the focus wait when it found no target', () => {
        const h = world.slice(world.indexOf('HANDLERS.teleport'), world.indexOf('HANDLERS.look'));
        expect(h).toMatch(/Wait\(0\)\s+arrived = reached\(\)/);
        expect(h).not.toMatch(/Wait\(100\)\s+arrived/);
        // qb-target is polled every frame while waiting for a target.
        expect(world).toMatch(/not success do[^]*?Wait\(0\)\s+success = nt\(/);
        expect(world).toContain("if spec.focus and not (spec.res == 'qb-target' and success == false) then");
      });

      it('review: teleport words from the client are reduced to fixed values, commandSkipped only comes from the server', () => {
        const s = util.slice(util.indexOf('function U.sanitizeWorld'));
        expect(s).toContain("if t.method ~= 'command' and t.method ~= 'native' then t.method = nil end");
        expect(s).toContain("if t.fallbackFrom ~= 'command' then t.fallbackFrom = nil end");
        expect(s).toContain('t.commandSkipped = nil');
      });
    });

    it('util.lua carries the caps and the sanitizer', () => {
      expect(util).toMatch(/WORLD_LIMITS = \{[^}]*maxAlive = 10/);
      expect(util).toMatch(/WORLD_LIMITS = \{[^}]*maxTargetHoldMs = 10000/);
      expect(util).toMatch(/WORLD_LIMITS = \{[^}]*maxSpawnDistance = 200/);
      expect(util).toContain('function U.validateWorldSpec');
      expect(util).toContain("kind == 'world'");
      expect(util).toContain("['+playerTarget'] = true");
    });
  });
  describe('/input route (static)', () => {
    const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
    const main = read('server/main.lua');
    const util = read('shared/util.lua');
    const client = read('client/main.lua');

    it('server/main.lua has the route, error codes and ping fields', () => {
      for (const n of ["'/input'", 'input_busy', 'rate_limited', 'command_unknown', 'features', 'inputLimits']) {
        expect(main).toContain(n);
      }
    });

    it('the /input handler is gated like /exec', () => {
      const start = main.indexOf("H.POST['/input']");
      expect(start).toBeGreaterThan(0);
      const next = main.indexOf('H.POST[', start + 10);
      const slice = main.slice(start, next === -1 ? undefined : next);
      expect(slice).toContain('requireDev(ctx, true)');
      expect(slice).toContain('resolvePlayer');
      expect(slice).toContain('validateInputSpec');
      expect(slice).toContain('guardClientCommand');
      expect(slice).toContain('guardBridgeCommand');
      expect(slice.indexOf('requireDev')).toBeLessThan(slice.indexOf('resolvePlayer'));
      expect(slice.indexOf('resolvePlayer')).toBeLessThan(slice.indexOf('validateInputSpec'));
    });

    it('the client handler accepts only server events, takes no code and always waits in loops', () => {
      const start = client.indexOf("RegisterNetEvent('mcp_bridge:input'");
      expect(start).toBeGreaterThan(0);
      const rest = client.slice(start + 10);
      const m = rest.search(/RegisterNetEvent|AddEventHandler/);
      const slice = client.slice(start, m === -1 ? undefined : start + 10 + m);
      for (const n of ['GetInvokingResource() ~= nil', 'validateInputSpec', 'Wait(']) expect(slice).toContain(n);
      for (const n of ['load(', 'runChunk', 'loadstring', 'InvokeNative']) expect(slice).not.toContain(n);
      const loops = [...slice.matchAll(/\b(while|repeat)\b/g)];
      expect(loops.length).toBeGreaterThan(0);
      for (const l of loops) {
        const after = slice.slice(l.index);
        const endRe = l[1] === 'repeat' ? /\buntil\b/ : /\bend\b/;
        const endAt = after.search(endRe);
        expect(endAt).toBeGreaterThan(0);
        expect(after.slice(0, endAt)).toContain('Wait(');
      }
      expect(slice).toContain('frames >= 240');
      expect(client).not.toMatch(/exports\(\s*'[^']*[iI]nput/);
    });

    it('util.lua has the input helpers and limits', () => {
      for (const n of ['validateInputSpec', 'guardClientCommand', 'maxHoldMs = 2000']) expect(util).toContain(n);
    });

    // Live test regression: IsNuiFocused returned the number 1 on build 3258, so `nui == true` always gave false.
    it('the client reads boolean natives through U.nativeTrue, which accepts true and non-zero numbers', () => {
      expect(util).toMatch(/function U\.nativeTrue\(v\)\s+return v == true or \(type\(v\) == 'number' and v ~= 0\)\s+end/);
      expect(client).toContain('out.nuiFocused = okN and U.nativeTrue(nui) or false');
      expect(client).toContain('out.pauseMenu = okP and U.nativeTrue(pause) or false');
      expect(client).not.toMatch(/\bnui == true\b/);
      expect(client).not.toMatch(/\bpause == true\b/);
      for (const n of ['IsControlPressed', 'IsControlJustPressed', 'IsDisabledControlJustPressed', 'IsControlJustReleased', 'IsDisabledControlJustReleased']) {
        expect(client).toContain(`U.nativeTrue(${n}(0, c))`);
        expect(client).not.toMatch(new RegExp(`(?<!nativeTrue\\()\\b${n}\\(0, c\\)`));
      }
    });
  });
  describe('/player route and framework adapters (static)', () => {
    const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
    const main = read('server/main.lua');
    const util = read('shared/util.lua');
    const manifest = read('fxmanifest.lua');
    const registry = read('server/frameworks/registry.lua');
    const fwFiles = ['registry', 'inventory', 'qb', 'qbx', 'esx', 'ox'].map((n) => [n, read(`server/frameworks/${n}.lua`)] as const);

    function handlerSlice(): string {
      const start = main.indexOf("H.POST['/player']");
      expect(start).toBeGreaterThan(0);
      const next = main.indexOf('H.POST[', start + 10);
      return main.slice(start, next === -1 ? undefined : next);
    }

    it('has /player and no /qb route, and the new error codes', () => {
      expect(main).not.toContain("'/qb'");
      expect(main).toContain("H.POST['/player']");
      for (const n of ['framework_unavailable', 'not_supported', 'player_not_loaded', 'lua_error']) expect(main).toContain(n);
      expect(main).not.toContain('qb_unavailable');
      expect(main).not.toContain('getQB');
      expect(main).toMatch(/framework_unavailable = 503/);
      expect(main).toMatch(/not_supported = 501/);
      expect(main).toMatch(/player_not_loaded = 409/);
    });

    it('/player keeps the dev gate before the player lookup, and the checks in contract order', () => {
      const s = handlerSlice();
      const order = ['requireDev(ctx, true)', 'resolvePlayer(body.player)', 'F.detect()', 'F.validGrade', 'adapter.handle', 'unsupported()', 'pcall(function()'];
      let last = -1;
      for (const n of order) {
        const i = s.indexOf(n);
        expect(i, n).toBeGreaterThan(last);
        last = i;
      }
      expect(s).toContain("'bad_request'");
      expect(s).toContain("'unknown_action'");
      // Only the catalog actions skip the gate.
      expect(s).toContain('if PLAYER_OPS[action] then');
      expect(s).toContain('U.toSafe(result)');
    });

    it('with no framework every write, item writes included, answers framework_unavailable', () => {
      const s = handlerSlice();
      const usable = s.slice(s.indexOf('local usable'), s.indexOf('if not usable then'));
      expect(usable).not.toContain('isItemWrite');
      expect(usable).toMatch(/else[\s\S]*usable = frameworkUp and fw\.name ~= 'none'\s+end/);
    });

    // Live regression: functions that come through an export are callable tables (type 'table' with __call), so a
    // type(x) == 'function' check made player get fail with "QB.Functions.GetPlayer is not available".
    it('framework adapters accept callable tables from exports, never a bare function type check', () => {
      expect(registry).toContain('function F.callable(v)');
      expect(registry).toMatch(/mt\.__call ~= nil/);
      expect(registry).toContain('not F.callable(t[key])');
      for (const [name, src] of fwFiles) {
        expect(/type\([^)]*\)\s*[~=]=\s*'function'/.test(src.replace("if type(v) == 'function' then return true end", '')), `${name}.lua`).toBe(false);
      }
    });

    it('coords are rounded to 2 decimals and qb-inventory adds check CanAddItem first', () => {
      expect(registry).toContain('x = round2(c.x), y = round2(c.y), z = round2(c.z)');
      const inv = read('server/frameworks/inventory.lua');
      const add = inv.slice(inv.indexOf('function qbi.add'), inv.indexOf('function qbi.remove'));
      expect(add.indexOf('CanAddItem')).toBeGreaterThan(0);
      expect(add.indexOf('CanAddItem')).toBeLessThan(add.indexOf(':AddItem('));
      expect(add).toContain("'inventory_full'");
    });

    it('ping reports the framework and the player feature', () => {
      expect(main).toContain('McpFramework.detect()');
      expect(main).toContain("features = { 'input', 'player', 'world', 'canary', 'bootid', 'flushmark' }");
      expect(main).not.toContain('qb_state');
      expect(main).toContain('mcp_bridge_framework');
      expect(main.split('\n')[5]).toContain('player actions');
    });

    it('fxmanifest lists the framework files in order, registry before main', () => {
      const order = ['registry', 'inventory', 'qb', 'qbx', 'esx', 'ox'].map((n) => manifest.indexOf(`server/frameworks/${n}.lua`));
      for (let i = 0; i < order.length; i++) {
        expect(order[i]).toBeGreaterThan(-1);
        if (i > 0) expect(order[i]).toBeGreaterThan(order[i - 1]);
      }
      expect(manifest.indexOf("'server/main.lua'")).toBeGreaterThan(order[order.length - 1]);
      expect(manifest.indexOf('shared/util.lua')).toBeLessThan(order[0]);
      expect(manifest).not.toContain("server_script 'server/main.lua'");
    });

    it('registry checks qbx_core before qb-core and reads the convar', () => {
      const order = registry.indexOf("'qbx', 'qb', 'esx', 'ox'");
      expect(order).toBeGreaterThan(0);
      expect(registry.indexOf("qbx = 'qbx_core'")).toBeLessThan(registry.indexOf("qb = 'qb-core'"));
      expect(registry.indexOf("qb = 'qb-core'")).toBeLessThan(registry.indexOf("esx = 'es_extended'"));
      expect(registry.indexOf("esx = 'es_extended'")).toBeLessThan(registry.indexOf("ox = 'ox_core'"));
      expect(registry).toContain('mcp_bridge_framework');
      expect(registry).toContain('McpFramework = McpFramework or {}');
      for (const n of ['onResourceStart', 'onResourceStop', 'coreCache']) expect(registry).toContain(n);
    });

    it('framework files stay free of dangerous calls and use pcall', () => {
      const banned: [string, RegExp][] = [
        ['ExecuteCommand', /ExecuteCommand/],
        ['os.', /\bos\./],
        ['io.', /\bio\./],
        ['CreateThread', /CreateThread/],
        ['while true', /while\s+true/],
        ['SetResourceKvp', /SetResourceKvp/],
        ['MySQL', /MySQL/],
        ['CreateJob', /CreateJob/],
        ['RemoveJob', /RemoveJob/],
        ['Wait(', /\bWait\(/],
        ['setStatus', /setStatus/],
        ['SetMetadata', /SetMetadata/],
        ['identifier type ip', /['"]ip['"]/],
        ['GetJobs on ESX', /ESX\.GetJobs|DoesJobExist/],
        ['qb compat layer in qbx', /exports\[['"]qb-core['"]\]/],
      ];
      for (const [name, src] of fwFiles) {
        expect(src, `${name} pcall`).toContain('pcall');
        for (const [label, re] of banned) {
          if (name === 'qb' && label === 'qb compat layer in qbx') continue;
          if (label === 'GetJobs on ESX' && name !== 'esx') continue;
          expect(re.test(src), `${name}.lua must not contain ${label}`).toBe(false);
        }
      }
      const qbx = fwFiles.find(([n]) => n === 'qbx')![1];
      expect(qbx).toContain('F.toInt(src)');
      expect(qbx).not.toContain('qb-core');
    });

    // Review regressions (framework source checks). These guard the exact call shapes the frameworks need.
    describe('review fixes', () => {
      const src = (n: string) => fwFiles.find(([name]) => name === n)![1];
      const fn = (s: string, start: string) => {
        const i = s.indexOf(start);
        expect(i, start).toBeGreaterThan(-1);
        const end = s.indexOf('\nend', i);
        return s.slice(i, end);
      };

      it('ESX job and item data come from an uncached shared object', () => {
        const esx = src('esx');
        expect(esx).toContain('local function fresh()');
        expect(fn(esx, 'local function fresh()')).not.toContain('F.core(');
        for (const f of ['function A.setJob', 'function A.jobs', 'function A.items']) {
          expect(fn(esx, f), f).toContain('fresh()');
          expect(fn(esx, f), f).not.toContain('core()');
        }
        expect(registry).toContain("AddEventHandler('esx:jobsRefreshed'");
      });

      it('QBCore jobs, gangs and items are read fresh, never from the cached core', () => {
        const qb = src('qb');
        expect(qb).toContain("Jobs = 'GetSharedJobs', Gangs = 'GetSharedGangs', Items = 'GetSharedItems'");
        for (const f of ['function A.setJob', 'function A.setGang', 'function A.jobs', 'function A.items']) {
          expect(fn(qb, f), f).toContain('shared(');
          expect(fn(qb, f), f).not.toContain('core()');
        }
        expect(registry).toContain("AddEventHandler('QBCore:Server:UpdateObject'");
      });

      it('ESX itemExists answers unknown for an empty ESX.Items and custom inventories get no esx adapter', () => {
        const esx = src('esx');
        expect(fn(esx, 'function A.itemExists')).toContain('if next(items) == nil then return nil end');
        expect(esx).toContain('function A.customInventory()');
        expect(esx).toContain('CustomInventory');
        const pick = fn(registry, 'local function pickInventory');
        expect(pick).toContain('esx.customInventory()');
      });

      it('ESX built-in inventory refuses metadata and checks the item before canCarryItem', () => {
        const inv = read('server/frameworks/inventory.lua');
        const add = fn(inv, 'function esxi.add');
        expect(add).toContain("'unsupported_metadata'");
        expect(add.indexOf("'invalid_item'")).toBeLessThan(add.indexOf('F.callable(h.canCarryItem)'));
        expect(add).toContain("xcall(h, 'addInventoryItem', item, count)");
        expect(add).not.toMatch(/addInventoryItem', item, count, meta/);
      });

      it('ESX setJob keeps the current duty', () => {
        const set = fn(src('esx'), 'function A.setJob');
        expect(set).toContain("x(h, 'setJob', job, grade, duty)");
        expect(set.indexOf("x(h, 'getJob')")).toBeLessThan(set.indexOf("x(h, 'setJob'"));
      });

      it('ox_core getGroupByType result is unpacked from its { name, grade } array', () => {
        const view = fn(src('ox'), 'function A.view');
        expect(view).toContain("pcall(callP, src, 'getGroupByType', 'job')");
        expect(view).toContain('jname, jgrade = r1[1], r1[2]');
        expect(view.indexOf('r1[1]')).toBeLessThan(view.indexOf("type(jname) == 'string'"));
      });

      it('qb-inventory lowercases item names and removes slot by slot', () => {
        const inv = read('server/frameworks/inventory.lua');
        const add = fn(inv, 'function qbi.add');
        expect(add.indexOf('item = item:lower()')).toBeGreaterThan(-1);
        expect(add.indexOf('item = item:lower()')).toBeLessThan(add.indexOf('CanAddItem'));
        const rem = fn(inv, 'function qbi.remove');
        expect(rem.indexOf('item = item:lower()')).toBeLessThan(rem.indexOf('qbCount('));
        expect(rem).toContain('qbSlots(h, item)');
        expect(rem).toContain(':RemoveItem(src, item, take, s.slot, reason)');
        expect(rem).toContain("'partial'");
      });

      it('reason limit is in bytes on both sides', () => {
        expect(registry).toContain('at most 100 bytes');
      });
    });

    it('registry only reads identifiers of the allowed types', () => {
      const m = registry.match(/ID_TYPES = \{([^}]*)\}/);
      expect(m).not.toBeNull();
      const types = [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
      expect(types).toEqual(['license', 'license2', 'fivem', 'discord']);
    });

    it('util.lua has the ESX lazy branch next to the QBCore one, server side only', () => {
      const q = util.indexOf("k == 'QBCore'");
      const e = util.indexOf("k == 'ESX' and GetResourceState('es_extended') == 'started'");
      expect(q).toBeGreaterThan(0);
      expect(e).toBeGreaterThan(q);
      expect(e - q).toBeLessThan(600);
      expect(util).toContain('exports.es_extended:getSharedObject()');
      const lineQ = util.slice(util.lastIndexOf('\n', q), util.indexOf('\n', q));
      const lineE = util.slice(util.lastIndexOf('\n', e), util.indexOf('\n', e));
      expect(lineQ).toContain('IsDuplicityVersion()');
      expect(lineE).toContain('IsDuplicityVersion()');
    });
  });
});

describe('mcp_bridge live test fixes (static)', () => {
  const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
  const client = read('client/main.lua');
  const util = read('shared/util.lua');
  const main = read('server/main.lua');

  it('a "+name" command is matched by its full name, as GetRegisteredCommands lists it (live: +selftest_key was command_unknown)', () => {
    expect(client).toContain('registered = U.commandListed(list, name)');
    expect(client).not.toMatch(/c\.name:lower\(\) == bare:lower\(\)/);
    expect(client).toContain("out.releaseRegistered = U.commandListed(list, '-' .. bare)");
    const fn = util.slice(util.indexOf('function U.commandListed'), util.indexOf('function U.commandListed') + 600);
    expect(fn).toContain('if n == want or n == bare then return true end');
    expect(fn).toContain("want:gsub('^[%+%-]', '')");
  });

  it('NUI focus is read again two frames after the press, and passed through to the MCP', () => {
    expect(client).toMatch(/Wait\(0\)\s+Wait\(0\)\s+local okA, nuiA = callOk\(IsNuiFocused\)/);
    expect(client).toContain('out.nuiFocusedAfter = okA and U.nativeTrue(nuiA) or false');
    expect(util).toContain("if type(payload.nuiFocusedAfter) == 'boolean' then o.nuiFocusedAfter = payload.nuiFocusedAfter end");
    expect(util).toContain("if type(payload.releaseRegistered) == 'boolean' then o.releaseRegistered = payload.releaseRegistered end");
    expect(main).toContain('nuiFocusedAfter = p.nuiFocusedAfter');
    expect(main).toContain('releaseRegistered = p.releaseRegistered');
  });

  it('setJob takes onDuty on QBCore, Qbox and ESX, and ox_core answers not_supported for it', () => {
    expect(main).toContain("onDuty must be true or false, and only with setJob");
    expect(main).toContain("unsupported('setJob with onDuty')");
    expect(main).toContain('fn(src, h, args.name, args.grade, args.onDuty)');
    const qb = read('server/frameworks/qb.lua');
    expect(qb).toContain('A.jobDuty = true');
    expect(qb).toContain("call('SetJobDuty', duty, onDuty)");
    expect(read('server/frameworks/qbx.lua')).toContain('exports.qbx_core:SetJobDuty(n, onDuty)');
    expect(read('server/frameworks/esx.lua')).toContain("if type(onDuty) == 'boolean' then duty = onDuty end");
    expect(read('server/frameworks/ox.lua')).not.toContain('jobDuty');
  });
});
