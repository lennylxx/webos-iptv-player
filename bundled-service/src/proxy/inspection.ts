import { isSafeInteger } from '../compat';
import type { EmbeddedAudioTrack, InspectionCue, InspectionMode, InspectionUpdate, InspectionTrack } from '../shared/inspection';
import type { MediaInfo } from '../shared/media-info';
import { parseMkvTracksInfo } from '../shared/mkv-info';
import { EL, eachElement, parseTrack, type MkvSubtitleTrack } from '../shared/mkv-tracks';
import { InspectionReader, type Block, type Sink } from './inspection-reader';
import { MAX_TEXT_BYTES, SubtitleDecoder, trackName, trackText } from './inspection-text';
import type { Mp4Movie } from '../shared/mp4-subtitles';
import { Mp4Samples } from './mp4-subtitles';
import { createLogger } from '../logger';

const log = createLogger('proxy');
const MAX_READERS = 4;
const MAX_TRACKS = 32;
const MAX_BOUNDARIES = 128;
const MAX_EARLY_BYTES = 64 * 1024;
const FALLBACK_SECONDS = 5;

interface Cursor {
  id: number;
  start: number;
  active: boolean;
  reader?: InspectionReader;
  tail?: InspectionReader;
  offset: number;
  early?: Uint8Array;
  prefix?: Uint8Array;
  prefixLength?: number;
  used: number;
}

export class VodInspector implements Sink {
  segmentStart = 0;
  segmentEnd = 0;
  cuesPosition = -1;
  private positions: Record<number, boolean> = {};
  private positionCount = 0;
  private readers: Cursor[] = [];
  private serial = 0;
  private fallback: Record<number, InspectionCue> | null = null;
  private boundaries: { start: number; end: number }[] = [];
  private subtitles: Record<number, MkvSubtitleTrack> = {};
  private decoder = new SubtitleDecoder(() => this.degraded('inflate_queue'));
  private reported: Record<string, boolean> = {};
  private seconds = 0.001;
  private stopped = false;
  private discovered = false;
  private samples?: Mp4Samples;
  private budget = { steps: 0, bytes: 0, cues: 0 };
  private reset: NodeJS.Immediate | null = null;

  constructor(private mode: InspectionMode, private emit: (update: InspectionUpdate) => void) {}

  degraded(reason: 'steps' | 'bytes' | 'readers' | 'samples' | 'inflate_queue' | 'sample_queue' | 'ass_headers' | 'parser'): void {
    if (this.reported[reason] || this.stopped) return;
    this.reported[reason] = true;
    log.warn('event=vod.inspection.degraded', `container=${this.mode}`, `reason=${reason}`);
  }

  private abortInspection(): void {
    this.degraded('parser');
    this.stop();
  }

