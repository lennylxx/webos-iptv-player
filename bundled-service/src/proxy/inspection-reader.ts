import { isSafeInteger } from '../compat';
import { parseMp4Info } from '../shared/mp4-info';
import { EL, readElement, readUint, vintLength } from '../shared/mkv-tracks';
import type { MediaInfo } from '../shared/media-info';

export interface Sink {
  info(info: MediaInfo): void;
  tracks(bytes: Uint8Array): void;
  boundary(start: number, end: number): void;
}

const MAX_HEADER = 256 * 1024;
const MAX_OFFSET = 9007199254740991;

// Each step either consumes a fixed field, jumps over a payload, or looks
// for a container boundary after a seek. No view into an HTTP chunk survives.
export class InspectionReader {
  private scratch = new Uint8Array(16);
  private data: Uint8Array = this.scratch;
  private used = 0;
  private need = 0;
  private next: () => void;
  private seeking = false;
  private segmentEnd = 0;
  private done = false;

  constructor(public position: number, private mp4: boolean, private sink: Sink) {
    this.seeking = position !== 0;
    this.next = mp4 ? this.box : this.element;
    this.need = mp4 ? 8 : 1;
  }

  get readingBox(): boolean {
    return this.mp4 && !this.seeking;
  }

  get partial(): boolean {
    return !this.seeking && (this.used > 0 || this.next !== (this.mp4 ? this.box : this.element));
  }

  // A second response can continue a split field without taking the
  // original response's cursor away. Only the working buffer is mutable.
  fork(budget: { bytes: number }): InspectionReader | undefined {
    if (this.done || this.data.length > budget.bytes) return undefined;
    budget.bytes -= this.data.length;
    const copy = new InspectionReader(this.position, this.mp4, this.sink);
    copy.next = this.next;
    copy.used = this.used;
    copy.need = this.need;
    copy.seeking = this.seeking;
    copy.segmentEnd = this.segmentEnd;
    copy.done = this.done;
    copy.data = new Uint8Array(this.data);
    return copy;
  }

  push(chunk: Uint8Array, offset: number, budget: { steps: number; bytes: number }): void {
    let i = this.position - offset;
    while (!this.done && i >= 0 && i < chunk.length) {
      if (--budget.steps < 0) { this.done = true; return; }
      if (this.seeking) {
        // A tail Range can begin inside mdat; retain the size before moov.
        const from = i;
        while (i < chunk.length && i - from < budget.bytes) {
          this.data[this.used++ % 8] = chunk[i++];
          if (this.used >= 8 && this.data[(this.used - 4) % 8] === 109 &&
            this.data[(this.used - 3) % 8] === 111 && this.data[(this.used - 2) % 8] === 111 &&
            this.data[(this.used - 1) % 8] === 118) {
            const ordered = new Uint8Array(16);
            for (let j = 0; j < 8; j++) ordered[j] = this.data[(this.used + j) % 8];
            this.data = ordered;
            this.used = 8;
            this.seeking = false;
            break;
          }
        }
        budget.bytes -= i - from;
        this.position = offset + i;
        if (this.seeking) return;
      }
      if (this.used < this.need) {
        const count = Math.min(this.need - this.used, chunk.length - i);
        if ((budget.bytes -= count) < 0) { this.done = true; return; }
        for (let j = 0; j < count; j++) this.data[this.used++] = chunk[i++];
        this.position += count;
        if (this.used < this.need) return;
      }
      this.next();
      i = this.position - offset;
    }
  }

  private read(size: number, next: () => void): void {
    this.data = size <= 16 ? this.scratch : new Uint8Array(size);
    this.used = 0;
    this.need = size;
    this.next = next;
  }

  private moov(): boolean {
    const b = this.data;
    return b[4] === 109 && b[5] === 111 && b[6] === 111 && b[7] === 118;
  }

  private box(): void {
    let size = readUint(this.data, 0, 4);
    if (size === 1) {
      if (this.used < 16) { this.need = 16; return; }
      size = readUint(this.data, 8, 16);
    }
    const start = this.position - this.used;
    if (size < this.used || !isSafeInteger(start + size)) { this.done = true; return; }
    if (!this.moov()) {
      this.sink.boundary(start, start + size);
      this.position = start + size;
      this.read(8, this.box);
      return;
    }
    const header = this.data;
    const length = this.used;
    this.read(Math.min(MAX_HEADER, size), function (this: InspectionReader) {
      const info = parseMp4Info(this.data.subarray(0, this.used));
      if (info) this.sink.info(info);
      this.done = true;
    });
    this.data.set(header.subarray(0, length));
    this.used = length;
  }

  private element(): void {
    const b = this.data;
    const idSize = vintLength(b[0]);
    if (!idSize || idSize > 4) return this.invalid();
    if (this.used <= idSize) { this.need = idSize + 1; return; }
    const sizeSize = vintLength(b[idSize]);
    if (!sizeSize) return this.invalid();
    if (this.used < idSize + sizeSize) { this.need = idSize + sizeSize; return; }
    const el = readElement(b, 0, MAX_OFFSET);
    if (!el) return this.invalid();
    const id = el.id;
    const unknown = el.next === MAX_OFFSET;
    const size = el.next - this.used;
    const end = unknown ? this.segmentEnd || MAX_OFFSET : this.position + size;
    if (!isSafeInteger(end) || (this.segmentEnd && end > this.segmentEnd)) return this.invalid();
    if (!this.segmentEnd && id === EL.Segment) {
      this.segmentEnd = end;
    } else if (this.segmentEnd && id === EL.Tracks && size && size <= MAX_HEADER) {
      return this.read(size, function (this: InspectionReader) {
        this.sink.tracks(this.data.subarray(0, size));
        this.done = true;
      });
    } else {
      this.position = end;
    }
    this.read(1, this.element);
  }

  private invalid(): void {
    this.done = true;
  }
}
