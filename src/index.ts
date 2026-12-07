#!/usr/bin/env node
// Entry point: stdio MCP server. Never write to stdout here; use logErr (stderr).
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { loadConfig } from './config.js';
import { createContext, disposeContext } from './context.js';
import { createServer } from './server.js';
import { logErr } from './util.js';

async function main(): Promise<void> {
  const config = loadConfig();
  logErr(`starting, resourcesDir=${config.resourcesDir}`);
  const ctx = createContext(config);
  // The F8 console connects in the background and keeps retrying while the game is closed.
  ctx.devcon.start();
  const server = createServer(ctx);
  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    await disposeContext(ctx);
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  process.stdin.on('end', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  await server.connect(new StdioServerTransport());
}

main().catch((e: unknown) => {
  logErr('fatal:', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