  private startTurn(): void {
    this.budget.steps = 8192;
    this.budget.bytes = 1024 * 1024;
    this.budget.cues = 64;
    this.reset = setImmediate(() => {
      this.reset = null;
      if (!this.samples?.pending) return;
      this.startTurn();
      try { this.samples.drain(this.budget, this.sendSample); } catch { this.abortInspection(); }
    });
  }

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
      const start = offset;
      const original = chunk;
      let retained = 0;
      try {
        if (!this.reset) this.startTurn();
        if (this.samples) {
          offset += chunk.length;
          return;
        }
        let cursor: Cursor | undefined;
        if (!started) {
          if (--this.budget.steps < 0) return this.degraded('steps');
          started = true;
          let slot = -1;
          if (this.readers.length >= MAX_READERS) {
            for (let i = 0; i < this.readers.length; i++) {
              if (!this.readers[i].active) { slot = i; break; }
            }
            if (slot < 0) return this.degraded('readers');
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
        // A tail moov can describe samples from the first playback chunk.
        // Keep a bounded prefix, never a reference to the video buffer.
        if (this.mode === 'mp4' && offset - cursor.start < MAX_EARLY_BYTES) {
          const from = offset - cursor.start;
          if (!cursor.prefix) cursor.prefix = new Uint8Array(MAX_EARLY_BYTES);
          const count = Math.min(chunk.length, MAX_EARLY_BYTES - from);
          for (let i = 0; i < count; i++) cursor.prefix[from + i] = chunk[i];
          cursor.prefixLength = from + count;
          retained = count;
        }
        if (cursor.reader && cursor.offset > offset) {
          const skip = Math.min(chunk.length, cursor.offset - offset);
          offset += skip;
          if (skip === chunk.length) return;
          chunk = chunk.slice(skip);
        }
        if (!cursor.reader && offset) {
          // Scan a disconnected range while retaining its unparsed prefix
          // in case an earlier response later supplies the missing context.
          if (this.mode === 'mp4' || this.discovered) {
            if (!cursor.tail) cursor.tail = this.openReader(offset);
            cursor.tail.push(chunk, offset, this.budget);
            if (this.stopped) return;
            if (cursor.tail.aligned || this.budget.bytes < MAX_EARLY_BYTES || cursor.used + chunk.length > MAX_EARLY_BYTES) {
              const prefix = cursor.tail.firstCluster - cursor.start;
              if (prefix > cursor.used && prefix <= MAX_EARLY_BYTES && this.budget.bytes >= MAX_EARLY_BYTES + prefix) {
                if (!cursor.early) {
                  cursor.early = new Uint8Array(MAX_EARLY_BYTES);
                  this.budget.bytes -= MAX_EARLY_BYTES;
                }
                this.budget.bytes -= prefix - cursor.used;
                for (let i = 0; cursor.used < prefix; i++) cursor.early[cursor.used++] = chunk[i];
              }
              cursor.reader = cursor.tail;
              cursor.tail = undefined;
              this.trimPrefix(cursor);
              cursor.offset = offset += chunk.length;
              this.flushFallback();
              return;
            }
          }
          if (!cursor.early) {
            if (this.budget.bytes < MAX_EARLY_BYTES) return this.degraded('bytes');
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
            let continuation: InspectionReader | undefined;
            for (const previous of this.readers) {
              if (previous !== pending && previous.reader && previous.start <= pending.start
                  && previous.reader.position >= pending.start && previous.reader.position < pending.start + pending.used) {
                continuation = previous.reader.fork(this.budget);
                if (continuation) break;
              }
            }
            if (!continuation) continue;
            pending.tail = undefined;
            continuation.push(pending.early.subarray(0, pending.used), pending.start, this.budget);
            if (!pending.reader) {
              pending.reader = continuation;
              pending.offset += pending.used;
            }
            pending.early = undefined;
            advanced = true;
          }
        } while (advanced && !this.stopped);
        if (this.discovered) {
          for (const pending of this.readers) {
            if (!pending.early || pending.tail || pending.reader) continue;
            pending.tail = this.openReader(pending.offset);
            pending.tail.push(pending.early.subarray(0, pending.used), pending.offset, this.budget);
            if (!pending.tail.aligned) continue;
            pending.reader = pending.tail;
            pending.tail = undefined;
            pending.offset += pending.used;
            this.trimPrefix(pending);
          }
        }
        this.flushFallback();
      } catch {
        this.abortInspection();
      } finally {
        if (this.samples && retained < original.length) {
          try {
            const bytes = retained ? original.slice(retained) : original;
            this.samples.push(bytes, start + retained, this.budget, this.sendSample);
          } catch { this.abortInspection(); }
        }
      }
    };
  }

  private trimPrefix(cursor: Cursor): void {
    const prefix = cursor.reader!.firstCluster - cursor.start;
    if (prefix > 0 && prefix <= cursor.used) cursor.used = prefix;
    else cursor.early = undefined;
  }

