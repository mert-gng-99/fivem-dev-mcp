// A server JS file. Throws at load while jsThrow is set in traps.json.
const cfg = JSON.parse(LoadResourceFile(GetCurrentResourceName(), 'traps.json') || '{}');
if (cfg.jsThrow) {
  throw new Error('TRAP js throws at load');
}
// Node runtime lines that FXServer writes to STDERR.
if (cfg.jsDeprecated) {
  new Buffer(4); // DEP0005 DeprecationWarning, printed on STDERR
}
if (cfg.jsAsyncThrow) {
  setTimeout(() => { throw new Error('TRAP js throws asynchronously after 3 s'); }, 3000);
}
if (cfg.jsReject) {
  setTimeout(() => { Promise.reject(new Error('TRAP js unhandled rejection after 3 s')); }, 3000);
}
