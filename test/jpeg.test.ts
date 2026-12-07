import { describe, expect, it } from 'vitest';
import { jpegSize } from '../src/jpeg.js';

function seg(marker: number, payload: number[]): number[] {
  const len = payload.length + 2;
  return [0xff, marker, len >> 8, len & 0xff, ...payload];
}

function sof(marker: number, w: number, h: number): number[] {
  return seg(marker, [8, h >> 8, h & 0xff, w >> 8, w & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
}

const jpeg = (...parts: number[][]): Uint8Array => Uint8Array.from([0xff, 0xd8, ...parts.flat(), 0xff, 0xd9]);

describe('jpegSize', () => {
  it('reads a baseline frame header', () => {
    expect(jpegSize(jpeg(seg(0xe0, [0x4a, 0x46, 0x49, 0x46, 0]), sof(0xc0, 1920, 1080)))).toEqual({ width: 1920, height: 1080 });
  });

  it('reads a progressive frame header', () => {
    expect(jpegSize(jpeg(sof(0xc2, 2560, 1440)))).toEqual({ width: 2560, height: 1440 });
  });

  it('skips tables and an EXIF block that holds a thumbnail with its own header', () => {
    const thumb = [0xff, 0xd8, ...sof(0xc0, 160, 120), 0xff, 0xd9];
    const exif = seg(0xe1, [...Buffer.from('Exif\0\0'), ...thumb]);
    const dht = seg(0xc4, new Array(20).fill(1));
    expect(jpegSize(jpeg(exif, dht, seg(0xdb, new Array(65).fill(2)), sof(0xc0, 800, 600)))).toEqual({ width: 800, height: 600 });
  });

  it('does not take DHT (C4), JPG (C8) or DAC (CC) for a frame header', () => {
    expect(jpegSize(jpeg(seg(0xc4, [0, 0, 0, 0, 0, 0, 0, 0, 0]), seg(0xc8, [1, 2, 3, 4, 5, 6, 7, 8, 9]), seg(0xcc, [0, 0, 0, 0, 0, 0, 0, 0, 0])))).toBeNull();
  });

  it('handles fill bytes before a marker', () => {
    expect(jpegSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xff, 0xff, ...sof(0xc0, 64, 32).slice(1)]))).toEqual({ width: 64, height: 32 });
  });

  it('returns null for a non-JPEG, a truncated file, zero size and a start of scan before any frame', () => {
    expect(jpegSize(Buffer.from('not a jpeg at all'))).toBeNull();
    expect(jpegSize(Uint8Array.from([0xff, 0xd8]))).toBeNull();
    expect(jpegSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 8, 0, 0]))).toBeNull();
    expect(jpegSize(jpeg(sof(0xc0, 0, 10)))).toBeNull();
    expect(jpegSize(jpeg(seg(0xda, [1, 2, 3, 4])))).toBeNull();
  });

  it('stops scanning: a long run of segments without a frame header ends in null quickly', () => {
    const filler = Array.from({ length: 6000 }, () => seg(0xe1, [1, 2])).flat();
    const t = Date.now();
    expect(jpegSize(Uint8Array.from([0xff, 0xd8, ...filler]))).toBeNull();
    expect(Date.now() - t).toBeLessThan(500);
  });

  it('ignores a frame header past the scan limit', () => {
    const big = seg(0xe1, new Array(60000).fill(0));
    const parts = [big, big, big, big, big];
    expect(jpegSize(jpeg(...parts, sof(0xc0, 10, 10)))).toBeNull();
  });
});
