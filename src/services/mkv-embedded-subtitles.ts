import {
  CLUSTER_HEADER_MAX,
  CLUSTER_HEADER_MIN,
  decodeSubtitleText,
  mkvCuesLength,
  parseMkvSeekHeadCues,
  parseMkvSubtitleBlock,
  parseMkvSubtitleCues,
  parseMkvSubtitleHeader,
  type MkvAudioTrack,
  type MkvSubtitleCuePoint,
  type MkvSubtitleHeader,
  type MkvSubtitleTrack,
} from '../parsers/mkv-subtitles';
import { FetchSession } from '../utils/fetch-session';
import { createLogger } from '../utils/logger';
import { srtTextCue } from '../utils/srt';
import type { VttCue } from '../utils/webvtt';
import type { ProgressiveCueSource } from './vod-subtitles';
import {
  idbCueStore,
  mkvFileId,
  persistTracks,
  readSavedTracks,
  type CueStore,
  type SavedCue,
  type SavedTrack,
} from './mkv-cue-cache';

const log = createLogger('MkvSubs');

export const HEADER_BYTES = 256 * 1024;
const SEEK_HEAD_BYTES = 4096;
const CUES_MAX_BYTES = 8 * 1024 * 1024;
const BLOCK_BYTES = 1024;
const LONG_BLOCK_BYTES = 16 * 1024;
export const REQUEST_TIMEOUT = 15000;
// Panels can block a client that sends requests in quick succession, so reads
// of one file go one at a time, at most one a second: a native player reading
// the subtitles along with the video asks about as often.
export const MIN_REQUEST_GAP_MS = 1000;
// The video and the app's own stream probe open the file first.
export const PROBE_DELAY_MS = 3000;
// Cues load this far ahead of the playback position, and from this far before it.
export const LOOKAHEAD_S = 180;
const LOOK_BEHIND_S = 10;
// Failed reads wait 1, 2, 4, 8 and 16 s before the next; then loading pauses
// until the viewer seeks or shows the track again.
export const MAX_FAILURES = 5;
const BACKOFF_MS = 1000;
// A track with at most this share of the longest track's lines holds only the
// parts a viewer can't follow in the audio (signs, foreign dialogue): forced
// subtitles, which many files don't flag.
export const FORCED_SHARE = 0.25;
// A flagged track only needs to be clearly shorter.
export const FLAGGED_FORCED_SHARE = 0.6;
// A cue the file gives no end shows this long at most.
const FALLBACK_CUE_S = 5;
// The Cluster header length is learned once two blocks agree on it.
const HEADER_AGREEMENT = 2;

class RangeReadError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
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
      if (res.url) this.current = res.url;
      return await session.readPrefix(length);
    } finally {
      session.close();
    }
  }
}

function failureReason(error: unknown): string {
  if (error instanceof RangeReadError) return error.reason;
  if (error instanceof Error && error.name === 'FetchStopError') return 'timeout';
  return 'network';
}

export type Inflate = (data: Uint8Array) => Uint8Array;

/** One subtitle track's cues, read block by block around the playback position. */
export class MkvTrackCues implements ProgressiveCueSource {
  private readonly cues: Array<VttCue | null | undefined>;
  private queue: number[] = [];
  private position = 0;
  private running = false;
  private active = false;
  private stopped = false;
  private failures = 0;
  // Bumped by each focus, whose queue already holds a block read meanwhile.
  private generation = 0;
  private remaining: number;
  private clusterHeader: number;
  private headerVotes = new Map<number, number>();
  private abort = new AbortController();
  /** Forced subtitles, flagged by the file or found by their length; set by the probe. */
  forced = false;
  private readonly listeners = new Set<(added: VttCue[]) => void>();
  /** Called when repeated failures pause the load. */
  onPaused: (() => void) | null = null;
  private resolveDone!: (cues: VttCue[]) => void;
  readonly done: Promise<VttCue[]>;

  constructor(
    private readonly reader: RangeReader,
    private readonly header: MkvSubtitleHeader,
    readonly track: MkvSubtitleTrack,
    private readonly points: MkvSubtitleCuePoint[],
    private readonly inflate: Inflate | null = null,
    restored: SavedCue[] = [],
  ) {
    this.cues = new Array<VttCue | null | undefined>(points.length);
    this.remaining = points.length;
    for (const saved of restored) {
      const [index, start, end, text, settings] = saved as [number, number?, number?, string?, VttCue['settings']?];
      if (!(index >= 0 && index < points.length) || this.cues[index] !== undefined) continue;
      if (saved.length === 1) this.cues[index] = null;
      else if (typeof start === 'number' && typeof end === 'number' && typeof text === 'string') {
        this.cues[index] = { start, end, text, ...(settings ? { settings } : {}) };
      } else continue;
      this.remaining--;
    }
    this.clusterHeader = header.clusterHeader;
    this.done = new Promise<VttCue[]>((resolve) => { this.resolveDone = resolve; });
    if (!this.remaining) this.resolveDone(this.loaded);
  }

