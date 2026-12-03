export type ImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export interface ImageDimensions {
  width: number | null;
  height: number | null;
}

const unknownDimensions = (): ImageDimensions => ({ width: null, height: null });
const MAX_SIGNED_INT = 0x7fffffff;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function sniffImage(bytes: Uint8Array): ImageMime | null {
  if (bytes.byteLength >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.byteLength >= 6) {
    const header = String.fromCharCode(...bytes.subarray(0, 6));
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  if (
    bytes.byteLength >= 12 &&
    String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' &&
    String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

export function imageDimensions(mime: string, bytes: Uint8Array): ImageDimensions {
  if (mime === 'image/png') {
    if (
      bytes.byteLength < 24 ||
      !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte) ||
      String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR'
    ) {
      return unknownDimensions();
    }
    const width = readUInt32BE(bytes, 16);
    const height = readUInt32BE(bytes, 20);
    if (width < 1 || width > MAX_SIGNED_INT || height < 1 || height > MAX_SIGNED_INT) return unknownDimensions();
    return { width, height };
  }

  if (mime === 'image/gif') {
    if (bytes.byteLength < 10) return unknownDimensions();
    return { width: readUInt16LE(bytes, 6), height: readUInt16LE(bytes, 8) };
  }

  if (mime !== 'image/webp' || bytes.byteLength < 16 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'RIFF' || String.fromCharCode(...bytes.subarray(8, 12)) !== 'WEBP') {
    return unknownDimensions();
  }

  const chunkType = String.fromCharCode(...bytes.subarray(12, 16));
  if (chunkType === 'VP8X') {
    if (bytes.byteLength < 30 || readUInt32LE(bytes, 16) < 10) return unknownDimensions();
    return {
      width: readUInt24LE(bytes, 24) + 1,
      height: readUInt24LE(bytes, 27) + 1,
    };
  }
  if (chunkType === 'VP8L') {
    if (bytes.byteLength < 25 || readUInt32LE(bytes, 16) < 5 || bytes[20] !== 0x2f) return unknownDimensions();
    return {
      width: 1 + bytes[21] + ((bytes[22] & 0x3f) << 8),
      height: 1 + ((bytes[22] >> 6) & 0x03) + (bytes[23] << 2) + ((bytes[24] & 0x0f) << 10),
    };
  }
  if (chunkType === 'VP8 ') {
    if (bytes.byteLength < 30 || readUInt32LE(bytes, 16) < 10) return unknownDimensions();
    return {
      width: readUInt16LE(bytes, 26) & 0x3fff,
      height: readUInt16LE(bytes, 28) & 0x3fff,
    };
  }
  return unknownDimensions();
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] * 0x1000000 + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] + (bytes[offset + 1] << 8) + (bytes[offset + 2] << 16) + bytes[offset + 3] * 0x1000000;
}

function readUInt24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] + (bytes[offset + 1] << 8) + (bytes[offset + 2] << 16);
}
