import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { countDrawn, decodePng, downscale, encodePng, flattenOnGray, flattenPixels, MAX_PIXELS, MIN_DRAWN_PIXELS, pngSize } from '../src/png.js';
import { fakePng } from './fakeNui.js';

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A PNG built by hand with a chosen filter on every row, bit depth, color type and interlace flag. */
function rawPng(w: number, h: number, px: Buffer, opts: { filter?: number; bpp?: number; depth?: number; interlace?: number } = {}): Buffer {
  const bpp = opts.bpp ?? 4;
  const filter = opts.filter ?? 0;
  const stride = w * bpp;
  const rows: Buffer[] = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(stride + 1);
    row[0] = filter;
    for (let x = 0; x < stride; x++) {
      const cur = px[y * stride + x]!;
      const left = x >= bpp ? px[y * stride + x - bpp]! : 0;
      const up = y > 0 ? px[(y - 1) * stride + x]! : 0;
      const ul = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp]! : 0;
      let pred = 0;
      if (filter === 1) pred = left;
      else if (filter === 2) pred = up;
      else if (filter === 3) pred = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - ul;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - ul);
        pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : ul;
      }
      row[1 + x] = (cur - pred) & 255;
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = opts.depth ?? 8;
  ihdr[9] = bpp === 4 ? 6 : 2;
  ihdr[12] = opts.interlace ?? 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

function gradient(w: number, h: number, bpp: number): Buffer {
  const b = Buffer.alloc(w * h * bpp);
  for (let i = 0; i < b.length; i++) b[i] = (i * 37 + (i >> 3) * 11) & 255;
  return b;
}

describe('png helpers', () => {
  it('reads the size from the header and refuses anything else', () => {
    expect(pngSize(fakePng(30, 20))).toEqual({ width: 30, height: 20 });
    expect(pngSize(Buffer.from([0xff, 0xd8, 0xff]))).toBeNull();
    expect(pngSize(Buffer.alloc(100))).toBeNull();
  });

  it('decodes every row filter', () => {
    const px = gradient(9, 7, 4);
    for (const filter of [0, 1, 2, 3, 4]) {
      const img = decodePng(rawPng(9, 7, px, { filter }));
      expect(img.data.equals(px), `filter ${filter}`).toBe(true);
    }
  });

  it('decodes RGB as opaque RGBA', () => {
    const px = gradient(5, 4, 3);
    const img = decodePng(rawPng(5, 4, px, { bpp: 3, filter: 4 }));
    expect(img.data.length).toBe(5 * 4 * 4);
    expect([...img.data.subarray(0, 4)]).toEqual([px[0], px[1], px[2], 255]);
  });

  it('round trips through encodePng', () => {
    const px = gradient(6, 5, 4);
    const out = decodePng(encodePng({ width: 6, height: 5, data: px }, { alpha: true }));
    expect(out.data.equals(px)).toBe(true);
  });

  it('refuses interlaced, 16-bit, truncated, non-PNG and oversized files', () => {
    const px = gradient(4, 4, 4);
    expect(() => decodePng(rawPng(4, 4, px, { interlace: 1 }))).toThrow(/unsupported/);
    expect(() => decodePng(rawPng(4, 4, px, { depth: 16 }))).toThrow(/unsupported/);
    expect(() => decodePng(Buffer.from('not a png at all, just text'.repeat(3)))).toThrow(/not a PNG/);
    const good = rawPng(4, 4, px);
    expect(() => decodePng(good.subarray(0, good.length - 30))).toThrow();
    const big = Buffer.from(good);
    big.writeUInt32BE(MAX_PIXELS, 16);
    expect(() => decodePng(big)).toThrow(/pixel limit/);
  });

  it('counts drawn pixels and ignores the faint edge line and the outer rows', () => {
    const empty = fakePng(100, 80);
    expect(countDrawn(decodePng(empty))).toBe(0);
    const img = decodePng(empty);
    for (let x = 0; x < 100; x++) img.data[x * 4 + 3] = 52; // row 0 like the real browser
    expect(countDrawn(img)).toBe(0);
    expect(countDrawn(decodePng(fakePng(100, 80, [{ x: 10, y: 10, w: 20, h: 10 }])))).toBe(200);
    expect(MIN_DRAWN_PIXELS).toBeGreaterThan(0);
  });

  it('flattens transparency onto gray and keeps opaque pixels', () => {
    const px = Buffer.from([10, 20, 30, 255, 0, 0, 0, 0, 255, 255, 255, 128]);
    const flat = decodePng(flattenOnGray({ width: 3, height: 1, data: px }));
    expect([...flat.data]).toEqual([10, 20, 30, 255, 128, 128, 128, 255, 192, 192, 192, 255]);
    expect(pngSize(flattenOnGray({ width: 3, height: 1, data: px }))).toEqual({ width: 3, height: 1 });
  });

  it('downscale averages whole blocks and keeps the input unchanged', () => {
    // 4x2: left 2x2 block black, right 2x2 block white
    const px = Buffer.alloc(4 * 2 * 4);
    for (let y = 0; y < 2; y++) for (let x = 2; x < 4; x++) px.fill(255, (y * 4 + x) * 4, (y * 4 + x) * 4 + 3);
    for (let i = 3; i < px.length; i += 4) px[i] = 255;
    const copy = Buffer.from(px);
    const half = downscale({ width: 4, height: 2, data: px }, 2);
    expect(half.width).toBe(2);
    expect(half.height).toBe(1);
    expect([...half.data]).toEqual([0, 0, 0, 255, 255, 255, 255, 255]);
    expect(px.equals(copy)).toBe(true);
    expect(downscale({ width: 5, height: 3, data: Buffer.alloc(60) }, 4)).toMatchObject({ width: 1, height: 1 });
    expect(() => downscale({ width: 4, height: 2, data: px }, 1.5)).toThrow();
    const flat = flattenPixels({ width: 1, height: 1, data: Buffer.from([0, 0, 0, 0]) });
    expect([...flat.data]).toEqual([128, 128, 128, 255]);
  });
});
