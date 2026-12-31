import { isSafeInteger } from '../compat';
import { Mp4Movie } from '../shared/mp4-subtitles';
import { eachBox, extendedLanguage } from '../shared/mp4-info';
import { EL, eachElement, readElement, readUint, vintLength } from '../shared/mkv-tracks';
import { MAX_TEXT_BYTES, trackName } from './inspection-text';

export interface Block {
  track: number;
  offset: number;
  time: number;
  bytes: Uint8Array;
}

export interface Sink {
  degraded(reason: 'steps' | 'bytes'): void;
  movie(movie: Mp4Movie): void;
  tracks(bytes: Uint8Array): void;
  scale(value: number): void;
  accepts(track: number): boolean;
  block(block: Block, duration: number): void;
  boundary(start: number, end: number): void;
  verified(start: number, end: number): boolean;
  segmentStart: number;
  segmentEnd: number;
  cuesPosition: number;
  index(position: number): void;
}

const MAX_HEADER = 256 * 1024;
const MP4_TRACK_PREFIX = 8192;
const MAX_OFFSET = 9007199254740991;
const TIMESTAMP = 0xe7;
const MAX_CANDIDATE_BYTES = 64 * 1024;
const MAX_CANDIDATE_BLOCKS = 64;

interface CandidateCluster {
  start: number;
  end: number;
  timestamp: number;
  bytes: number;
  blocks: { block: Block; duration: number }[];
}

// Each step either consumes a fixed field, jumps over a payload, or looks
// for a container boundary after a seek. No view into an HTTP chunk survives.
export class InspectionReader {
  firstCluster = -1;
  private scratch = new Uint8Array(16);
  private text?: Uint8Array;
  private data: Uint8Array = this.scratch;
  private used = 0;
  private need = 0;
  private next: () => void;
  private seeking = false;
  private candidate = false;
  private tentative: CandidateCluster | null = null;
  private segmentEnd = 0;
  private clusterEnd = 0;
  private unknownCluster = false;
  private timestamp = -1;
  private groupEnd = 0;
  private groupOffset = 0;
  private blocks = 0;
  private pending: Block | null = null;
  private duration = 0;
  private done = false;
  private movie?: Mp4Movie;
  private movieEnd = 0;

  constructor(public position: number, private mp4: boolean, private sink: Sink) {
    this.seeking = position !== 0;
    if (!mp4 && position && position === sink.cuesPosition) {
      this.seeking = false;
      this.segmentEnd = sink.segmentEnd;
    }
    this.next = mp4 ? this.box : this.element;
    this.need = mp4 ? 8 : 1;
  }

  get aligned(): boolean {
    return !this.seeking && (!this.candidate || !!this.tentative);
  }

  get partial(): boolean {
    return !this.seeking && (!!this.movie || this.used > 0 || this.groupEnd > 0 || this.next !== (this.mp4 ? this.box : this.element));
  }

  // A second response can continue a split field without taking the
  // original response's cursor away. Only the working buffer is mutable.
  fork(budget: { bytes: number }): InspectionReader | undefined {
    if (this.done || this.data.length > budget.bytes) return undefined;
    budget.bytes -= this.data.length;
    const copy = new InspectionReader(this.position, this.mp4, this.sink);
    copy.next = this.next;
    copy.movie = this.movie?.fork();
    copy.movieEnd = this.movieEnd;
    copy.used = this.used;
    copy.need = this.need;
    copy.seeking = this.seeking;
    copy.candidate = this.candidate;
    copy.firstCluster = this.firstCluster;
    if (this.tentative) copy.tentative = { ...this.tentative, blocks: this.tentative.blocks.slice() };
    copy.segmentEnd = this.segmentEnd;
    copy.clusterEnd = this.clusterEnd;
    copy.unknownCluster = this.unknownCluster;
    copy.timestamp = this.timestamp;
    copy.groupEnd = this.groupEnd;
    copy.groupOffset = this.groupOffset;
    copy.blocks = this.blocks;
    if (this.pending) copy.pending = { ...this.pending, bytes: new Uint8Array(this.pending.bytes) };
    copy.duration = this.duration;
    copy.done = this.done;
    if (this.data === this.scratch) copy.scratch.set(this.scratch);
    else if (this.data === this.text) copy.data = copy.text = new Uint8Array(this.data);
    else copy.data = new Uint8Array(this.data);
    return copy;
  }

