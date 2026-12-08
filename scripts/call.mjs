// Usage: node scripts/call.mjs '<json array of [name, args]>'  or  node scripts/call.mjs name '{"arg":1}'
// Runs tools/call against dist/index.js over stdio and prints full text results.
// Every run starts a new MCP process, so snapshot ids and screenshot sizes only live for that run: put the calls that
// need them in one array. The string "$snapshotId" in a later call's arguments is replaced with the id the last
// player snapshot returned.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const a = process.argv.slice(2);
const calls = a.length === 1 ? JSON.parse(a[0]) : [[a[0], JSON.parse(a[1] ?? '{}')]];
const child = spawn(process.execPath, [join(root, 'dist', 'index.js')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, FIVEM_DEVCON: 'off' } });
let buf = '';
const waiting = new Map();
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try { const m = JSON.parse(line); waiting.get(m.id)?.(m); } catch { console.error('NON-JSON:', line); }
  }
});
let id = 0;
const request = (method, params, ms = 300000) => {
  const myId = ++id;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: myId, method, params }) + '\n');
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('timeout ' + method)), ms);
    waiting.set(myId, (m) => { clearTimeout(t); res(m); });
  });
};
try {
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'call', version: '0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  let snapshotId;
  for (const [name, raw] of calls) {
    const t0 = Date.now();
    const args = JSON.parse(JSON.stringify(raw ?? {}), (_k, v) => (v === '$snapshotId' && snapshotId ? snapshotId : v));
    const r = await request('tools/call', { name, arguments: args });
    const text = r.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(r.error);
    snapshotId = /"snapshotId":\s*"([0-9a-f]{12})"/.exec(text ?? '')?.[1] ?? snapshotId;
    console.log(`\n=== ${name} ${JSON.stringify(args)} isError=${r.result?.isError ?? false} (${Date.now() - t0}ms)\n${text}`);
  }
} finally {
  // End stdin and let the server exit by itself once its stdout is drained. The hard cap kills it after 5 s.
  const closed = new Promise((res) => child.once('close', res));
  const cap = setTimeout(() => child.kill(), 5000);
  child.stdin.end();
  await closed;
  clearTimeout(cap);
}
