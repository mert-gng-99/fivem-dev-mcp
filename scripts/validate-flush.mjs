// Validation run of the server JS flush barrier (S5). Usage: node scripts/validate-flush.mjs [--trials 30] [--dry]
//
// What it proves: for this FXServer build and this fxserver.log, every STDERR line that a server JS resource wrote before a
// flush mark is in fxserver.log BEFORE the STDERR copy of that mark, and the stdout lines before the stdout copy. Only then
// restart_and_verify may end a server JS window by a mark instead of the fixed 11 s rule (see src/flushMark.ts).
//
// It needs: the server running with txAdmin style logging, the bridge updated and restarted (feature flushmark), the bridge
// dev gate open (mcp_bridge_dev true, no untrusted player), the bridge token and the RCON password in the config. It
// reads the config through the same loader as the MCP server and never prints it.
//
// What it does: creates a scratch JS resource in the resources folder, restarts it once per trial and, 4 s after the start
// (the shortest quiet period a restart uses), sends a mark. Each start of the resource
//   - prints about 100 lines per second for 9 s (print spam),
//   - calls console.error, writes a raw line to process.stderr,
//   - rejects a promise from a setTimeout(3000) callback,
//   - rejects at the end of a promise chain three steps deep,
//   - rejects inside an async export that it calls itself.
// Then it waits for both copies of the mark in fxserver.log, waits 6 s more for stragglers and checks the order. It removes the
// scratch resource at the end, also after an error. The record goes into the local state folder (devconStateDir), never into
// the repository. A failing run overwrites an older passing record, so the barrier stays off.
// --dry runs the trials and prints the verdict but writes no record. Expect about 16 s per trial (8 minutes for 30).
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const load = (f) => import(pathToFileURL(join(root, 'dist', f)).href);
const { loadConfig } = await load('config.js');
const { createContext, disposeContext } = await load('context.js');
const { acceptedFlushCopy, FLUSH_MIN_TRIALS, FLUSH_RECORD_FILE, newFlushNonce, parseFlushMark, recordProblem } = await load('flushMark.js');
const { FAST_QUIET_MS } = await load('restartWatch.js');
const { parseTaggedLine } = await load('logParse.js');

const argv = process.argv.slice(2);
const tIdx = argv.indexOf('--trials');
const trials = tIdx >= 0 ? Number(argv[tIdx + 1]) : FLUSH_MIN_TRIALS;
// A run with fewer trials than a record needs can never validate anything, so it writes no record.
const dry = argv.includes('--dry') || trials < FLUSH_MIN_TRIALS;
if (!Number.isInteger(trials) || trials < 1 || trials > 200) fail('--trials must be a whole number from 1 to 200');

const RES = 'mcp_flushtrial';
const CATEGORY = '[mcpflushtrial]';
const MARKER = '.mcp-flushtrial-scratch';
/** Kinds that must reach the file in every trial. The export kind is optional: a build may not raise it at all. */
const REQUIRED = ['err-console', 'err-raw', 'rej-timeout', 'rej-chain'];
const OPTIONAL = ['rej-export'];
const START_WAIT_MS = 15000;
const COPY_WAIT_MS = 25000;
const STRAGGLER_MS = 6000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function fail(msg) {
  console.error(`validate-flush: ${msg}`);
  process.exit(1);
}
const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;

const config = loadConfig();
const ctx = createContext(config);
const dir = join(config.resourcesDir, CATEGORY, RES);
let created = false;

// FLUSH_NOSPAM=1 drops the print spam (a diagnosis switch, a real validation always runs with the spam).
const SPAM_SRC = process.env.FLUSH_NOSPAM
  ? ''
  : ["const spam = setInterval(() => console.log('FLUSHSPAM ' + ID + ' ' + n++), 10);", 'setTimeout(() => clearInterval(spam), 9000);'].join(' ');
function trialSource(id) {
  return `// Scratch resource of scripts/validate-flush.mjs. It is removed when the run ends.
const ID = '${id}';
let n = 0;
${SPAM_SRC}
console.log('FLUSHTRIAL-START ' + ID);
console.error('FLUSHTRIAL ' + ID + ' err-console');
process.stderr.write('FLUSHTRIAL ' + ID + ' err-raw\\n');
Promise.resolve().then(() => {}).then(() => {}).then(() => { throw new Error('FLUSHTRIAL ' + ID + ' rej-chain'); });
// JS has setTimeout (lower case). SetTimeout is the Lua name and does not exist here: a ReferenceError would end the script before the lines below.
setTimeout(() => { Promise.reject(new Error('FLUSHTRIAL ' + ID + ' rej-timeout')); }, 3000);
exports('trialAsync', async () => { await null; throw new Error('FLUSHTRIAL ' + ID + ' rej-export'); });
setTimeout(() => { try { exports[GetCurrentResourceName()].trialAsync(); } catch (e) {} }, 1500);
console.log('FLUSHTRIAL-READY ' + ID);
`;
}

