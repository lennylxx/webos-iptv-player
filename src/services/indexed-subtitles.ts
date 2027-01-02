import { FetchSession } from '../utils/fetch-session';
import { createLogger } from '../utils/logger';
import type { ProgressiveCueSource } from './vod-subtitles';
import type { VttCue } from '../utils/webvtt';
import type { SavedTrack, SavedCue } from './indexed-cue-cache';
import type { InspectionTrack } from '../../shared/inspection';

const log = createLogger('EmbeddedSubs');

export const REQUEST_TIMEOUT = 15000;
// Panels can block a client that sends requests in quick succession, so reads
// of one file go one at a time, at most one a second: a native player reading
// the subtitles along with the video asks about as often.
export const MIN_REQUEST_GAP_MS = 1000;
// Cues load this far ahead of the playback position, and from this far before it.
export const LOOKAHEAD_S = 180;
const LOOK_BEHIND_S = 10;
// Failed reads wait 1, 2, 4, 8 and 16 s before the next; then loading pauses
// until the viewer seeks or shows the track again.
export const MAX_FAILURES = 5;
const BACKOFF_MS = 1000;

class RangeReadError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
  }
}

export function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

/**
 * Range reads of one file, one at a time and paced. The first answer's URL is
 * kept, so the panel's redirect to its media server is followed once; a failed
 * read goes once more through the original URL, whose redirect may carry a
 * fresh token.
 */
export class RangeReader {
  private current: string;
  private queue: Promise<unknown> = Promise.resolve();
  private lastStart = -Infinity;
  private total = 0;

  get fileSize(): number { return this.total; }

  constructor(private readonly url: string, private readonly gapMs = MIN_REQUEST_GAP_MS) {
    this.current = url;
  }

  read(start: number, length: number, signal: AbortSignal): Promise<Uint8Array> {
    const run = this.queue.then(() => this.paced(start, length, signal));
    this.queue = run.catch(() => {});
    return run;
  }

  private async paced(start: number, length: number, signal: AbortSignal): Promise<Uint8Array> {
    await this.turn(signal);
    try {
      return await this.readFrom(this.current, start, length, signal);
    } catch (error) {
      if (signal.aborted || this.current === this.url) throw error;
      this.current = this.url;
      await this.turn(signal);
      return this.readFrom(this.url, start, length, signal);
    }
  }

  // Waits out the gap since the last request. Clamped, so a clock set back
  // can't hold every read.
  private async turn(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new RangeReadError('cancelled');
    await wait(Math.min(this.gapMs, this.lastStart + this.gapMs - Date.now()), signal);
    if (signal.aborted) throw new RangeReadError('cancelled');
    this.lastStart = Date.now();
  }

  private async readFrom(url: string, start: number, length: number, signal: AbortSignal): Promise<Uint8Array> {
    const session = new FetchSession(url, { timeout: REQUEST_TIMEOUT, signal });
    try {
      const res = await session.open({ headers: { Range: `bytes=${start}-${start + length - 1}` } });
      // A 200 ignored the range and would send the whole file.
      if (res.status !== 206) throw new RangeReadError(`http_${res.status}`);
      const range = res.headers.get('Content-Range');
      if (range && Number(/^bytes (\d+)-/i.exec(range)?.[1]) !== start) throw new RangeReadError('invalid_range');
      if (start === 0 && range) {
        const match = /^bytes 0-(\d+)\/(\d+)$/i.exec(range);
        const total = Number(match?.[2]);
        if (Number.isSafeInteger(total) && total > Number(match?.[1])) this.total = total;
      }
      if (res.url) this.current = res.url;
      return await session.readPrefix(length);
    } finally {
      session.close();
    }
  }
}

export function failureReason(error: unknown): string {
  if (error instanceof RangeReadError) return error.reason;
  if (error instanceof Error && error.name === 'FetchStopError') return 'timeout';
  return 'network';
}


export interface CuePoint { time: number; duration: number }

/** One subtitle track's cues, read block by block around the playback position. */
export abstract class IndexedTrackCues<P extends CuePoint, T extends InspectionTrack> implements ProgressiveCueSource {
  private readonly cues: Array<VttCue | VttCue[] | null | undefined>;
  private queue: number[] = [];
  private position = 0;
  private running = false;
  private active = false;
  protected stopped = false;
  private failures = 0;
  // Bumped by each focus, whose queue already holds a block read meanwhile.
  private generation = 0;
  private remaining: number;
  protected abort = new AbortController();
  private readonly listeners = new Set<(added: VttCue[]) => void>();
  /** Called when repeated failures pause the load. */
  onPaused: (() => void) | null = null;
  onSampleRead?: () => void;
  private resolveDone!: (cues: VttCue[]) => void;
  readonly done: Promise<VttCue[]>;

  constructor(
    protected readonly reader: RangeReader,
    readonly track: T,
    protected readonly points: P[],
    restored: SavedCue[] = [],
  ) {
    this.cues = new Array(points.length);
    this.remaining = points.length;
    for (const saved of restored) {
      const [index, start, end, text, settings] = saved as [number, number?, number?, string?, VttCue['settings']?];
      if (!(index >= 0 && index < points.length)) continue;
      const previous = this.cues[index];
      if (previous !== undefined && (this.track.mp4Codec !== 'wvtt' || !previous || saved.length === 1)) continue;
      if (saved.length === 1) this.cues[index] = null;
      else if (typeof start === 'number' && typeof end === 'number' && typeof text === 'string') {
        const cue = { start, end, text, ...(settings ? { settings } : {}) };
        if (previous) {
          if (Array.isArray(previous)) previous.push(cue);
          else this.cues[index] = [previous, cue];
          continue;
        }
        this.cues[index] = cue;
      } else continue;
      this.remaining--;
    }
    this.done = new Promise<VttCue[]>((resolve) => { this.resolveDone = resolve; });
    if (!this.remaining) this.resolveDone(this.loaded);
  }

