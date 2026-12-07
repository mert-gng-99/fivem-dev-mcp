import { describe, expect, it } from 'vitest';
import type { AppContext } from '../src/context.js';

describe('console commands while RCON is rate limited', () => {
  const fake = (o: { ready: boolean; bridge: () => Promise<{ output: string[] }> }) => {
    const sent: string[] = [];
    const ctx = {
      config: { bridgeToken: 'x'.repeat(40) },
      rcon: { readyNow: () => o.ready, send: async (c: string) => (sent.push(c), 'via rcon') },
      bridge: { command: o.bridge },
    } as unknown as AppContext;
    return { ctx, sent };
  };

  it('regression (live): a restart does not wait 5 s per command for RCON when the bridge can run it at once', async () => {
    const { runConsole } = await import('../src/console.js');
    const busy = fake({ ready: false, bridge: async () => ({ output: ['Started resource myres'] }) });
    const r = await runConsole(busy.ctx, 'ensure myres', 1500, true);
    expect(r.via).toBe('bridge');
    expect(r.fallbackReason).toMatch(/rate limited/);
    expect(busy.sent).toEqual([]);
    // Free RCON, or a caller that did not ask: RCON as before.
    const free = fake({ ready: true, bridge: async () => ({ output: [] }) });
    expect((await runConsole(free.ctx, 'ensure myres', 1500, true)).via).toBe('rcon');
    expect((await runConsole(busy.ctx, 'ensure myres')).via).toBe('rcon');
  });

  it('a bridge that may have run the ensure is never followed by a second ensure through RCON', async () => {
    const { runConsole } = await import('../src/console.js');
    const { BridgeError } = await import('../src/errors.js');
    const timedOut = fake({ ready: false, bridge: async () => { throw new BridgeError('TIMEOUT' as never, 'slow'); } });
    const r = await runConsole(timedOut.ctx, 'ensure myres', 1500, true);
    expect(timedOut.sent).toEqual([]);
    expect(r.note).toMatch(/not re-sent/);
    // Refused by the bridge: nothing ran, RCON sends it.
    const refused = fake({ ready: false, bridge: async () => { throw new BridgeError('REMOTE', 'dev locked', { remoteCode: 'dev_locked' }); } });
    expect((await runConsole(refused.ctx, 'ensure myres', 1500, true)).via).toBe('rcon');
    expect(refused.sent).toEqual(['ensure myres']);
  });
});

describe('a bridge without the ace for the command', () => {
  it('regression (live): "Access denied for command ensure" falls back to RCON and the bridge is not asked again', async () => {
    const { runConsole, resetBridgeDenied } = await import('../src/console.js');
    resetBridgeDenied();
    let bridgeCalls = 0;
    const sent: string[] = [];
    const ctx = {
      config: { bridgeToken: 'x'.repeat(40) },
      rcon: { readyNow: () => false, send: async (c: string) => (sent.push(c), 'Started resource myres') },
      bridge: { command: async () => (bridgeCalls++, { output: ['Access denied for command ensure.'] }) },
    } as unknown as AppContext;
    const r = await runConsole(ctx, 'ensure myres', 1500, true);
    expect(r.via).toBe('rcon');
    expect(sent).toEqual(['ensure myres']);
    await runConsole(ctx, 'ensure myres', 1500, true);
    expect(bridgeCalls).toBe(1);
    resetBridgeDenied();
  });
});