/** Reads the log from a byte offset on and splits it into whole lines (a trailing line without newline waits). */
class LogReader {
  constructor(path) {
    this.path = path;
    this.offset = 0;
    this.carry = '';
    this.lines = [];
  }
  start() {
    const fd = openSync(this.path, 'r');
    try {
      this.offset = fstatSync(fd).size;
    } finally {
      closeSync(fd);
    }
  }
  poll() {
    const fd = openSync(this.path, 'r');
    try {
      const size = fstatSync(fd).size;
      if (size < this.offset) throw new Error('fxserver.log was rotated or truncated during the run');
      if (size === this.offset) return;
      const buf = Buffer.alloc(size - this.offset);
      readSync(fd, buf, 0, buf.length, this.offset);
      this.offset = size;
      const text = this.carry + buf.toString('utf8');
      const parts = text.split('\n');
      this.carry = parts.pop() ?? '';
      for (const p of parts) this.lines.push(parseTaggedLine(p.replace(/\r$/, '')));
    } finally {
      closeSync(fd);
    }
  }
}

async function waitFor(what, ms, fn) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

async function oneTrial(i, log) {
  const id = newFlushNonce().slice(0, 12);
  writeFileSync(join(dir, 'trial.js'), trialSource(id));
  log.start();
  await ctx.rcon.send(`ensure ${RES}`, { timeoutMs: 8000 });
  // The start comes from the bridge ring (instant), not from the lagging file.
  const startedAt = await waitFor('the trial resource to start', START_WAIT_MS, async () => {
    const r = await ctx.bridge.events(undefined, 300);
    return r.events.some((e) => e.text.includes(`FLUSHTRIAL-START ${id}`)) ? Date.now() : 0;
  });
  await sleep(Math.max(0, startedAt + FAST_QUIET_MS - Date.now()));
  const nonce = newFlushNonce();
  const sentAt = Date.now();
  const sent = await ctx.bridge.flushMark({ nonce });
  if (sent.stderr !== true) throw new Error('the bridge wrote no stderr copy of the mark: flush.js is not running (restart mcp_bridge after the update)');
  let stderrIdx = -1;
  let stdoutIdx = -1;
  let copiesAt = 0;
  let copiesMissing = false;
  await waitFor('both copies of the mark in fxserver.log', COPY_WAIT_MS, () => {
    log.poll();
    log.lines.forEach((l, idx) => {
      const ev = { text: l.text, channel: l.channel, via: 'fxserver.log', resource: l.channel?.startsWith('script:') ? l.channel.slice(7) : undefined };
      const c = acceptedFlushCopy(ev, config.bridgeResourceName);
      if (c?.nonce !== nonce) return;
      if (c.stream === 'stderr' && stderrIdx < 0) stderrIdx = idx;
      if (c.stream === 'stdout' && stdoutIdx < 0) stdoutIdx = idx;
    });
    if (stderrIdx >= 0 && stdoutIdx >= 0) {
      copiesAt = Date.now();
      return true;
    }
    return false;
  }).catch(() => {
    // A mark copy that never arrives is a failed trial (the barrier would wait for it for ever), not a reason to abort the run.
    copiesMissing = true;
    copiesAt = Date.now();
  });
  // Stragglers: lines of the trial that reach the file after the mark copies would be the failure the barrier must not have.
  await sleep(STRAGGLER_MS);
  log.poll();
  const problems = [];
  if (copiesMissing) problems.push(`mark copies missing after ${secs(COPY_WAIT_MS)} (stderr ${stderrIdx >= 0 ? 'seen' : 'missing'}, stdout ${stdoutIdx >= 0 ? 'seen' : 'missing'})`);
  const seen = {};
  // The script must have run to its last line, otherwise a load error (a ReferenceError for example) hides the later kinds.
  if (!log.lines.some((l) => l.text.includes(`FLUSHTRIAL-READY ${id}`))) problems.push('the trial script did not run to its end (load error in the scratch resource)');
  for (const kind of [...REQUIRED, ...OPTIONAL]) {
    const needle = `FLUSHTRIAL ${id} ${kind}`;
    let last = -1;
    let channel;
    log.lines.forEach((l, idx) => {
      if (l.text.includes(needle) && !parseFlushMark(l)) {
        last = idx;
        channel = l.channel;
      }
    });
    seen[kind] = last >= 0 ? (channel ?? 'untagged') : null;
    if (last < 0) {
      if (REQUIRED.includes(kind)) problems.push(`${kind}: never reached fxserver.log`);
      continue;
    }
    const limit = channel === 'STDERR' ? stderrIdx : stdoutIdx;
    if (limit >= 0 && last > limit) problems.push(`${kind}: its last line (${channel ?? 'untagged'}) is after the ${channel === 'STDERR' ? 'stderr' : 'stdout'} copy of the mark`);
  }
  // The mark copy must come on the txAdmin STDERR stream, otherwise this log layer cannot be validated.
  const copyLine = log.lines[stderrIdx];
  if (copyLine?.channel !== 'STDERR') problems.push('the stderr copy of the mark is not on the STDERR stream of the log');
  // The raw stderr write must itself be a STDERR line, or the trial does not test the stream the barrier relies on.
  if (seen['err-raw'] !== 'STDERR') problems.push('err-raw did not come as a STDERR line');
  console.log(
    `trial ${i}: ${problems.length === 0 ? 'ok' : 'FAILED'}, mark copies ${secs(copiesAt - sentAt)} after the mark, lines ${Object.entries(seen)
      .map(([k, v]) => `${k}=${v ?? 'none'}`)
      .join(' ')}${problems.length ? `, ${problems.join('; ')}` : ''}`,
  );
  return { ok: problems.length === 0, flushMs: copiesAt - sentAt, seen, problems };
}

