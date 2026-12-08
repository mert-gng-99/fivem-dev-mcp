// Review round 4: small fixes without a better home.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RconError } from '../src/errors.js';
import { explainError } from '../src/explain.js';
import { missingManifestScripts } from '../src/restart.js';
import type { ManifestSummary } from '../src/types.js';

describe('RCON timeout text', () => {
  it('does not claim the server is down: a dropped command under the RCON limit gives the same timeout', () => {
    const t = explainError(new RconError('TIMEOUT', 'no reply'));
    expect(t).not.toMatch(/probably not running/);
    expect(t).toMatch(/RCON limit/);
    expect(t).toMatch(/Call status/);
  });
});

describe('missingManifestScripts', () => {
  it('lists literal script paths that do not exist and skips globs, other resources and parent paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fdm-manifest-'));
    try {
      mkdirSync(join(dir, 'client'));
      writeFileSync(join(dir, 'client', 'main.lua'), '');
      const m = {
        clientScripts: ['client/main.lua', 'client/gone.lua', 'client/*.lua'],
        serverScripts: ['@oxmysql/lib/MySQL.lua', '../x.lua', 'server/none.lua'],
        sharedScripts: ['./client/main.lua'],
        files: [],
        dependencies: [],
        games: [],
      } as unknown as ManifestSummary;
      expect(await missingManifestScripts(dir, m)).toEqual([
        { kind: 'client_script', path: 'client/gone.lua' },
        { kind: 'server_script', path: 'server/none.lua' },
      ]);
      expect(await missingManifestScripts(dir, { ...m, parseError: 'x' } as ManifestSummary)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