  push(chunk: Uint8Array, offset: number, budget: { steps: number; bytes: number }): void {
    let i = this.position - offset;
    while (!this.done && i >= 0 && i < chunk.length) {
      if (--budget.steps < 0) return this.finish('steps');
      if (this.seeking) {
        if (this.mp4) {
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
        } else {
          const marker = [0x1f, 0x43, 0xb6, 0x75];
          while (i < chunk.length && offset + i !== this.sink.cuesPosition && this.used < 4 && budget.bytes-- > 0) {
            const value = chunk[i++];
            if (value === marker[this.used]) this.data[this.used++] = value;
            else {
              this.data[0] = value;
              this.used = value === marker[0] ? 1 : 0;
            }
          }
          this.position = offset + i;
          if (this.position === this.sink.cuesPosition) {
            this.seeking = this.candidate = false;
            this.segmentEnd = this.sink.segmentEnd;
            this.read(1, this.element);
            continue;
          }
          if (this.used < 4) return;
          this.segmentEnd = this.sink.segmentEnd || MAX_OFFSET;
          this.candidate = true;
        }
        this.seeking = false;
      }
      if (this.used < this.need) {
        const count = Math.min(this.need - this.used, chunk.length - i);
        if ((budget.bytes -= count) < 0) return this.finish('bytes');
        for (let j = 0; j < count; j++) this.data[this.used++] = chunk[i++];
        this.position += count;
        if (this.used < this.need) return;
      }
      this.next();
      i = this.position - offset;
    }
  }

  private read(size: number, next: () => void, buffer?: Uint8Array): void {
    this.data = buffer || (size <= 16 ? this.scratch : new Uint8Array(size));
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
    if (this.movie) {
      const end = start + size;
      if (end > this.movieEnd) { this.done = true; return; }
      const type = String.fromCharCode(this.data[4], this.data[5], this.data[6], this.data[7]);
      if (type !== 'mvhd' && type !== 'trak') return this.nextBox(end);
      // Large video sample tables precede subtitle tracks in many movies.
      // Read only the prefix needed for media info and jump to the next track.
      const content = this.position;
      const limit = Math.min(MAX_HEADER, end - content);
      this.read(Math.min(MP4_TRACK_PREFIX, limit), function (this: InspectionReader) {
        const bytes = this.data.subarray(0, this.used);
        const result = this.movie!.add(type, bytes, this.used < limit);
        if (!result) {
          this.data = new Uint8Array(limit);
          this.data.set(bytes);
          this.need = limit;
          return;
        }
        // elng may follow minf. Skip the sample table instead of copying it.
        if (typeof result === 'object' && content + result.end <= end) {
          const length = Math.min(MP4_TRACK_PREFIX, result.end - result.start);
          const overlap = this.used - result.start;
          if (overlap < length) {
            this.position = Math.max(this.position, content + result.start);
            this.read(length, function (this: InspectionReader) {
              const audio = this.movie!.audioTracks;
              eachBox(this.data, 0, length, (name, from, to, complete) => {
                if (name !== 'elng' || !complete) return;
                const language = extendedLanguage(this.data, from, to);
                if (language) audio[result.audioIndex] = { ...audio[result.audioIndex], language };
              });
              this.nextBox(end);
            });
            if (overlap > 0) {
              this.data.set(bytes.subarray(result.start));
              this.used = overlap;
            }
            return;
          }
        }
        this.nextBox(end);
      });
      return;
    }
    if (!this.moov()) {
      this.sink.boundary(start, start + size);
      this.position = start + size;
      this.read(8, this.box);
      return;
    }
    this.movie = new Mp4Movie(trackName);
    this.movieEnd = start + size;
    this.nextBox(this.position);
  }

  private nextBox(position: number): void {
    this.position = position;
    if (position === this.movieEnd) this.finish();
    else this.read(8, this.box);
  }

