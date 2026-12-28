import { strFromU8, strToU8 } from 'fflate';
import { SnappyCompressor } from 'snappyjs/snappy_compressor';
import { SnappyDecompressor } from 'snappyjs/snappy_decompressor';

// Compression and expansion are synchronous. Reuse a pair of buffers per
// thread instead of leaving a guide's worth of byte arrays for the GC.
const MAX_BYTES = 512 * 1024;
const decoder = new TextDecoder('utf-16le', { ignoreBOM: true });
let plain: Uint8Array | undefined;
let compressed: Uint8Array | undefined;

export function compressText(text: string): string {
  // Preserve unpaired surrogates, which a decoder would otherwise replace.
  if (text.length > MAX_BYTES / 2 || /[\ud800-\udbff](?![\udc00-\udfff])|(?:^|[^\ud800-\udbff])[\udc00-\udfff]/.test(text)) {
    return 'r' + text;
  }
  const bytes = (plain ??= new Uint8Array(MAX_BYTES)).subarray(0, text.length * 2);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes[i * 2] = code;
    bytes[i * 2 + 1] = code >>> 8;
  }
  const compressor = new SnappyCompressor(bytes);
  const size = compressor.maxCompressedLength();
  if (!compressed || compressed.length < size) compressed = new Uint8Array(Math.max(MAX_BYTES, size));
  const length = compressor.compressToBuffer(compressed);
  return length < bytes.length ? 's' + strFromU8(compressed.subarray(0, length), true) : 'r' + text;
}

export function expandText(value: string): string {
  if (value[0] === 'r') return value.slice(1);
  if (value[0] !== 's' || value.length > MAX_BYTES + 1) throw new TypeError('Invalid text block');
  const reader = new SnappyDecompressor(strToU8(value.slice(1), true));
  const length = reader.readUncompressedLength();
  if (length < 0 || length > MAX_BYTES || length % 2) throw new TypeError('Invalid text length');
  const bytes = (plain ??= new Uint8Array(MAX_BYTES)).subarray(0, length);
  if (!reader.uncompressToBuffer(bytes.fill(0))) throw new TypeError('Invalid compressed text');
  return decoder.decode(bytes);
}
