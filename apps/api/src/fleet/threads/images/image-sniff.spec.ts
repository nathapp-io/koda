import { describe, expect, it } from 'vitest';
import { imageDimensions, sniffImage } from './image-sniff';

const ascii = (value: string) => Buffer.from(value, 'ascii');
const png = (width: number, height: number) => {
  const bytes = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  ascii('IHDR').copy(bytes, 12);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};
const webp = (tag: string, payload: Buffer) => {
  const riff = Buffer.alloc(20 + payload.length);
  ascii('RIFF').copy(riff, 0);
  riff.writeUInt32LE(riff.length - 8, 4);
  ascii('WEBP').copy(riff, 8);
  ascii(tag).copy(riff, 12);
  riff.writeUInt32LE(payload.length, 16);
  payload.copy(riff, 20);
  return riff;
};

describe('sniffImage', () => {
  it('AC-1: detects PNG magic bytes', () => expect(sniffImage(png(640, 480))).toBe('image/png'));
  it('AC-2: detects JPEG magic bytes', () => expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0x00]))).toBe('image/jpeg'));
  it('AC-3: detects GIF87a and GIF89a', () => {
    expect(sniffImage(Buffer.concat([ascii('GIF87a'), Buffer.alloc(2)]))).toBe('image/gif');
    expect(sniffImage(Buffer.concat([ascii('GIF89a'), Buffer.alloc(2)]))).toBe('image/gif');
  });
  it('AC-4: detects RIFF with WEBP marker', () => expect(sniffImage(webp('VP8X', Buffer.alloc(10)))).toBe('image/webp'));
  it('AC-5: rejects SVG documents', () => expect(sniffImage(ascii('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull());
  it('AC-6: rejects an empty buffer', () => expect(sniffImage(Buffer.alloc(0))).toBeNull());
});

describe('imageDimensions', () => {
  it('AC-7: reads PNG dimensions from IHDR', () => expect(imageDimensions('image/png', png(640, 480))).toEqual({ width: 640, height: 480 }));
  it('returns null dimensions when PNG IHDR values are outside the positive signed-Int range', () => {
    expect(imageDimensions('image/png', png(0x80000000, 480))).toEqual({ width: null, height: null });
    expect(imageDimensions('image/png', png(640, 0))).toEqual({ width: null, height: null });
    expect(imageDimensions('image/png', png(0x7fffffff, 0x7fffffff))).toEqual({ width: 0x7fffffff, height: 0x7fffffff });
  });
  it('AC-8: reads GIF logical screen dimensions', () => {
    const bytes = Buffer.alloc(10);
    ascii('GIF89a').copy(bytes);
    bytes.writeUInt16LE(32, 6);
    bytes.writeUInt16LE(16, 8);
    expect(imageDimensions('image/gif', bytes)).toEqual({ width: 32, height: 16 });
  });
  it('AC-9: reads VP8X canvas dimensions', () => {
    const payload = Buffer.alloc(10);
    payload.writeUIntLE(299, 4, 3);
    payload.writeUIntLE(199, 7, 3);
    expect(imageDimensions('image/webp', webp('VP8X', payload))).toEqual({ width: 300, height: 200 });
  });
  it('AC-10: reads VP8L dimensions with one-based encoded values', () => {
    const payload = Buffer.alloc(5);
    payload[0] = 0x2f;
    payload[1] = 4;
    payload[2] = 6 << 6;
    payload[3] = 1;
    expect(imageDimensions('image/webp', webp('VP8L', payload))).toEqual({ width: 5, height: 7 });
  });
  it('reads VP8 lossy dimensions from 14-bit little-endian fields', () => {
    const payload = Buffer.alloc(10);
    payload.writeUInt16LE(640, 6);
    payload.writeUInt16LE(480, 8);
    expect(imageDimensions('image/webp', webp('VP8 ', payload))).toEqual({ width: 640, height: 480 });
  });
  it('AC-11: reports JPEG dimensions as null', () => expect(imageDimensions('image/jpeg', Buffer.from([0xff, 0xd8, 0xff]))).toEqual({ width: null, height: null }));
  it('AC-12: reports null dimensions for a 16-byte PNG header', () => expect(imageDimensions('image/png', png(640, 480).subarray(0, 16))).toEqual({ width: null, height: null }));
  it('returns null dimensions for truncated GIF and WebP headers', () => {
    expect(imageDimensions('image/gif', ascii('GIF89a'))).toEqual({ width: null, height: null });
    expect(imageDimensions('image/webp', webp('VP8L', Buffer.alloc(0)))).toEqual({ width: null, height: null });
  });
});
