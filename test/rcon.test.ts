import dgram from 'node:dgram';
import { afterEach, describe, expect, it } from 'vitest';
import { RconClient, buildRconPacket, parseRconReply } from '../src/rcon.js';

const H = Buffer.from([0xff, 0xff, 0xff, 0xff]);
const reply = (s: string) => Buffer.concat([H, Buffer.from(`print ${s}`)]);

type Handler = (cmd: string, pw: string, send: (b: Buffer) => void, n: number) => void;

async function fake(handler: Handler) {
  const sock = dgram.createSocket('udp4');
  const got: string[] = [];
  let n = 0;
  sock.on('message', (msg, r) => {
    const m = /^rcon (\S+) (.*)$/s.exec(msg.subarray(4).toString());
    const pw = m?.[1] ?? '';
    const cmd = m?.[2] ?? '';
    got.push(cmd);
    handler(cmd, pw, (b) => sock.send(b, r.port, r.address), n++);
  });
  await new Promise<void>((res) => sock.bind(0, '127.0.0.1', res));
  return { port: sock.address().port, got, close: () => new Promise<void>((r) => sock.close(() => r())) };
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
});
async function setup(handler: Handler, extra: Partial<ConstructorParameters<typeof RconClient>[0]> = {}) {
  const srv = await fake(handler);
  const c = new RconClient({ host: '127.0.0.1', port: srv.port, password: 'secret', timeoutMs: 300, ...extra });
  cleanup.push(() => c.close(), srv.close);
  return { srv, c };
}

describe('packet helpers', () => {
  it('builds and parses', () => {
    expect(buildRconPacket('pw', 'status').equals(Buffer.concat([H, Buffer.from('rcon pw status')]))).toBe(true);
    expect(parseRconReply(Buffer.concat([reply('^2ok^7 line1\nline2\n\0')]))).toBe('ok line1\nline2');
  });
});

describe('RconClient', () => {
  it('runs a command', async () => {
    const { c } = await setup((cmd, pw, send) => send(reply(`got ${cmd} ${pw}`)));
    expect(await c.send('ensure x')).toBe('got ensure x secret');
  });

  it('maps bad password', async () => {
    const { c } = await setup((_c, _p, send) => send(reply('Invalid password.\n')));
    await expect(c.send('status')).rejects.toMatchObject({ code: 'BAD_PASSWORD' });
  });

  it('maps disabled rcon', async () => {
    const { c } = await setup((_c, _p, send) => send(reply('The server must set rcon_password to be able to use this command.')));
    await expect(c.send('status')).rejects.toMatchObject({ code: 'SERVER_RCON_DISABLED', message: expect.stringContaining('server.cfg') });
  });

  it('times out and recovers, dropping stale reply', async () => {
    const { c } = await setup((cmd, _p, send, n) => {
      if (n === 0) setTimeout(() => send(reply('stale')), 450);
      else send(reply(`ok ${cmd}`));
    });
    await expect(c.send('a')).rejects.toMatchObject({ code: 'TIMEOUT', message: expect.stringContaining('no RCON reply from 127.0.0.1:') });
    expect(await c.send('b')).toBe('ok b');
    await new Promise((r) => setTimeout(r, 300)); // stale arrives with nothing in flight
    expect(await c.send('c')).toBe('ok c');
  });

  it('serializes in order and queues past the rate limit', async () => {
    const { c, srv } = await setup(
      (cmd, _p, send) => setTimeout(() => send(reply(cmd)), 5),
      { rateLimit: { burst: 2, refillMs: 50 } },
    );
    const t0 = Date.now();
    const res = await Promise.all(['c1', 'c2', 'c3', 'c4'].map((x) => c.send(x)));
    expect(res).toEqual(['c1', 'c2', 'c3', 'c4']);
    expect(srv.got).toEqual(['c1', 'c2', 'c3', 'c4']);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(80);
  });

  it('validates input', async () => {
    const c = new RconClient({ host: '127.0.0.1', port: 1, password: 'x' });
    await expect(c.send('')).rejects.toMatchObject({ code: 'INVALID_COMMAND' });
    await expect(c.send('a\nb')).rejects.toMatchObject({ code: 'INVALID_COMMAND' });
    await expect(new RconClient({ host: '127.0.0.1', port: 1 }).send('x')).rejects.toMatchObject({
      code: 'NO_PASSWORD',
      message: 'rconPassword not set (FIVEM_RCON_PASSWORD)',
    });
    expect(() => new RconClient({ host: '127.0.0.1', port: 1, password: 'a b' })).toThrowError(/whitespace/);
    await c.close();
  });

  it('QUEUE_FULL and CLOSED', async () => {
    const { c } = await setup(() => {}, { maxQueue: 2, timeoutMs: 5000 });
    const p1 = c.send('a');
    const p2 = c.send('b');
    const p3 = c.send('c');
    await expect(p3).rejects.toMatchObject({ code: 'QUEUE_FULL' });
    const e1 = expect(p1).rejects.toMatchObject({ code: 'CLOSED' });
    const e2 = expect(p2).rejects.toMatchObject({ code: 'CLOSED' });
    await c.close();
    await e1; await e2;
    await expect(c.send('d')).rejects.toMatchObject({ code: 'CLOSED' });
  });

  it('a late reply to a timed-out command is not taken as the next command answer', async () => {
    const { c } = await setup((cmd, _pw, send) => {
      if (cmd === 'slow') setTimeout(() => send(reply('slow-output')), 400);
      else setTimeout(() => send(reply(`${cmd}-output`)), 150);
    });
    await expect(c.send('slow')).rejects.toMatchObject({ code: 'TIMEOUT' });
    // The slow reply arrives while "fast" is in flight.
    await expect(c.send('fast')).resolves.toBe('fast-output');
  });

  it('per-call timeout overrides the default', async () => {
    const { c } = await setup((cmd, _pw, send) => setTimeout(() => send(reply('done')), 500));
    await expect(c.send('refresh', { timeoutMs: 2000 })).resolves.toBe('done');
  });
});