  /** The index and the blocks read so far, to save. */
  snapshot(): SavedTrack {
    const cues: SavedCue[] = [];
    this.cues.forEach((cue, index) => {
      if (cue === null) cues.push([index]);
      else if (cue) cues.push(cue.settings ? [index, cue.start, cue.end, cue.text, cue.settings] : [index, cue.start, cue.end, cue.text]);
    });
    return { points: this.points, cues };
  }

  /** Indexed blocks, including any that turn out empty. */
  get size(): number {
    return this.points.length;
  }

  get loaded(): VttCue[] {
    return this.cues.filter((cue): cue is VttCue => !!cue);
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
    this.generation++;
    let first = this.points.findIndex(point => point.time >= time - LOOK_BEHIND_S);
    if (first < 0) first = this.points.length;
    const order: number[] = [];
    for (let i = first; i < this.points.length; i++) if (this.pending(i)) order.push(i);
    for (let i = 0; i < first; i++) if (this.pending(i)) order.push(i);
    this.queue = order;
    this.pump();
  }

  /** Playback moved on; loads the window ahead of it. */
  advance(time: number): void {
    this.position = time;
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
      || this.points[this.queue[0]].time < this.position - LOOK_BEHIND_S)) this.queue.shift();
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
            `loaded=${this.points.length - this.remaining}`, `total=${this.points.length}`);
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
      const block = await this.readBlock(point);
      if (this.stopped) return '';
      this.failures = 0;
      const next = this.points[index + 1];
      const end = point.time + (block?.duration || point.duration
        || Math.min(FALLBACK_CUE_S, next ? Math.max(next.time - point.time, 0.5) : FALLBACK_CUE_S));
      const cue = block && block.text.trim() ? srtTextCue(point.time, end, block.text) : null;
      this.finish(index, cue);
      return '';
    } catch (error) {
      if (this.stopped) return '';
      this.failures++;
      return failureReason(error);
    }
  }

  private decode = (payload: Uint8Array): string | null => {
    const encoding = this.track.encoding;
    let data = payload;
    if (encoding?.kind === 'strip') {
      data = new Uint8Array(encoding.prefix.length + payload.length);
      data.set(encoding.prefix);
      data.set(payload, encoding.prefix.length);
    } else if (encoding?.kind === 'zlib') {
      if (!this.inflate) return null;
      try {
        data = this.inflate(payload);
      } catch {
        return null;
      }
    }
    return decodeSubtitleText(data);
  };

  private async readBlock(point: MkvSubtitleCuePoint): Promise<{ text: string; duration: number } | null> {
    const signal = this.abort.signal;
    const start = point.cluster + CLUSTER_HEADER_MIN + point.relative;
    const slack = CLUSTER_HEADER_MAX - CLUSTER_HEADER_MIN;
    const { number } = this.track;
    const scale = this.header.timecodeScale;
    let bytes = await this.reader.read(start, slack + BLOCK_BYTES, signal);
    let block = parseMkvSubtitleBlock(bytes, number, scale, this.clusterHeader, this.decode);
    if (block === 'short' && !this.stopped) {
      bytes = await this.reader.read(start, slack + LONG_BLOCK_BYTES, signal);
      block = parseMkvSubtitleBlock(bytes, number, scale, this.clusterHeader, this.decode);
    }
    if (!block || block === 'short') return null;
    this.learnHeader(block.clusterHeader);
    return block;
  }

  private learnHeader(length: number): void {
    if (length === this.clusterHeader) return;
    const votes = (this.headerVotes.get(length) ?? 0) + 1;
    this.headerVotes.set(length, votes);
    if (votes < HEADER_AGREEMENT) return;
    this.clusterHeader = length;
    this.headerVotes.clear();
  }

  private finish(index: number, cue: VttCue | null): void {
    if (this.cues[index] !== undefined) return;
    this.cues[index] = cue;
    this.remaining--;
    if (cue) this.listeners.forEach(listener => listener([cue]));
    if (!this.remaining) {
      this.active = false;
      this.resolveDone(this.loaded);
    }
  }
}

export type MkvSubtitleProbe =
  | { outcome: 'found'; tracks: MkvTrackCues[]; audioTracks: MkvAudioTrack[]; saved?: boolean }
  | { outcome: 'none' | 'no_index' | 'failed' };

export interface ProbeOptions {
  delayMs?: number;
  gapMs?: number;
  /** Saves the file's index and cues under this key, and reads them back next time. */
  cacheKey?: string;
  store?: CueStore;
}

/**
 * Finds the text subtitles muxed into an MKV. Reads the front of the file and
 * its Cues index; the cues themselves load once a track is shown.
 */
