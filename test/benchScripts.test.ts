// scripts/bench-input.mjs (S9) and scripts/validate-flush.mjs (S5): both talk to a live server, so these tests only read them
// and run the refusal paths that stop before any config or network access.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const bench = readFileSync(join(root, 'scripts', 'bench-input.mjs'), 'utf8');
const validate = readFileSync(join(root, 'scripts', 'validate-flush.mjs'), 'utf8');
const run = (script: string, args: string[]) => spawnSync(process.execPath, [join(root, 'scripts', script), ...args], { encoding: 'utf8', timeout: 20000 });

describe('bench-input.mjs', () => {
  it('refuses without an explicit control id, before it reads the config', () => {
    const r = run('bench-input.mjs', []);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/refusing to run: give --control/);
  });

  it('refuses without a player and an open dev gate', () => {
    for (const needle of ["sec.devMode !== true", 'sec.devLock === true', 'untrustedPlayers', 'no player is in game', 'no bridge token']) {
      expect(bench).toContain(needle);
    }
    // The refusals come before the first case runs.
    expect(bench.indexOf('no player is in game')).toBeLessThan(bench.indexOf("await bench('press_key control, no expect'"));
  });

  it('uses background input only: no os path, no bring to front, F8 socket off', () => {
    expect(bench).not.toMatch(/via:\s*'os'|bringToFront\s*:/);
    expect(bench).toContain("process.env.FIVEM_DEVCON = 'off'");
    expect(bench).toContain("config.devcon = 'off'");
    expect(bench).toContain("via: 'control'");
  });

  it('changes no tool: it only wraps client objects of its own context and writes nothing to disk', () => {
    expect(bench).not.toMatch(/writeFile|appendFile|mkdirSync|rmSync/);
    expect(bench).not.toMatch(/console\.(log|error)\([^)]*config\b(?!\.)/);
  });
});

describe('validate-flush.mjs', () => {
  it('refuses a bad trial count before it reads the config', () => {
    const r = run('validate-flush.mjs', ['--trials', '0']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--trials must be a whole number/);
  });

  it('refuses without the flushmark feature or an open dev gate, and needs the token and the RCON password', () => {
    for (const needle of ['no flushmark feature', 'dev gate is closed', 'bridge token and the RCON password']) expect(validate).toContain(needle);
  });

  it('writes its record to the local state folder, never into the repository, and a failing run overwrites an older record', () => {
    expect(validate).toContain('config.devconStateDir');
    expect(validate).toContain('FLUSH_RECORD_FILE');
    expect(validate).not.toContain('projectRoot');
    expect(validate).toContain('passed: failures === 0');
  });

  it('runs the trials the plan names, with print spam, and removes its scratch resource also after an error', () => {
    for (const needle of ['console.error', 'process.stderr.write', 'setTimeout(() => {', 'then(() => {}).then(() => {}).then(', 'async () =>', 'FLUSHSPAM', 'FAST_QUIET_MS']) {
      expect(validate).toContain(needle);
    }
    // FiveM server JS has setTimeout. SetTimeout is the Lua name: the trial script died on it with a ReferenceError.
    expect(validate).not.toContain('SetTimeout(');
    expect(validate).toMatch(/finally \{\s*await cleanup\(\);/);
    expect(validate).toContain('rmSync(join(config.resourcesDir, CATEGORY)');
  });

  it('counts a trial as failed when a STDERR line comes after the mark copy, is missing, or the copy is not on STDERR', () => {
    for (const needle of ['is after the', 'never reached fxserver.log', 'not on the STDERR stream', 'err-raw did not come as a STDERR line']) {
      expect(validate).toContain(needle);
    }
  });

  it('a run with fewer trials than a record needs writes no record', () => {
    expect(validate).toContain('trials < FLUSH_MIN_TRIALS');
  });

  it('never prints the config', () => {
    expect(validate).not.toMatch(/console\.(log|error)\([^)]*\bconfig\.(bridgeToken|rconPassword)/);
    expect(bench).not.toMatch(/console\.(log|error)\([^)]*\bconfig\.(bridgeToken|rconPassword)/);
  });
});