  /** The index and the blocks read so far, to save. */
  snapshot(): SavedTrack<P> {
    const cues: SavedCue[] = [];
    this.cues.forEach((sample, index) => {
      if (sample === null) cues.push([index]);
      else if (sample) for (const cue of Array.isArray(sample) ? sample : [sample]) {
        cues.push(cue.settings ? [index, cue.start, cue.end, cue.text, cue.settings] : [index, cue.start, cue.end, cue.text]);
      }
    });
    return { points: this.points, cues };
  }

  /** Indexed blocks, including any that turn out empty. */
  get size(): number {
    return this.points.length;
  }

  get resolvedSamples(): number {
    return this.points.length - this.remaining;
  }

  get assHeader(): string | undefined { return this.track.assHeader; }

  get loaded(): VttCue[] {
    const loaded: VttCue[] = [];
    for (const sample of this.cues) {
      if (Array.isArray(sample)) loaded.push(...sample);
      else if (sample) loaded.push(sample);
    }
    return loaded;
  }

  subscribe(listener: (added: VttCue[]) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Load from `time` on; a seek or a fresh show, so failures start over. */
  focus(time: number): void {
    if (this.stopped) return;
    this.active = true;
    this.failures = 0;
    this.position = time;
    this.queueFromPosition();
    this.pump();
  }

  private beforeWindow(point: P): boolean {
    // A sign may have started well before the seek and still be on screen.
    return point.time < this.position - LOOK_BEHIND_S
      && (!(this.assHeader || this.track.mp4Codec) || point.time + point.duration <= this.position);
  }

  private queueFromPosition(): void {
    this.generation++;
    const order: number[] = [];
    for (let i = 0; i < this.points.length; i++) {
      if (this.pending(i) && !this.beforeWindow(this.points[i])) order.push(i);
    }
    this.queue = order;
  }

  /** Playback moved on; loads the window ahead of it. */
  advance(time: number): void {
    const backwards = time < this.position;
    this.position = time;
    if (backwards && this.active && (this.assHeader || this.track.mp4Codec)) this.queueFromPosition();
    this.pump();
  }

  pause(): void {
    this.active = false;
  }

  stop(): void {
    this.stopped = true;
    this.active = false;
    this.queue = [];
    this.listeners.clear();
    this.onSampleRead = undefined;
    this.abort.abort();
  }

  private pending(index: number): boolean {
    return this.cues[index] === undefined;
  }

  // The next block to read, or -1 when the window ahead is loaded. Blocks
  // before the window load only when playback reaches them.
  // A block playback passed before it was read is dropped; seeking back
  // queues it again.
  private next(): number {
    while (this.queue.length && (!this.pending(this.queue[0])
      || this.beforeWindow(this.points[this.queue[0]]))) this.queue.shift();
    if (!this.queue.length) return -1;
    const index = this.queue[0];
    // The window ends LOOKAHEAD_S after the position.
    return this.points[index].time > this.position + LOOKAHEAD_S ? -1 : index;
  }

  private pump(): void {
    if (this.running || this.stopped || !this.active) return;
    const index = this.next();
    if (index < 0) return;
    this.queue.shift();
    this.running = true;
    const generation = this.generation;
    void this.load(index).then(async (failed) => {
      if (failed && !this.stopped) {
        if (generation === this.generation) this.queue.unshift(index);
        if (this.failures >= MAX_FAILURES) {
          this.active = false;
          log.warn('Embedded subtitle load paused', 'event=vod.subtitle.embedded.failed', `reason=${failed}`,
            `loaded=${this.resolvedSamples}`, `total=${this.points.length}`,
            `container=${this.track.mp4Codec ? 'mp4' : 'mkv'}`, `track=${this.track.number}`);
          this.onPaused?.();
        } else {
          await wait(BACKOFF_MS * Math.pow(2, this.failures - 1), this.abort.signal);
        }
      }
      this.running = false;
      this.pump();
    });
  }

  // Resolves to the failure's reason, or '' when the block was read.
  private async load(index: number): Promise<string> {
    const point = this.points[index];
    try {
      const cue = await this.readCue(point, index);
      if (this.stopped) return '';
      this.failures = 0;
      this.finish(index, cue);
      return '';
    } catch (error) {
      if (this.stopped) return '';
      this.failures++;
      return failureReason(error);
    }
  }

  protected abstract readCue(point: P, index: number): Promise<VttCue | VttCue[] | null>;

  private finish(index: number, cue: VttCue | VttCue[] | null): void {
    if (this.cues[index] !== undefined) return;
    const added = Array.isArray(cue) ? cue : cue ? [cue] : [];
    this.cues[index] = added.length > 1 ? added : added[0] ?? null;
    this.remaining--;
    this.onSampleRead?.();
    if (added.length) this.listeners.forEach(listener => listener(added));
    if (!this.remaining) {
      this.active = false;
      this.resolveDone(this.loaded);
    }
  }
}
