import { isSafeInteger } from '../compat';
import type { InspectionMode, InspectionUpdate } from '../shared/inspection';
import type { MediaInfo } from '../shared/media-info';
import { parseMkvTracksInfo } from '../shared/mkv-info';
import { InspectionReader, type Sink } from './inspection-reader';

const MAX_READERS = 4;
const MAX_BOUNDARIES = 128;
const MAX_EARLY_BYTES = 64 * 1024;

interface Cursor {
  id: number;
  start: number;
  active: boolean;
  reader?: InspectionReader;
  tail?: InspectionReader;
  offset: number;
  early?: Uint8Array;
  used: number;
}

export class VodInspector implements Sink {
  private readers: Cursor[] = [];
  private serial = 0;
  private boundaries: { start: number; end: number }[] = [];
  private stopped = false;
  private budget = { steps: 0, bytes: 0 };
  private reset: NodeJS.Immediate | null = null;

  constructor(private mode: InspectionMode, private emit: (update: InspectionUpdate) => void) {}

  response(offset: number): (chunk: Buffer | null) => void {
    const id = ++this.serial;
    let started = false;
    return (chunk) => {
      if (chunk === null) {
        for (const current of this.readers) if (current.id === id) current.active = false;
        started = true;
        return;
      }
      if (this.stopped || !chunk.length || offset < 0 || !isSafeInteger(offset + chunk.length)) return;
      try {
        if (!this.reset) {
          this.budget = { steps: 8192, bytes: 1024 * 1024 };
          this.reset = setImmediate(() => { this.reset = null; });
        }
        let cursor: Cursor | undefined;
        if (!started) {
          if (--this.budget.steps < 0) return;
          started = true;
          let slot = -1;
          if (this.readers.length >= MAX_READERS) {
            for (let i = 0; i < this.readers.length; i++) {
              if (!this.readers[i].active) { slot = i; break; }
            }
            if (slot < 0) return;
          }
          cursor = { id, start: offset, active: true, offset, used: 0 };
          // The reader can jump past an unread payload of known length.
          let nearest: Cursor | undefined;
          for (let i = this.readers.length - 1; i >= 0; i--) {
            const previous = this.readers[i];
            if (!previous.reader || previous.start > offset || previous.reader.position < offset
                || previous.offset - offset > MAX_EARLY_BYTES || !offset) continue;
            if (previous.offset !== offset && !previous.reader.partial && this.mode === 'mp4') continue;
            if (!nearest || previous.offset < nearest.offset) nearest = previous;
          }
          if (nearest?.reader) {
            cursor.reader = nearest.reader.fork(this.budget);
            if (cursor.reader) cursor.offset = nearest.offset;
          }
          if (slot >= 0) this.readers.splice(slot, 1);
          this.readers.push(cursor);
        } else {
          for (const current of this.readers) if (current.id === id && current.active) cursor = current;
        }
        if (!cursor) return;
        if (cursor.reader && cursor.offset > offset) {
          const skip = Math.min(chunk.length, cursor.offset - offset);
          offset += skip;
          if (skip === chunk.length) return;
          chunk = chunk.slice(skip);
        }
        if (!cursor.reader && offset) {
          // A tail range may contain a whole moov or continue a header
          // whose earlier bytes have not arrived yet.
          if (this.mode === 'mp4') {
            if (!cursor.tail) cursor.tail = this.openReader(offset);
            cursor.tail.push(chunk, offset, this.budget);
            if (this.stopped) return;
            if (cursor.tail.readingBox || this.budget.bytes < MAX_EARLY_BYTES || cursor.used + chunk.length > MAX_EARLY_BYTES) {
              cursor.reader = cursor.tail;
              cursor.tail = undefined;
              cursor.early = undefined;
              cursor.offset = offset += chunk.length;
              return;
            }
          }
          if (!cursor.early) {
            if (this.budget.bytes < MAX_EARLY_BYTES) return;
            this.budget.bytes -= MAX_EARLY_BYTES;
            cursor.early = new Uint8Array(MAX_EARLY_BYTES);
          }
          const count = Math.min(MAX_EARLY_BYTES - cursor.used, chunk.length, this.budget.bytes);
          for (let i = 0; i < count; i++) cursor.early[cursor.used++] = chunk[i];
          this.budget.bytes -= count;
          offset += chunk.length;
        } else {
          if (!cursor.reader) cursor.reader = this.openReader(offset);
          cursor.reader.push(chunk, offset, this.budget);
          cursor.offset = offset += chunk.length;
        }
        // Either response can grow past the overlap and connect the ranges.
        // Each pass consumes at least one pending buffer or stops.
        let advanced: boolean;
        do {
          advanced = false;
          for (const pending of this.readers) {
            if (!pending.early) continue;
            for (const previous of this.readers) {
              if (previous.reader && previous.start <= pending.offset && previous.reader.position >= pending.offset
                  && previous.reader.position < pending.offset + pending.used) {
                pending.reader = previous.reader.fork(this.budget);
                if (pending.reader) break;
              }
            }
            if (!pending.reader) continue;
            pending.tail = undefined;
            pending.reader.push(pending.early.subarray(0, pending.used), pending.offset, this.budget);
            pending.early = undefined;
            pending.offset += pending.used;
            advanced = true;
          }
        } while (advanced && !this.stopped);
      } catch {
        this.stop();
      }
    };
  }

  private openReader(offset: number): InspectionReader {
    let start = offset;
    for (const boundary of this.boundaries) {
      if (offset > boundary.start && offset < boundary.end) start = boundary.end;
    }
    return new InspectionReader(start, this.mode === 'mp4', this);
  }

  boundary(start: number, end: number): void {
    if (this.boundaries.length === MAX_BOUNDARIES) this.boundaries.shift();
    this.boundaries.push({ start, end });
  }

  info(info: MediaInfo): void {
    if (this.stopped) return;
    this.emit({ info });
    this.stop();
  }

  tracks(bytes: Uint8Array): void {
    const info = parseMkvTracksInfo(bytes);
    if (info) this.info(info);
    else this.stop();
  }

  stop(): void {
    this.stopped = true;
    if (this.reset) clearImmediate(this.reset);
    this.reset = null;
    this.readers = [];
    this.boundaries = [];
  }
}
