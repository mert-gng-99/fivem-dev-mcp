// Stdio smoke test: node scripts/smoke.mjs (after npm run build). Read-only calls only.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const child = spawn(process.execPath, [join(root, 'dist', 'index.js')], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, FIVEM_DEVCON: 'off' } });
let buf = '';
let stderr = '';
const waiting = new Map();
let badStdout = 0;

child.stderr.on('data', (d) => (stderr += d));
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      badStdout++;
      console.error('NON-JSON on stdout:', line);
      continue;
    }
    waiting.get(msg.id)?.(msg);
  }
});

let id = 0;
function request(method, params) {
  const myId = ++id;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: myId, method, params }) + '\n');
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout: ${method}`)), 20000);
    waiting.set(myId, (m) => {
      clearTimeout(t);
      resolve(m);
    });
  });
}

try {
  const init = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '0' },
  });
  console.log('server:', JSON.stringify(init.result.serverInfo), 'protocol:', init.result.protocolVersion);
  console.log('instructions:', init.result.instructions ? `${init.result.instructions.length} chars` : 'missing');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const list = await request('tools/list', {});
  const tools = list.result.tools;
  console.log(`tools (${tools.length}):`, tools.map((t) => t.name).join(', '));

  const call = async (name, args) => {
    const r = await request('tools/call', { name, arguments: args });
    const text = r.result?.content?.find((c) => c.type === 'text')?.text ?? JSON.stringify(r.error);
    console.log(`\n--- ${name} isError=${r.result?.isError ?? false}\n${text.split('\n').slice(0, 12).join('\n')}`);
  };
  await call('restart_and_verify', { resource: 'mcp_bridge', force: true });
  await call('status', {});
  await call('player', { action: 'items', limit: 5 });
  await call('find_resource', { name: 'screenshot-basic' });
  await call('read_server_log', { limit: 4, min_level: 'error' });
  await call('lua_check', { resource: 'qb-core' });
  await call('read_client_console', { limit: 3 });
  console.log(`\nnon-JSON stdout lines: ${badStdout}`);
} finally {
  child.stdin.end();
  setTimeout(() => {
    child.kill();
    console.log('\nstderr (first lines):\n' + stderr.split('\n').slice(0, 5).join('\n'));
  }, 1000);
}