export async function probeMkvSubtitles(
  url: string,
  signal: AbortSignal,
  options: ProbeOptions = {},
): Promise<MkvSubtitleProbe> {
  const reader = new RangeReader(url, options.gapMs ?? MIN_REQUEST_GAP_MS);
  let outcome: MkvSubtitleProbe;
  try {
    await wait(options.delayMs ?? PROBE_DELAY_MS, signal);
    if (signal.aborted) return { outcome: 'failed' };
    outcome = await probe(reader, signal, options.cacheKey ? { key: options.cacheKey, store: options.store ?? idbCueStore } : null);
  } catch (error) {
    if (signal.aborted) return { outcome: 'failed' };
    log.warn('Embedded subtitle probe failed', 'event=vod.subtitle.embedded', 'outcome=failed',
      `reason=${failureReason(error)}`);
    return { outcome: 'failed' };
  }
  if (signal.aborted) {
    if (outcome.outcome === 'found') outcome.tracks.forEach(track => track.stop());
    return { outcome: 'failed' };
  }
  if (outcome.outcome === 'found') {
    log.info('Embedded subtitles found', 'event=vod.subtitle.embedded', 'outcome=found',
      `tracks=${outcome.tracks.length}`, `forced=${outcome.tracks.filter(track => track.forced).length}`,
      `saved=${outcome.saved ? 'yes' : 'no'}`);
  } else if (outcome.outcome === 'no_index') {
    log.info('Embedded subtitles not indexed', 'event=vod.subtitle.embedded', 'outcome=no_index');
  }
  return outcome;
}

let inflateLoader: Promise<Inflate> | null = null;

function loadInflate(): Promise<Inflate> {
  if (!inflateLoader) {
    inflateLoader = import('fflate').then(({ unzlibSync }) => unzlibSync);
    inflateLoader.catch(() => { inflateLoader = null; });
  }
  return inflateLoader;
}

async function probe(
  reader: RangeReader,
  signal: AbortSignal,
  cache: { key: string; store: CueStore } | null,
): Promise<MkvSubtitleProbe> {
  const header = parseMkvSubtitleHeader(await reader.read(0, HEADER_BYTES, signal));
  if (!header || !header.tracks.length) return { outcome: 'none' };
  const file = mkvFileId(header);
  const saved = cache ? await readSavedTracks(cache.store, cache.key, file) : null;
  const result = saved
    ? await tracksFrom(reader, header, track => saved[track.number] ?? null)
    : await probeIndex(reader, header, signal);
  if (result.outcome === 'found') {
    if (cache) persistTracks(cache.store, cache.key, file, result.tracks);
    if (saved) result.saved = true;
  }
  return result;
}

// The tracks with their cue points, and any cues read before.
async function tracksFrom(
  reader: RangeReader,
  header: MkvSubtitleHeader,
  saved: (track: MkvSubtitleTrack) => SavedTrack | null,
): Promise<MkvSubtitleProbe> {
  let inflate: Inflate | null = null;
  if (header.tracks.some(track => track.encoding?.kind === 'zlib')) {
    try {
      inflate = await loadInflate();
    } catch (error) {
      log.warn('Inflate load failed:', error);
    }
  }
  const tracks = header.tracks
    .filter(track => track.encoding?.kind !== 'zlib' || inflate)
    .map((track) => {
      const known = saved(track);
      return known ? new MkvTrackCues(reader, header, track, known.points, inflate, known.cues) : null;
    })
    .filter((cues): cues is MkvTrackCues => !!cues && cues.size > 0);
  // A file's only track is never forced, and a flagged one counts only if it
  // is short too: some files flag a full subtitle.
  const longest = Math.max(0, ...tracks.map(cues => cues.size));
  for (const cues of tracks) {
    const share = cues.track.isForced ? FLAGGED_FORCED_SHARE : FORCED_SHARE;
    cues.forced = tracks.length > 1 && cues.size <= longest * share;
  }
  return tracks.length ? { outcome: 'found', tracks, audioTracks: header.audioTracks } : { outcome: 'no_index' };
}

async function probeIndex(reader: RangeReader, header: MkvSubtitleHeader, signal: AbortSignal): Promise<MkvSubtitleProbe> {
  let cuesPosition = header.cuesPosition;
  if (cuesPosition < 0 && header.nextSeekHead >= 0) {
    cuesPosition = parseMkvSeekHeadCues(await reader.read(header.nextSeekHead, SEEK_HEAD_BYTES, signal),
      header.segmentStart);
  }
  if (cuesPosition < 0) return { outcome: 'no_index' };
  const length = mkvCuesLength(await reader.read(cuesPosition, CLUSTER_HEADER_MAX, signal));
  if (!length || length > CUES_MAX_BYTES) return { outcome: 'no_index' };
  const index = await reader.read(cuesPosition, length, signal);
  return tracksFrom(reader, header, track => ({ points: parseMkvSubtitleCues(index, header, track.number), cues: [] }));
}
