// Player in game benchmark of the input tools (S9). Measurement only: it changes no tool and no input path.
// Usage: node scripts/bench-input.mjs --control <id> [--runs 3] [--nui-click "<text or selector>"] [--teleport "x,y,z"] [--target-list]
//
// It refuses to run unless the bridge answers, the dev gate is open (mcp_bridge_dev true, no dev lock, no untrusted player)
// and a player is in game. Input goes through the background paths only (control and NUI). It never uses via "os", never
// brings the game window to the front and never touches the F8 devcon socket (FIVEM_DEVCON is forced to off).
//
// What it times, in this process through the real tool handlers: press_key without expect, press_key with expect (a line
// that the script itself prints through the bridge exec route 0.4 s after the press), nui_state, and when given
// nui_click, teleport (to the coordinates you pass, put them at the player's own spot to avoid moving) and target list.
// Each call is split into phases by wrapping the bridge client, the NUI debugger client and the hub:
//   bridge calls (ping, input, world, events, player, exec, ...), CDP sessions and their methods, hub reads.
// The output is, per case, the wall time of every run (min, median, max) and the phase table of the median run, so the next
// round can decide on shared CDP sessions, duplicate pings and settle barriers with numbers. Nothing is written to disk.
//
// --control must name a GTA control id your server does not react to (the press is real). The config is read by the same
// loader as the MCP server and never printed.
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.FIVEM_DEVCON = 'off';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const load = (f) => import(pathToFileURL(join(root, 'dist', f)).href);
const { loadConfig } = await load('config.js');
const { createContext, disposeContext } = await load('context.js');
const { registerInputTools } = await load('tools/inputTools.js');
const { registerWorldTools } = await load('tools/worldTools.js');
const { resetInputState } = await load('input.js');
const { runInToolCall } = await load('lateErrors.js');

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const runs = Math.max(1, Math.min(10, Number(opt('--runs') ?? 3)));
const control = opt('--control') === undefined ? undefined : Number(opt('--control'));
const nuiClick = opt('--nui-click');
const teleport = opt('--teleport');
const targetList = argv.includes('--target-list');

function refuse(msg) {
  console.error(`bench-input: refusing to run: ${msg}`);
  process.exit(1);
}
if (control === undefined || !Number.isInteger(control) || control < 0 || control > 360) refuse('give --control <id> (0 to 360), a control your server does not use: the press is real');

const config = loadConfig();
config.devcon = 'off';
const ctx = createContext(config);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Phase log of the call that is running. */
let calls = [];
let t0 = 0;
const note = (name, start) => calls.push({ at: start - t0, name, ms: Date.now() - start });

function wrapAsync(obj, method, label) {
  const orig = obj[method].bind(obj);
  obj[method] = (...a) => {
    const s = Date.now();
    const r = orig(...a);
    return Promise.resolve(r).finally(() => note(label, s));
  };
}
for (const m of ['ping', 'events', 'input', 'world', 'player', 'test', 'screenshot', 'command', 'exec', 'resources']) wrapAsync(ctx.bridge, m, `bridge.${m}`);
wrapAsync(ctx.hub, 'read', 'hub.read');
const makeNui = ctx.nuiFactory;
let sessions = 0;
ctx.nuiFactory = () => {
  const real = makeNui();
  sessions++;
  const timed = new Set(['probeVersion', 'connect', 'frames', 'send', 'captureScreenshot', 'evaluate']);
  return new Proxy(real, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      if (prop === 'close') return (...a) => v.apply(target, a);
      if (!timed.has(prop)) return v.bind(target);
      return (...a) => {
        const s = Date.now();
        const r = v.apply(target, a);
        return Promise.resolve(r).finally(() => note(`cdp.${String(prop)}`, s));
      };
    },
  });
};

// The real tool handlers, captured without an MCP transport.
const handlers = new Map();
const fakeServer = { registerTool: (name, _cfg, handler) => handlers.set(name, handler) };
registerInputTools(fakeServer, ctx);
registerWorldTools(fakeServer, ctx);