  private finish(reason?: 'steps' | 'bytes'): void {
    if (reason) this.sink.degraded(reason);
    this.done = true;
    if (this.movie) this.sink.movie(this.movie);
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
    const start = this.position - this.used;
    const unknown = el.next === MAX_OFFSET;
    const size = el.next - this.used;
    const end = unknown ? this.segmentEnd || MAX_OFFSET : this.position + size;
    const trial = this.tentative;
    if (trial && start === trial.end && id !== EL.Cluster) return this.invalid();
    if (this.unknownCluster && !this.groupEnd && (id === EL.Cluster || id === EL.Cues)) this.clusterEnd = 0;
    const parent = this.groupEnd || this.clusterEnd || this.segmentEnd || MAX_OFFSET;
    if (!isSafeInteger(end) || end > parent || (unknown && id !== EL.Segment && id !== EL.Cluster)) {
      return this.invalid();
    }
    // A marker alone is not a seek boundary. Require a plausible first
    // Cluster child and its timestamp before accepting any blocks.
    if (this.candidate && this.clusterEnd && id !== TIMESTAMP && id !== 0xbf && id !== 0xec) return this.invalid();
    if (!this.segmentEnd && id === EL.Segment) {
      this.segmentEnd = end;
      this.sink.segmentStart = this.position;
      this.sink.segmentEnd = end;
    } else if (this.segmentEnd && !this.clusterEnd && id === EL.SeekHead && size && size <= 16384) {
      return this.read(size, function (this: InspectionReader) {
        eachElement(this.data, 0, size, seek => {
          if (seek.id !== EL.Seek || seek.next > size) return;
          let target = 0;
          let relative = -1;
          eachElement(this.data, seek.start, seek.end, field => {
            if (field.next > seek.end || field.end - field.start > 8) return;
            if (field.id === EL.SeekID) target = readUint(this.data, field.start, field.end);
            if (field.id === EL.SeekPosition) relative = readUint(this.data, field.start, field.end);
          });
          const at = this.sink.segmentStart + relative;
          if (target === EL.Cues && relative >= 0 && at < this.segmentEnd) this.sink.cuesPosition = at;
        });
        this.advance();
      });
    } else if (this.segmentEnd && !this.clusterEnd && id === EL.Cues && size && size <= MAX_HEADER) {
      return this.read(size, function (this: InspectionReader) {
        eachElement(this.data, 0, size, point => {
          if (point.id !== EL.CuePoint || point.next > size) return;
          eachElement(this.data, point.start, point.end, positions => {
            if (positions.id !== EL.CueTrackPositions || positions.next > point.end) return;
            eachElement(this.data, positions.start, positions.end, field => {
              if (field.id !== EL.CueClusterPosition || field.next > positions.end || field.end - field.start > 8) return;
              this.sink.index(this.sink.segmentStart + readUint(this.data, field.start, field.end));
            });
          });
        });
        this.advance();
      });
    } else if (this.segmentEnd && !this.clusterEnd && id === EL.Cluster) {
      if (this.firstCluster < 0) this.firstCluster = start;
      if (this.candidate && !trial && !this.sink.verified(start, end)) {
        if (unknown || !size) return this.invalid();
        this.tentative = { start, end, timestamp: -1, bytes: 0, blocks: [] };
      }
      this.clusterEnd = end;
      this.unknownCluster = unknown;
      this.timestamp = -1;
      if (!unknown && !this.candidate) this.sink.boundary(start, end);
    } else if (this.segmentEnd && !this.clusterEnd && id === EL.Tracks && size && size <= MAX_HEADER) {
      return this.read(size, function (this: InspectionReader) {
        this.sink.tracks(this.data.subarray(0, size));
        this.advance();
      });
    } else if (this.segmentEnd && !this.clusterEnd && id === EL.Info && size && size <= 16384) {
      return this.read(size, function (this: InspectionReader) {
        let pos = 0;
        while (pos < size) {
          const field = readElement(this.data, pos, size);
          if (!field || field.next > size) break;
          if (field.id === EL.TimecodeScale && field.end - field.start <= 8) {
            this.sink.scale(readUint(this.data, field.start, field.end));
          }
          pos = field.next;
        }
        this.advance();
      });
    } else if (this.clusterEnd && !this.groupEnd && id === TIMESTAMP && size && size <= 8) {
      return this.read(size, function (this: InspectionReader) {
        this.timestamp = readUint(this.data, 0, size);
        const pending = this.tentative;
        if (pending) {
          if (!isSafeInteger(this.timestamp)) return this.invalid();
          if (this.position <= pending.end) {
            if (pending.timestamp >= 0) return this.invalid();
            pending.timestamp = this.timestamp;
          } else {
            if (pending.timestamp < 0 || this.timestamp < pending.timestamp) return this.invalid();
            this.sink.boundary(pending.start, pending.end);
            for (const item of pending.blocks) this.sink.block(item.block, item.duration);
            this.tentative = null;
          }
        }
        this.candidate = false;
        this.advance();
      });
    } else if (this.clusterEnd && !this.groupEnd && id === EL.BlockGroup) {
      this.groupEnd = end;
      this.groupOffset = start;
      this.blocks = this.duration = 0;
    } else if (this.groupEnd && id === EL.BlockDuration && size && size <= 8) {
      return this.read(size, function (this: InspectionReader) {
        this.duration = readUint(this.data, 0, size);
        this.advance();
      });
    } else if (this.clusterEnd && id === (this.groupEnd ? EL.Block : EL.SimpleBlock)) {
      if (this.groupEnd) this.blocks++;
      if (this.timestamp >= 0 && size > 4 && size <= MAX_TEXT_BYTES + 11) {
        return this.read(1, function (this: InspectionReader) { this.blockHeader(start, end); });
      }
      this.position = end;
    } else if (trial && !this.groupEnd && id !== 0xbf && id !== 0xec && id !== 0xa7 && id !== 0xab && id !== 0x5854) {
      return this.invalid();
    } else {
      this.position = end;
    }
    this.advance();
  }

