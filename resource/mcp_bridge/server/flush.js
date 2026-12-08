// Flush mark, node side. The Lua route POST /flushmark (server/main.lua) calls this export after the token and dev gate
// checks. It writes one fixed line to the STDERR stream of the node process, the stream where unhandled promise rejections
// and node warnings go. The MCP server looks for that line in fxserver.log to learn that the log flush has passed every
// STDERR line written before it (see src/flushMark.ts). Nothing else is written: the text is fixed and only a nonce of
// 16 lower case hex characters is accepted, so the export cannot be used to print other text.
const NONCE = /^[0-9a-f]{16}$/;
// Any resource can call an export, so it has a limit of its own: 12 marks per 10 seconds.
const WINDOW_MS = 10000;
const MAX_PER_WINDOW = 12;
let stamps = [];

exports('flushMark', (nonce) => {
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) return false;
  const now = Date.now();
  stamps = stamps.filter((t) => now - t < WINDOW_MS);
  if (stamps.length >= MAX_PER_WINDOW) return false;
  stamps.push(now);
  process.stderr.write(`MCP-FLUSH ${nonce} stderr (printed by the MCP server flush check, not a real log line)\n`);
  return true;
});
