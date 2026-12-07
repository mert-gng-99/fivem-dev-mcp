import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DevconClient,
  FrameDecoder,
  decodeAinf,
  decodeChan,
  decodePrnt,
  encodeCmnd,
  encodeFrame,
  encodePpcr,
} from '../src/devcon.js';
import { hashString, sleep } from '../src/util.js';

// Frame builders written independently of src (straight from DevConServer.cpp layouts).
function hdr(magic: string, total: number): Buffer {
  const b = Buffer.alloc(10);
  b.write(magic, 0, 'ascii');
  b.writeUInt16BE(211, 4);
  b.writeUInt32BE(total, 6);
  return b;
}
function ainf(cmd = '"FiveM.exe" +connect x'): Buffer {
  const cl = Buffer.from(cmd + '\0');
  const b = Buffer.alloc(97 + cl.length);
  hdr('AINF', b.length).copy(b);
  b.writeUInt32LE(0x0eff8a1a, 12);
  b.writeUInt32BE(0x321f0c00, 20);
  b.write('CitizenFX', 24, 'ascii');
  b.write('FiveM', 56, 'ascii');
  b[88] = 0xff;
  b.writeUInt32BE(8, 89);
  b.writeUInt32BE(cl.length, 93);
  cl.copy(b, 97);
  return b;
}
function chan(names: string[]): Buffer {
  const b = Buffer.alloc(14 + names.length * 58);
  hdr('CHAN', b.length).copy(b);
  b.writeUInt32BE(names.length, 10);
  names.forEach((n, i) => {
    const o = 14 + i * 58;
    b.writeUInt32LE(hashString(n), o);
    b.writeUInt32BE(2, o + 12);
    b.writeUInt32BE(2, o + 16);
    b.write(n, o + 24, 'ascii');
    b.writeUInt32BE(1, o + 54);
  });
  return b;
}
function cvar(name: string): Buffer {
  const b = Buffer.alloc(93);
  hdr('CVAR', 93).copy(b);
  b.write(name, 12, 'ascii');
  b[92] = 0x11;
  return b;
}
function prnt(channel: string, msg: string, hash = hashString(channel)): Buffer {
  const m = Buffer.from(msg + '\0');
  const b = Buffer.alloc(40 + m.length);
  hdr('PRNT', b.length).copy(b);
  b.writeUInt32LE(hash, 12);
  m.copy(b, 40);
  return b;
}

interface Conn {
  sock: net.Socket;
  chunks: { at: number; data: Buffer }[];
}
interface Fake {
  port: number;
  conns: Conn[];
  close(): Promise<void>;
}