async function cleanup() {
  if (!created) return;
  try {
    await ctx.rcon.send(`stop ${RES}`, { timeoutMs: 8000 });
  } catch {
    // the resource may not be running
  }
  rmSync(join(config.resourcesDir, CATEGORY), { recursive: true, force: true });
  try {
    await ctx.rcon.send('refresh', { timeoutMs: 8000 });
  } catch {
    // best effort: the next refresh drops the resource
  }
  created = false;
}

let exitCode = 0;
try {
  if (!config.bridgeToken || !config.rconPassword) fail('the config needs the bridge token and the RCON password');
  const ping = await ctx.bridge.ping().catch((e) => fail(`the bridge does not answer: ${e.message}`));
  if (!(ping.features ?? []).includes('flushmark')) fail('the installed bridge has no flushmark feature: update resource/mcp_bridge and restart it');
  if (ping.security?.devMode !== true || ping.security?.devLock === true) fail('the bridge dev gate is closed (mcp_bridge_dev must be true and no untrusted player online)');
  const info = await (await ctx.fetchImpl(`http://${config.host}:${config.port}/info.json`, { signal: AbortSignal.timeout(3000) })).json();
  const build = typeof info.server === 'string' ? info.server : undefined;
  if (!build) fail('the server build could not be read from info.json');
  if (!existsSync(config.fxserverLogPath)) fail('fxserver.log is not readable at the configured path');
  const scratchRoot = join(config.resourcesDir, CATEGORY);
  if (existsSync(scratchRoot) && !existsSync(join(scratchRoot, RES, MARKER))) fail(`${scratchRoot} exists and is not a scratch folder of this script: remove or rename it`);
  mkdirSync(dir, { recursive: true });
  created = true;
  writeFileSync(join(dir, MARKER), 'scratch resource of scripts/validate-flush.mjs\n');
  writeFileSync(join(dir, 'fxmanifest.lua'), "fx_version 'cerulean'\ngame 'gta5'\nserver_script 'trial.js'\n");
  writeFileSync(join(dir, 'trial.js'), trialSource('0'.repeat(12)));
  console.log(`validating the flush mark on ${build}, ${trials} trial(s), mark ${secs(FAST_QUIET_MS)} after each start`);
  await ctx.rcon.send('refresh', { timeoutMs: 15000 });
  const log = new LogReader(config.fxserverLogPath);
  const results = [];
  for (let i = 1; i <= trials; i++) {
    results.push(await oneTrial(i, log));
    // A failed trial leaves nothing to learn from more of them, but the record needs the number.
    if (!results.at(-1).ok && results.filter((r) => !r.ok).length >= 3) {
      console.log('stopping after 3 failed trials');
      break;
    }
  }
  const failures = results.filter((r) => !r.ok).length;
  const flush = results.map((r) => r.flushMs).sort((a, b) => a - b);
  const observed = Object.fromEntries([...REQUIRED, ...OPTIONAL].map((k) => [k, results.filter((r) => r.seen[k] !== null).length]));
  const record = {
    schema: 1,
    passed: failures === 0 && results.length >= FLUSH_MIN_TRIALS && !dry,
    trials: results.length,
    failures,
    fxserver: build,
    layer: 'txadmin',
    logPath: config.fxserverLogPath,
    validatedAt: new Date().toISOString(),
    flushMs: { min: flush[0], median: flush[Math.floor(flush.length / 2)], max: flush.at(-1) },
    observed,
  };
  const problem = recordProblem(record, build, config.fxserverLogPath);
  console.log(
    `${results.length} trial(s), ${failures} failure(s). Mark copies after ${secs(record.flushMs.min)} to ${secs(record.flushMs.max)} (median ${secs(record.flushMs.median)}). Kinds seen: ${JSON.stringify(observed)}`,
  );
  if (dry) console.log('dry run: no record written');
  else {
    mkdirSync(config.devconStateDir, { recursive: true });
    writeFileSync(join(config.devconStateDir, FLUSH_RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`);
    console.log(record.passed && !problem ? `PASS: the barrier is now allowed for this build (record written to ${FLUSH_RECORD_FILE} in the state folder)` : `NOT VALIDATED${problem ? ` (${problem})` : ''}: the barrier stays off`);
  }
  if (failures > 0 || (!dry && problem)) exitCode = 2;
} catch (e) {
  console.error(`validate-flush: ${e instanceof Error ? e.message : String(e)}`);
  exitCode = 1;
} finally {
  await cleanup();
  await disposeContext(ctx);
}
process.exit(exitCode);
