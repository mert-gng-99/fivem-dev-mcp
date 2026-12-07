// Reads the pixel size of a JPEG from its start-of-frame marker. Bounded: never scans more than MAX_SCAN bytes.

const MAX_SCAN = 256 * 1024;
const MAX_SEGMENTS = 4096;

export interface ImageSize {
  width: number;
  height: number;
}

/** Width and height from the first SOF marker, or null when the buffer is not a JPEG or no frame header is found. */
export function jpegSize(buf: Uint8Array): ImageSize | null {
  const end = Math.min(buf.length, MAX_SCAN);
  if (end < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  for (let seg = 0; seg < MAX_SEGMENTS && i + 3 < end; seg++) {
    // Markers start with 0xFF; any number of 0xFF fill bytes may precede the marker code.
    if (buf[i] !== 0xff) return null;
    while (i < end && buf[i] === 0xff) i++;
    if (i >= end) return null;
    const marker = buf[i]!;
    i++;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // no length field
    if (marker === 0xd9 || marker === 0xda) return null; // end of image / start of scan before any frame header
    if (i + 1 >= end) return null;
    const len = (buf[i]! << 8) | buf[i + 1]!;
    if (len < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (i + 6 >= end) return null;
      const height = (buf[i + 3]! << 8) | buf[i + 4]!;
      const width = (buf[i + 5]! << 8) | buf[i + 6]!;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    i += len;
  }
  return null;
}