  private invalid(): void {
    if (!this.candidate && !this.tentative) { this.done = true; return; }
    this.tentative = null;
    this.pending = null;
    this.firstCluster = -1;
    this.groupEnd = 0;
    this.candidate = false;
    this.clusterEnd = 0;
    this.seeking = true;
    this.read(1, this.element);
  }

  private blockHeader(start: number, end: number): void {
    const length = vintLength(this.data[0]);
    if (length && end - this.position + this.used > length + 3) {
      if (this.used < length + 3) { this.need = length + 3; return; }
      const b = this.data;
      let track = b[0] & (0xff >> length);
      for (let i = 1; i < length; i++) track = track * 256 + b[i];
      const size = end - this.position;
      if (!(b[length + 2] & 6) && size <= MAX_TEXT_BYTES && this.sink.accepts(track)) {
        const relative = (b[length] << 24 >> 16) + b[length + 1];
        const time = this.timestamp + relative;
        const offset = this.groupEnd ? this.groupOffset : start;
        // A BlockGroup keeps its payload until BlockDuration arrives.
        // Other fields use scratch, and the decoder copies async input.
        if (!this.text || this.text.length < size) {
          this.text = new Uint8Array(Math.min(MAX_TEXT_BYTES, Math.max(256, size * 2)));
        }
        return this.read(size, function (this: InspectionReader) {
          const block = { track, offset, time, bytes: this.data.subarray(0, size) };
          if (this.groupEnd) this.pending = block;
          else this.emitBlock(block, 0);
          this.advance();
        }, this.text);
      }
    }
    this.position = end;
    this.advance();
  }

  private emitBlock(block: Block, duration: number): void {
    const trial = this.tentative;
    if (!trial) return this.sink.block(block, duration);
    if (trial.blocks.length >= MAX_CANDIDATE_BLOCKS || trial.bytes + block.bytes.length > MAX_CANDIDATE_BYTES) return;
    trial.bytes += block.bytes.length;
    trial.blocks.push({ block: { ...block, bytes: new Uint8Array(block.bytes) }, duration });
  }

  private advance(): void {
    if (this.position === this.groupEnd) {
      if (this.pending && this.blocks === 1) this.emitBlock(this.pending, this.duration);
      this.pending = null;
      this.groupEnd = 0;
    }
    if (this.position === this.clusterEnd) {
      this.clusterEnd = 0;
      if (this.tentative) this.candidate = true;
    }
    if (this.position === this.segmentEnd) this.done = true;
    this.read(1, this.element);
  }
}