/** Fake game: answers PPCR with AINF (+ optional extras). */
async function fake(opts: { answer?: boolean; extras?: Buffer[] } = {}): Promise<Fake> {
  const conns: Conn[] = [];
  const server = net.createServer((sock) => {
    const c: Conn = { sock, chunks: [] };
    conns.push(c);
    sock.on('error', () => undefined);
    sock.on('data', (d) => {
      c.chunks.push({ at: Date.now(), data: d });
      if (opts.answer !== false && d.toString('ascii', 0, 4) === 'PPCR' && c.chunks.length === 1) {
        sock.write(Buffer.concat([ainf(), ...(opts.extras ?? [])]));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    conns,
    close: () =>
      new Promise<void>((r) => {
        for (const c of conns) c.sock.destroy();
        server.close(() => r());
      }),
  };
}

async function closedPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const p = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
async function setup(
  fakeOpts: Parameters<typeof fake>[0] = {},
  clientOpts: Partial<ConstructorParameters<typeof DevconClient>[0]> = {},
): Promise<{ f: Fake; c: DevconClient }> {
  const f = await fake(fakeOpts);
  const c = new DevconClient({ host: '127.0.0.1', ports: [f.port], reconnectMs: 50, quietMs: 0, ...clientOpts });
  cleanups.push(async () => {
    await c.stop();
    await f.close();
  });
  return { f, c };
}
async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor timeout');
    await sleep(10);
  }
}

describe('frame codec', () => {
  it('encodes PPCR and CMND byte-exact', () => {
    expect(encodePpcr()).toEqual(Buffer.from('PPCR'));
    const cmd = encodeCmnd('restart foo');
    const expected = Buffer.concat([Buffer.from('CMND'), Buffer.from([0, 211, 0, 0, 0, 24, 0, 0]), Buffer.from('restart foo\n')]);
    expect(cmd).toEqual(expected);
    expect(cmd.readUInt32BE(6)).toBe(12 + 11 + 1);
    expect(encodeFrame('PRNT', Buffer.from([1, 2])).length).toBe(12);
  });

  it('rejects bad commands', () => {
    for (const bad of ['', 'a\nb', 'a\rb', 'a\0b', 'x'.repeat(1001)]) {
      expect(() => encodeCmnd(bad)).toThrowError(expect.objectContaining({ code: 'INVALID_COMMAND' }));
    }
  });

  it('decodes AINF, CHAN, PRNT', () => {
    expect(decodeAinf(ainf('cmd line'))).toEqual({ gameName: 'CitizenFX', appName: 'FiveM', commandLine: 'cmd line' });
    expect(decodeChan(chan(['a', 'script:foo']))).toEqual([
      { hash: hashString('a'), name: 'a' },
      { hash: hashString('script:foo'), name: 'script:foo' },
    ]);
    expect(decodePrnt(prnt('x', 'héllo\n'))).toEqual({ channelHash: hashString('x'), message: 'héllo\n' });
  });

  it('reassembles split and coalesced chunks', () => {
    const a = prnt('c', 'one\n');
    const b = prnt('c', 'two\n');
    const all = Buffer.concat([a, b, cvar('x')]);
    const d = new FrameDecoder();
    expect(d.push(all).map((f) => f.type)).toEqual(['PRNT', 'PRNT', 'CVAR']);
    const d2 = new FrameDecoder();
    const out: string[] = [];
    for (let i = 0; i < all.length; i += 7) out.push(...d2.push(all.subarray(i, i + 7)).map((f) => f.type));
    expect(out).toEqual(['PRNT', 'PRNT', 'CVAR']);
    expect(d2.error).toBeUndefined();
  });

  it('flags unknown magic and drops the buffer', () => {
    const d = new FrameDecoder();
    const frames = d.push(Buffer.concat([prnt('c', 'ok\n'), Buffer.from('HTTP/1.1 200 OK\r\n')]));
    expect(frames).toHaveLength(1);
    expect(d.error).toContain('unknown frame magic');
    expect(d.push(prnt('c', 'again\n'))).toHaveLength(1);
    expect(d.error).toBeUndefined();
  });
});

describe('DevconClient', () => {
  it('handshakes with exactly PPCR, then collects AINF/CHAN/CVAR/PRNT', async () => {
    const { f, c } = await setup({ extras: [chan(['script:myres', 'resources']), cvar('a'), cvar('b')] });
    c.start();
    expect(await c.waitForConnected(2000)).toBe(true);
    expect(f.conns[0]!.chunks[0]!.data).toEqual(Buffer.from('PPCR'));
    f.conns[0]!.sock.write(
      Buffer.concat([
        prnt('script:myres', 'hello\n'),
        prnt('resources', 'Started resource foo\n'),
        prnt('script:myres', '^1SCRIPT ERROR: @myres/client/main.lua:7: boom\n'),
        prnt('script:myres', '> fn (@myres/client/main.lua:7)\n'),
        prnt('script:myres', 'next line\n'),
        prnt('mystery', 'unknown channel\n', 0xdeadbeef),
      ]),
    );
    await waitFor(() => c.status().nextSeq >= 5);
    const st = c.status();
    expect(st).toMatchObject({ state: 'connected', port: f.port, commands: 2 });
    expect(st.processInfo?.gameName).toBe('CitizenFX');
    expect(st.channels).toEqual(['script:myres', 'resources']);

    const r = c.readSince(undefined);
    expect(r.events.map((e) => e.text)).toEqual([
      'hello',
      'Started resource foo',
      'SCRIPT ERROR: @myres/client/main.lua:7: boom',
      'next line',
      'unknown channel',
    ]);
    expect(r.events[0]).toMatchObject({ source: 'client', channel: 'script:myres', resource: 'myres', seq: 0 });
    expect(r.events[1]).toMatchObject({ resource: 'foo', channel: 'resources' });
    expect(r.events[2]).toMatchObject({ level: 'error', file: '@myres/client/main.lua', line: 7, resource: 'myres', trace: ['> fn (@myres/client/main.lua:7)'] });
    expect(r.events[4]?.channel).toBe(`#${0xdeadbeef}`);
    expect(r.note).toBeUndefined();
    expect(c.readSince(undefined, { minLevel: 'error' }).events).toHaveLength(1);
  });

  it('an indented line long after a SCRIPT ERROR is its own event, not part of the traceback', async () => {
    const { f, c } = await setup({ extras: [chan(['script:myres'])] });
    c.start();
    await c.waitForConnected(2000);
    f.conns[0]!.sock.write(prnt('script:myres', 'SCRIPT ERROR: @myres/client/main.lua:7: boom\n'));
    await waitFor(() => c.status().nextSeq >= 1);
    await sleep(1200);
    f.conns[0]!.sock.write(prnt('script:myres', '  indented debug\n'));
    await waitFor(() => c.status().nextSeq >= 2);
    const evs = c.readSince(undefined).events;
    expect(evs.map((e) => e.text)).toEqual(['SCRIPT ERROR: @myres/client/main.lua:7: boom', '  indented debug']);
    expect(evs[0]!.trace).toBeUndefined();
  });

  it('survives frames split across writes and coalesced writes', async () => {
    const { f, c } = await setup({ extras: [chan(['ch'])] });
    c.start();
    await c.waitForConnected(2000);
    const sock = f.conns[0]!.sock;
    sock.setNoDelay(true);
    const big = Buffer.concat([prnt('ch', 'split one\n'), prnt('ch', 'split two\n')]);
    sock.write(big.subarray(0, 5));
    await sleep(30);
    sock.write(big.subarray(5, 30));
    await sleep(30);
    sock.write(big.subarray(30));
    sock.write(Buffer.concat([prnt('ch', 'c1\n'), prnt('ch', 'c2\n')]));
    await waitFor(() => c.status().nextSeq >= 4);
    expect(c.readSince(undefined).events.map((e) => e.text)).toEqual(['split one', 'split two', 'c1', 'c2']);
  });

  it('assembles line fragments per channel and flushes a pending fragment after 250 ms', async () => {
    const { f, c } = await setup({ extras: [chan(['a', 'b'])] });
    c.start();
    await c.waitForConnected(2000);
    const sock = f.conns[0]!.sock;
    sock.write(Buffer.concat([prnt('a', 'hel'), prnt('b', 'B1 '), prnt('a', 'lo\nwor'), prnt('b', 'B2\n'), prnt('a', 'ld\n')]));
    await waitFor(() => c.status().nextSeq >= 3);
    expect(c.readSince(undefined).events.map((e) => `${e.channel}:${e.text}`)).toEqual(['a:hello', 'b:B1 B2', 'a:world']);
    sock.write(prnt('a', 'dangling'));
    await sleep(120);
    expect(c.status().nextSeq).toBe(3);
    await waitFor(() => c.status().nextSeq === 4, 1500);
    expect(c.readSince(3).events.map((e) => e.text)).toEqual(['dangling']);
  });

  it('sends CMND byte-exact, one write each, at least 50 ms apart', async () => {
    const { f, c } = await setup();
    c.start();
    await c.waitForConnected(2000);
    await Promise.all([c.sendCommand('restart one'), c.sendCommand('ensure two')]);
    await waitFor(() => f.conns[0]!.chunks.length >= 3);
    const chunks = f.conns[0]!.chunks.slice(1);
    expect(chunks.map((x) => x.data)).toEqual([encodeCmnd('restart one'), encodeCmnd('ensure two')]);
    expect(chunks[1]!.at - chunks[0]!.at).toBeGreaterThanOrEqual(45);
    expect(chunks[0]!.data.at(-1)).toBe(0x0a);
    await expect(c.sendCommand('bad\ncmd')).rejects.toMatchObject({ code: 'INVALID_COMMAND' });
  });

  it('sendCommand without a connection gives NOT_CONNECTED', async () => {
    const c = new DevconClient({ host: '127.0.0.1', ports: [await closedPort()] });
    await expect(c.sendCommand('status')).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
      message: 'F8 console not reachable (game closed or Enhanced client)',
    });
  });

  it('is quiet and non-throwing when nothing listens', async () => {
    const c = new DevconClient({ host: '127.0.0.1', ports: [await closedPort()], reconnectMs: 30 });
    cleanups.push(() => c.stop());
    c.start();
    c.start();
    expect(await c.waitForConnected(300)).toBe(false);
    expect(c.status().state).toBe('disconnected');
    const r = c.readSince(undefined);
    expect(r.events).toEqual([]);
    expect(r.note).toMatch(/^devcon not connected: disconnected/);
    expect(r.note).toContain('ECONNREFUSED');
  });

  it('falls back to the second port when the first is refused', async () => {
    const f = await fake();
    const c = new DevconClient({ host: '127.0.0.1', ports: [await closedPort(), f.port], reconnectMs: 50 });
    cleanups.push(async () => {
      await c.stop();
      await f.close();
    });
    c.start();
    expect(await c.waitForConnected(2000)).toBe(true);
    expect(c.status().port).toBe(f.port);
  });

  it('reconnects after the server drops the connection', async () => {
    const { f, c } = await setup({ extras: [chan(['ch'])] }, { reconnect: true });
    const states: string[] = [];
    c.on('state', (s: string) => states.push(s));
    c.start();
    await c.waitForConnected(2000);
    f.conns[0]!.sock.write(prnt('ch', 'before\n'));
    await waitFor(() => c.status().nextSeq === 1);
    f.conns[0]!.sock.destroy();
    await waitFor(() => c.status().state === 'disconnected');
    expect(await c.waitForConnected(2000)).toBe(true);
    expect(f.conns.length).toBe(2);
    f.conns[1]!.sock.write(prnt('ch', 'after\n'));
    await waitFor(() => c.status().nextSeq === 2);
    expect(c.readSince(0).events.map((e) => e.text)).toEqual(['before', 'after']);
    expect(states).toEqual(['connecting', 'connected', 'disconnected', 'connected']);
  });

  it('sends PPCR once and then only 8 zero bytes of noop, each chunk at least 4 bytes', async () => {
    const { f, c } = await setup({}, { noopMs: 50 });
    c.start();
    await c.waitForConnected(2000);
    await sleep(300);
    const chunks = f.conns[0]!.chunks.map((x) => x.data);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((d) => d.length >= 4)).toBe(true);
    const all = Buffer.concat(chunks);
    expect(all.toString('latin1').split('PPCR').length - 1).toBe(1);
    expect(chunks[0]).toEqual(Buffer.from('PPCR'));
    for (const d of chunks.slice(1)) expect(d).toEqual(Buffer.alloc(8));
  });

  it('never closes a silent connection on its own', async () => {
    const { f, c } = await setup({}, { noopMs: 30 });
    c.start();
    await c.waitForConnected(2000);
    await sleep(300);
    expect(c.status().state).toBe('connected');
    expect(f.conns.length).toBe(1);
    expect(f.conns[0]!.sock.destroyed).toBe(false);
  });

  it('without reconnect it makes one attempt and stays disconnected', async () => {
    const { f, c } = await setup({ extras: [chan(['ch'])] });
    c.start();
    await c.waitForConnected(2000);
    f.conns[0]!.sock.destroy();
    await waitFor(() => c.status().state === 'disconnected');
    await sleep(300);
    expect(f.conns.length).toBe(1);
    expect(c.status().state).toBe('disconnected');
  });

  it('uses only the first accepting port', async () => {
    const f1 = await fake();
    const f2 = await fake();
    const c = new DevconClient({ host: '127.0.0.1', ports: [f1.port, f2.port], quietMs: 0 });
    cleanups.push(async () => {
      await c.stop();
      await f1.close();
      await f2.close();
    });
    c.start();
    expect(await c.waitForConnected(2000)).toBe(true);
    await sleep(100);
    expect(f1.conns.length).toBe(1);
    expect(f2.conns.length).toBe(0);
  });

  it('stop() sends FIN before the socket closes', async () => {
    const { f, c } = await setup();
    c.start();
    await c.waitForConnected(2000);
    const order: string[] = [];
    f.conns[0]!.sock.on('end', () => order.push('end'));
    f.conns[0]!.sock.on('close', () => order.push('close'));
    await c.stop();
    await waitFor(() => order.includes('close'));
    expect(order).toEqual(['end', 'close']);
  });

  it('stop() waits for a quiet console before closing', async () => {
    const { f, c } = await setup({ extras: [chan(['ch'])] }, { quietMs: 400 });
    c.start();
    await c.waitForConnected(2000);
    f.conns[0]!.sock.write(prnt('ch', 'x\n'));
    await waitFor(() => c.status().nextSeq === 1);
    const t0 = Date.now();
    await c.stop();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
  });

  it('a CMND and a noop at the same moment arrive in separate chunks, the CMND starting with CMND', async () => {
    const { f, c } = await setup({}, { noopMs: 20 });
    c.start();
    await c.waitForConnected(2000);
    for (let i = 0; i < 5; i++) {
      await c.sendCommand(`echo ${i}`);
      await sleep(15);
    }
    const chunks = f.conns[0]!.chunks.map((x) => x.data);
    const cmnds = chunks.filter((d) => d.toString('ascii', 0, 4) === 'CMND');
    expect(cmnds).toHaveLength(5);
    for (const d of chunks) {
      expect(d.equals(Buffer.alloc(8)) || d.toString('ascii', 0, 4) === 'CMND' || d.equals(Buffer.from('PPCR'))).toBe(true);
    }
  });

  it('reconnects on a corrupt stream', async () => {
    const { f, c } = await setup({}, { reconnect: true });
    c.start();
    await c.waitForConnected(2000);
    f.conns[0]!.sock.write(Buffer.from('HTTP/1.1 400 Bad Request\r\n\r\n'));
    await waitFor(() => f.conns.length >= 2, 3000);
    expect(c.status().lastError).toContain('unknown frame magic');
  });

  it('ring buffer overflow reports skipped and pages with limit', async () => {
    const { f, c } = await setup({ extras: [chan(['ch'])] }, { bufferSize: 5 });
    c.start();
    await c.waitForConnected(2000);
    f.conns[0]!.sock.write(Buffer.concat(Array.from({ length: 12 }, (_, i) => prnt('ch', `m${i}\n`))));
    await waitFor(() => c.status().nextSeq === 12);
    expect(c.status()).toMatchObject({ firstSeq: 7, nextSeq: 12 });

    const all = c.readSince(0);
    expect(all.skipped).toBe(7);
    expect(all.events.map((e) => e.text)).toEqual(['m7', 'm8', 'm9', 'm10', 'm11']);
    expect(all.next).toBe(12);
    expect(all.hasMore).toBe(false);

    const page = c.readSince(8, { limit: 2 });
    expect(page.skipped).toBeUndefined();
    expect(page.events.map((e) => e.seq)).toEqual([8, 9]);
    expect(page.hasMore).toBe(true);
    expect(page.next).toBe(10);
    const rest = c.readSince(page.next);
    expect(rest.events.map((e) => e.seq)).toEqual([10, 11]);
    expect(rest.next).toBe(12);

    expect(c.readSince(undefined, { limit: 2 }).events.map((e) => e.text)).toEqual(['m10', 'm11']);
    expect(c.readSince(12).events).toEqual([]);
    expect(c.readSince(undefined, { grep: 'M9' }).events.map((e) => e.text)).toEqual(['m9']);
  });

  it('emits line events and stop() ends the loop', async () => {
    const { f, c } = await setup({ extras: [chan(['ch'])] });
    const seen: string[] = [];
    c.on('line', (e: { text: string }) => seen.push(e.text));
    c.start();
    await c.waitForConnected(2000);
    f.conns[0]!.sock.write(prnt('ch', 'live\n'));
    await waitFor(() => seen.length === 1);
    await c.stop();
    expect(c.status().state).toBe('stopped');
    await sleep(150);
    expect(f.conns.length).toBe(1);
  });
});
