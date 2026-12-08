// scripts/call.mjs ends by the server stdout closing, with a hard cap, not by a fixed timer.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('scripts/call.mjs exit', () => {
  const src = readFileSync(join(__dirname, '..', 'scripts', 'call.mjs'), 'utf8');
  it('waits for the child to close after the end of stdin, with a 5 s hard kill', () => {
    expect(src).toMatch(/child\.once\('close'/);
    expect(src).toMatch(/setTimeout\(\(\) => child\.kill\(\), 5000\)/);
    expect(src).toMatch(/child\.stdin\.end\(\);\s*\n\s*await closed/);
    expect(src).not.toMatch(/setTimeout\(\(\) => child\.kill\(\), 500\)/);
  });
  it('still prints the full text of every result and keeps luaparse out of its way', () => {
    expect(src).toContain('=== ${name}');
    expect(src).toContain("FIVEM_DEVCON: 'off'");
  });
});
