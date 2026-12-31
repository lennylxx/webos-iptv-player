import * as zlib from 'zlib';
import { bufferFrom, bufferFromBytes } from '../compat';
import type { MkvContentEncoding } from '../shared/mkv-tracks';

export const MAX_TEXT_BYTES = 16 * 1024;
const MAX_INFLATERS = 8;
const MAX_WAITING = 56;
const MAX_WAITING_BYTES = 128 * 1024;

export function trackName(bytes: Uint8Array, start: number, end: number): string {
  return trackText(bytes, start, Math.min(start + 512, end));
}

export function trackText(bytes: Uint8Array, start: number, end: number): string {
  let stop = start;
  while (stop < end && bytes[stop]) stop++;
  return bufferFromBytes(bytes.subarray(start, stop)).toString('utf8');
}

export function subtitleText(bytes: Buffer, stop: number, encoding: 'utf8' | 'utf16le' = 'utf8'): string {
  if (encoding === 'utf8') while (stop && !bytes[stop - 1]) stop--;
  const line = bytes.toString(encoding, 0, stop);
  if (!line.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(line)) return '';
  // Only a replacement character can signal malformed UTF-8 on old Node.
  if (encoding === 'utf8' && line.indexOf('\ufffd') >= 0) {
    const encoded = bufferFrom(line, 'utf8');
    if (encoded.length !== stop) return '';
    for (let i = 0; i < stop; i++) if (encoded[i] !== bytes[i]) return '';
  }
  return line.replace(/^\ufeff/, '');
}

export class SubtitleDecoder {
  constructor(private onOverflow?: () => void) {}

  private active: zlib.Inflate[] = [];
  private waiting: { input: Buffer; accept: (line: string) => void }[] = [];
  private waitingBytes = 0;
  private scratch?: Buffer;

  private text(bytes: Buffer, stop: number, accept: (line: string) => void): void {
    const line = subtitleText(bytes, stop);
    if (line) accept(line);
  }

  decode(bytes: Uint8Array, encoding: MkvContentEncoding | undefined, accept: (line: string) => void): void {
    if (!encoding || encoding.kind === 'strip') {
      const prefix = encoding?.prefix;
      const size = (prefix?.length || 0) + bytes.length;
      if (size > MAX_TEXT_BYTES) return;
      if (!this.scratch || this.scratch.length < size) {
        this.scratch = bufferFromBytes(new Uint8Array(Math.min(MAX_TEXT_BYTES, Math.max(256, size * 2))));
      }
      let pos = 0;
      if (prefix) for (let i = 0; i < prefix.length; i++) this.scratch[pos++] = prefix[i];
      for (let i = 0; i < bytes.length; i++) this.scratch[pos++] = bytes[i];
      return this.text(this.scratch, size, accept);
    }
    if (bytes.length > MAX_TEXT_BYTES) return;
    if (this.active.length >= MAX_INFLATERS) {
      if (this.waiting.length >= MAX_WAITING || this.waitingBytes + bytes.length > MAX_WAITING_BYTES) return this.onOverflow?.();
      this.waiting.push({ input: bufferFromBytes(bytes), accept });
      this.waitingBytes += bytes.length;
      return;
    }
    this.inflate(bufferFromBytes(bytes), accept);
  }

  // inflateSync has no output limit on the TV. Limit both live inflaters and their output.
  private inflate(input: Buffer, accept: (line: string) => void): void {
    const stream = zlib.createInflate({ chunkSize: 4096 });
    this.active.push(stream);
    const chunks: Buffer[] = [];
    let size = 0;
    const remove = (): boolean => {
      const index = this.active.indexOf(stream);
      if (index < 0) return false;
      this.active.splice(index, 1);
      const next = this.waiting.shift();
      if (next) {
        this.waitingBytes -= next.input.length;
        this.inflate(next.input, next.accept);
      }
      return true;
    };
    stream.on('error', remove);
    stream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_TEXT_BYTES) chunks.push(chunk);
    });
    stream.on('end', () => {
      if (remove() && size <= MAX_TEXT_BYTES) this.text(Buffer.concat(chunks, size), size, accept);
    });
    let offset = 0;
    // Closing an in-flight write aborts Node 0.12. Only close between
    // writes, limiting expansion after the cap to one small input fragment.
    const write = (): void => {
      if (size > MAX_TEXT_BYTES || this.active.indexOf(stream) < 0) {
        remove();
        stream.close();
      } else if (offset >= input.length) {
        stream.end();
      } else {
        const part = input.slice(offset, offset + 64);
        offset += part.length;
        stream.write(part, () => { setImmediate(write); });
      }
    };
    write();
  }

  stop(): void {
    this.waiting = [];
    this.waitingBytes = 0;
    this.active = [];
    this.scratch = undefined;
  }
}