  private flushFallback(): void {
    if (!this.fallback) return;
    for (const key of Object.keys(this.fallback)) this.emit({ cues: [this.fallback[+key]] });
    this.fallback = null;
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

  verified(start: number, end: number): boolean {
    return this.positions[start] || this.boundaries.some(b => b.end === start || (b.start === start && b.end === end))
      || (end !== 9007199254740991 && end === this.segmentEnd);
  }

  index(position: number): void {
    if (position >= this.segmentEnd || this.positions[position] || this.positionCount >= 8192) return;
    this.positions[position] = true;
    this.positionCount++;
  }

  info(info: MediaInfo): void {
    if (this.stopped) return;
    this.emit({ info });
    this.stop();
  }

  private sendSample = (cue: InspectionCue): void => this.emit({ cues: [cue] });

  movie(movie: Mp4Movie): void {
    if (this.stopped || this.samples) return;
    if (!movie.info.videoCodec) return;
    const tracks = movie.tracks;
    this.emit({ info: movie.info, tracks: tracks.map(track => track.description), audioTracks: movie.audioTracks });
    const samples = new Mp4Samples(tracks, () => this.degraded('sample_queue'));
    if (samples.empty) return this.stop();
    this.samples = samples;
    for (const reader of this.readers) {
      if (!reader.prefix || !reader.prefixLength) continue;
      samples.push(reader.prefix.subarray(0, reader.prefixLength), reader.start, this.budget, this.sendSample);
    }
    this.readers = [];
    this.boundaries = [];
  }

  tracks(bytes: Uint8Array): void {
    if (this.discovered || this.stopped) return;
    const info = parseMkvTracksInfo(bytes);
    if (this.mode === 'webm') {
      if (info) this.info(info);
      else this.stop();
      return;
    }
    const tracks: InspectionTrack[] = [];
    let headerBudget = 64 * 1024;
    const audioTracks: EmbeddedAudioTrack[] = [];
    eachElement(bytes, 0, bytes.length, (entry) => {
      if (entry.id !== EL.TrackEntry || entry.next > bytes.length) return;
      const track = parseTrack(bytes, entry, trackName, trackText);
      if (!track) return;
      if ('audio' in track) {
        if (audioTracks.length < MAX_TRACKS && track.audio.language.length <= 64) audioTracks.push(track.audio);
        return;
      }
      const { number, name, language, isDefault, isForced, encoding } = track;
      if (!isSafeInteger(number) || language.length > 64 || tracks.length >= MAX_TRACKS || this.subtitles[number]) return;
      if (encoding?.kind === 'strip' && encoding.prefix.length > MAX_TEXT_BYTES) return;
      const item: InspectionTrack = { number, name, language, isDefault, isForced };
      if (track.webVtt) item.webVtt = track.webVtt;
      if (track.assHeader) {
        const size = Buffer.byteLength(JSON.stringify(track.assHeader), 'utf8');
        if (size > headerBudget) return this.degraded('ass_headers');
        headerBudget -= size;
        item.assHeader = track.assHeader;
      }
      this.subtitles[number] = track;
      tracks.push(item);
    });
    this.discovered = true;
    this.emit({ ...(info ? { info } : {}), tracks, audioTracks });
    if (!tracks.length) this.stop();
  }

  scale(value: number): void {
    if (isSafeInteger(value) && value > 0) this.seconds = value / 1e9;
  }

  accepts(track: number): boolean {
    return !!this.subtitles[track];
  }

  block(block: Block, duration: number): void {
    const { track, offset, time, bytes } = block;
    if (this.stopped || !isSafeInteger(time) || time < 0 || !isSafeInteger(duration)) return;
    if (--this.budget.cues < 0) return this.degraded('samples');
    const start = time * this.seconds;
    const previous = this.fallback?.[track];
    if (previous && this.fallback) {
      if (start > previous.start) previous.end = Math.min(previous.end, Math.max(previous.start + 0.5, start));
      this.emit({ cues: [previous] });
      delete this.fallback[track];
    }
    const end = start + (duration ? duration * this.seconds : FALLBACK_SECONDS);
    if (end <= start) return;
    const encoding = this.subtitles[track].encoding;
    this.decoder.decode(bytes, encoding, (text) => {
      if (this.stopped) return;
      try {
        const cue = { track, offset, start, end, text, fallback: !duration };
        if (!duration && encoding?.kind !== 'zlib') (this.fallback ??= {})[track] = cue;
        else this.emit({ cues: [cue] });
      } catch {
        this.abortInspection();
      }
    });
  }

  stop(): void {
    this.stopped = true;
    this.samples = undefined;
    if (this.reset) clearImmediate(this.reset);
    this.reset = null;
    this.readers = [];
    this.fallback = null;
    this.boundaries = [];
    this.positions = {};
    this.subtitles = {};
    this.decoder.stop();
  }
}