async function callTool(name, args) {
  calls = [];
  sessions = 0;
  t0 = Date.now();
  const handler = handlers.get(name);
  if (!handler) throw new Error(`tool ${name} is not registered`);
  const r = await runInToolCall(name, () => handler(args));
  const wall = Date.now() - t0;
  const text = (r?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return { wall, text, calls: [...calls], sessions, isError: r?.isError === true };
}

const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
function table(run) {
  const by = new Map();
  for (const c of run.calls) {
    const e = by.get(c.name) ?? { n: 0, ms: 0 };
    e.n++;
    e.ms += c.ms;
    by.set(c.name, e);
  }
  const rows = [...by.entries()].sort((a, b) => b[1].ms - a[1].ms).map(([k, v]) => `    ${k.padEnd(24)} x${String(v.n).padEnd(3)} ${String(v.ms).padStart(6)} ms (sum, calls overlap)`);
  return [`    CDP sessions opened: ${run.sessions}`, ...rows].join('\n');
}

async function bench(label, fn) {
  const results = [];
  for (let i = 0; i < runs; i++) {
    try {
      results.push(await fn(i));
    } catch (e) {
      console.log(`${label}: run ${i + 1} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    resetInputState();
    // The bridge allows 5 input requests per second and a short gap between presses keeps the runs independent.
    await sleep(1500);
  }
  if (results.length === 0) return;
  const walls = results.map((r) => r.wall);
  const med = results.slice().sort((a, b) => a.wall - b.wall)[Math.floor(results.length / 2)];
  console.log(`\n${label}: wall ${walls.join(', ')} ms (min ${Math.min(...walls)}, median ${median(walls)}, max ${Math.max(...walls)})`);
  console.log(`  first line: ${med.text.split('\n')[0].slice(0, 200)}`);
  console.log('  phases of the median run:');
  console.log(table(med));
  console.log('  timeline of the median run (start offset, ms):');
  for (const c of med.calls.slice(0, 40)) console.log(`    +${String(c.at).padStart(5)}  ${c.name.padEnd(24)} ${c.ms}`);
  if (med.calls.length > 40) console.log(`    ... ${med.calls.length - 40} more`);
}

let exitCode = 0;
try {
  if (!config.bridgeToken) refuse('no bridge token in the config');
  const ping = await ctx.bridge.ping().catch((e) => refuse(`the bridge does not answer (${e.message})`));
  const sec = ping.security ?? {};
  if (sec.devMode !== true) refuse('mcp_bridge_dev is not true');
  if (sec.devLock === true) refuse(`the dev gate is locked (${sec.lockReason ?? 'reason unknown'})`);
  if ((sec.untrustedPlayers ?? 0) > 0) refuse('an untrusted player is online');
  if ((ping.players ?? []).length === 0) refuse('no player is in game: join the server first');
  console.log(`bench-input: dev gate open, ${ping.players.length} player(s) in game, ${runs} run(s) per case, background input only`);

  await bench('press_key control, no expect', () => callTool('press_key', { control, holdMs: 100, via: 'control' }));

  await bench('press_key control, with expect', async (i) => {
    const marker = `MCPBENCH_${Date.now().toString(36)}_${i}`;
    // The code builds the marker by concatenation, so the bridge's own echo of the code cannot match it.
    setTimeout(() => {
      void ctx.bridge.exec({ side: 'server', code: `print('MCPBENCH_' .. '${marker.slice('MCPBENCH_'.length)}')` }).catch(() => undefined);
    }, 400);
    return callTool('press_key', { control, holdMs: 100, via: 'control', expect: marker });
  });

  await bench('nui_state', () => callTool('nui_state', {}));

  if (nuiClick) {
    const selectorLike = /^[.#\[]|[>\[\]]/.test(nuiClick);
    await bench(`nui_click ${selectorLike ? 'selector' : 'text'} (the element is really clicked)`, () => callTool('nui_click', selectorLike ? { selector: nuiClick } : { text: nuiClick }));
  } else console.log('\nnui_click: skipped (pass --nui-click "<text or selector>" with a harmless button open)');

  if (teleport) {
    const [x, y, z] = teleport.split(',').map(Number);
    if ([x, y, z].some((n) => !Number.isFinite(n))) refuse('--teleport needs "x,y,z"');
    await bench('teleport (to the coordinates you gave)', () => callTool('teleport', { x, y, z }));
  } else console.log('\nteleport: skipped (pass --teleport "x,y,z", ideally the player\'s own spot)');

  if (targetList) await bench('target list (needs a target under the crosshair)', () => callTool('target', { list: true }));
  else console.log('\ntarget: skipped (pass --target-list while aiming at a target)');

  console.log('\nbench-input: done. wait_ui is a scenario step: time it with run_scenario and read its report.');
} catch (e) {
  console.error(`bench-input: ${e instanceof Error ? e.message : String(e)}`);
  exitCode = 1;
} finally {
  await disposeContext(ctx);
}
process.exit(exitCode);
