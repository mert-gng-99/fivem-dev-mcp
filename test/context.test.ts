import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { openUrlDefault } from '../src/context.js';
import type { SpawnLike } from '../src/context.js';

/** A spawn stand-in: records the call and ends the way the test says. Nothing is launched. */
function fakeSpawn(end: { exit?: number; error?: Error }) {
  const seen: { file: string; args: string[]; opts: { stdio: 'ignore'; cwd: string } }[] = [];
  const spawn: SpawnLike = (file, args, opts) => {
    seen.push({ file, args, opts });
    const child = new EventEmitter();
    setImmediate(() => {
      if (end.error) child.emit('error', end.error);
      else child.emit('exit', end.exit ?? 0);
    });
    return child as unknown as ReturnType<SpawnLike>;
  };
  return { spawn, seen };
}

describe('openUrlDefault (launch_client helper)', () => {
  it('hands the URL to explorer.exe as one argument, from the home folder, with no shell', async () => {
    const { spawn, seen } = fakeSpawn({ exit: 0 });
    await openUrlDefault('fivem://connect/127.0.0.1:30120', spawn);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.file.toLowerCase()).toMatch(/\\explorer\.exe$/);
    expect(seen[0]!.args).toEqual(['fivem://connect/127.0.0.1:30120']);
    expect(seen[0]!.opts).toEqual({ stdio: 'ignore', cwd: homedir() });
  });

  it('exit code 1 still counts as opened (Explorer returns 1 after handing the URL on)', async () => {
    const { spawn } = fakeSpawn({ exit: 1 });
    await expect(openUrlDefault('fivem://connect/127.0.0.1:30120', spawn)).resolves.toBeUndefined();
  });

  it('a spawn error is passed on', async () => {
    const { spawn } = fakeSpawn({ error: new Error('ENOENT') });
    await expect(openUrlDefault('fivem://connect/127.0.0.1:30120', spawn)).rejects.toThrow(/ENOENT/);
  });
});
