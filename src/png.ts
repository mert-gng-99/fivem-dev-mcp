// Small PNG helpers for the NUI layer of the screenshot tool, built on node:zlib (no image library). The debugger
// returns an 8-bit RGBA PNG with real transparency. This file reads it, finds out whether anything is drawn, and
// flattens it onto a flat gray so the picture is readable on any viewer. Bounded: refuses large or odd files.
import { deflateSync, inflateSync } from 'node:zlib';
import type { ImageSize } from './jpeg.js';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/**
 * Largest picture this file will decode, in pixels. 5K (5120x2880) is 14.7 million. Decoding keeps about three
 * copies of 4 bytes per pixel in memory, so this bounds one UI screenshot to roughly 200 MB at the peak.
 */
export const MAX_PIXELS = 16_600_000;
/** Pixels with at least this alpha count as drawn. */
export const VISIBLE_ALPHA = 16;
/** The outermost rows and columns are ignored when looking for content: some builds draw a faint edge line there. */
const EDGE = 2;
/** Fewer drawn pixels than this means "nothing is showing". */
export const MIN_DRAWN_PIXELS = 50;

/** Width and height from the IHDR chunk, or null when the buffer is not a PNG. */
export function pngSize(buf: Uint8Array): ImageSize | null {
  if (buf.length < 33 || !SIGNATURE.equals(Buffer.from(buf.subarray(0, 8)))) return null;
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.length);
  if (b.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = b.readUInt32BE(16);
  const height = b.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

export interface RgbaImage {
  width: number;
  height: number;
  /** width * height * 4 bytes, R G B A. */
  data: Buffer;
}

/** Decodes a non-interlaced 8-bit RGB or RGBA PNG. Throws a plain Error for anything else. */
export function decodePng(buf: Uint8Array): RgbaImage {
  const size = pngSize(buf);
  if (!size) throw new Error('not a PNG');
  if (size.width * size.height > MAX_PIXELS) throw new Error('PNG is larger than the pixel limit');
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.length);
  const depth = b[24];
  const colorType = b[25];
  const interlace = b[28];
  if (depth !== 8 || (colorType !== 6 && colorType !== 2) || interlace !== 0) throw new Error('unsupported PNG format (need 8-bit RGB or RGBA, not interlaced)');
  const bpp = colorType === 6 ? 4 : 3;
  const idat: Buffer[] = [];
  let o = 8;
  while (o + 12 <= b.length) {
    const len = b.readUInt32BE(o);
    const type = b.toString('ascii', o + 4, o + 8);
    if (o + 12 + len > b.length) throw new Error('truncated PNG');
    if (type === 'IDAT') idat.push(b.subarray(o + 8, o + 8 + len));
    if (type === 'IEND') break;
    o += 12 + len;
  }
  const { width, height } = size;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height + 16 });
  if (raw.length < (stride + 1) * height) throw new Error('PNG data is too short');
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const rowIn = y * (stride + 1) + 1;
    const row = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? px[row + x - bpp]! : 0;
      const up = y > 0 ? px[row - stride + x]! : 0;
      const upLeft = x >= bpp && y > 0 ? px[row - stride + x - bpp]! : 0;
      let v = raw[rowIn + x]!;
      if (filter === 1) v += left;
      else if (filter === 2) v += up;
      else if (filter === 3) v += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        v += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else if (filter !== 0) throw new Error('bad PNG filter');
      px[row + x] = v & 255;
    }
  }
  if (bpp === 4) return { width, height, data: px };
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0, j = 0; i < px.length; i += 3, j += 4) {
    data[j] = px[i]!;
    data[j + 1] = px[i + 1]!;
    data[j + 2] = px[i + 2]!;
    data[j + 3] = 255;
  }
  return { width, height, data };
}

/** How many pixels are drawn (alpha at least VISIBLE_ALPHA), not counting the outer edge. */
export function countDrawn(img: RgbaImage): number {
  let n = 0;
  for (let y = EDGE; y < img.height - EDGE; y++) {
    for (let x = EDGE; x < img.width - EDGE; x++) {
      if (img.data[(y * img.width + x) * 4 + 3]! >= VISIBLE_ALPHA) n++;
    }
  }
  return n;
}

let crcTable: Uint32Array | undefined;
function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 255]! ^ (c >>> 8);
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

/** Encodes 8-bit RGBA pixels as a PNG (filter 0). */
export function encodePng(img: RgbaImage, opts: { alpha: boolean }): Buffer {
  const bpp = opts.alpha ? 4 : 3;
  const stride = img.width * bpp;
  const raw = Buffer.alloc((stride + 1) * img.height);
  for (let y = 0; y < img.height; y++) {
    const out = y * (stride + 1);
    raw[out] = 0;
    for (let x = 0; x < img.width; x++) {
      const s = (y * img.width + x) * 4;
      const d = out + 1 + x * bpp;
      raw[d] = img.data[s]!;
      raw[d + 1] = img.data[s + 1]!;
      raw[d + 2] = img.data[s + 2]!;
      if (opts.alpha) raw[d + 3] = img.data[s + 3]!;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8;
  ihdr[9] = opts.alpha ? 6 : 2;
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Blends every pixel over a flat gray (source-over). Returns a new opaque image; the input is not changed. */
export function flattenPixels(img: RgbaImage, gray = 0x80): RgbaImage {
  const d = Buffer.from(img.data);
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3]!;
    if (a === 255) continue;
    for (let k = 0; k < 3; k++) d[i + k] = Math.round((d[i + k]! * a + gray * (255 - a)) / 255);
    d[i + 3] = 255;
  }
  return { width: img.width, height: img.height, data: d };
}

/** Blends every pixel over a flat gray (source-over) and returns the opaque RGB PNG. */
export function flattenOnGray(img: RgbaImage, gray = 0x80): Buffer {
  return encodePng(flattenPixels(img, gray), { alpha: false });
}

/**
 * Shrinks an image by a whole factor (2 halves each side) with a box filter. The new size is floor(size / factor),
 * at least 1. Used instead of asking the debugger for a smaller picture, so only one capture is ever sent.
 */
export function downscale(img: RgbaImage, factor: number): RgbaImage {
  if (!Number.isInteger(factor) || factor < 1) throw new Error('factor must be a whole number of at least 1');
  if (factor === 1) return img;
  const w = Math.max(1, Math.floor(img.width / factor));
  const h = Math.max(1, Math.floor(img.height / factor));
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const y0 = y * factor;
    const y1 = Math.min(img.height, y0 + factor);
    for (let x = 0; x < w; x++) {
      const x0 = x * factor;
      const x1 = Math.min(img.width, x0 + factor);
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const s = (yy * img.width + xx) * 4;
          r += img.data[s]!;
          g += img.data[s + 1]!;
          b += img.data[s + 2]!;
          a += img.data[s + 3]!;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const d = (y * w + x) * 4;
      out[d] = Math.round(r / n);
      out[d + 1] = Math.round(g / n);
      out[d + 2] = Math.round(b / n);
      out[d + 3] = Math.round(a / n);
    }
  }
  return { width: w, height: h, data: out };
}
