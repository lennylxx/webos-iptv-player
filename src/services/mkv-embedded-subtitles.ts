import {
  CLUSTER_HEADER_MAX,
  CLUSTER_HEADER_MIN,
  mkvCuesLength,
  parseMkvSeekHeadCues,
  parseMkvSubtitleBlock,
  parseMkvSubtitleCues,
  parseMkvSubtitleHeader,
  type MkvSubtitleCuePoint,
  type MkvSubtitleHeader,
} from '../parsers/mkv-subtitles';
import type { MkvSubtitleTrack } from '../../shared/mkv-tracks';
import type { EmbeddedAudioTrack } from '../../shared/inspection';
import { IndexedTrackCues, RangeReader, MIN_REQUEST_GAP_MS, wait, failureReason } from './indexed-subtitles';
import { createLogger } from '../utils/logger';
import { srtTextCue } from '../utils/srt';
import { decodeSubtitleText } from '../utils/subtitle-decode';
import { contentHash } from './llm/hash';
import { mkvWebVttCue, type VttCue } from '../utils/webvtt';
import {
  idbCueStore,
  persistTracks,
  readSavedTracks,
  type CueStore,
  type SavedCue,
  type SavedTrack,
} from './indexed-cue-cache';

const log = createLogger('MkvSubs');

export const HEADER_BYTES = 256 * 1024;
const SEEK_HEAD_BYTES = 4096;
const CUES_MAX_BYTES = 8 * 1024 * 1024;
const BLOCK_BYTES = 1024;
const LONG_BLOCK_BYTES = 16 * 1024;
// The video and the app's own stream probe open the file first.
export const PROBE_DELAY_MS = 3000;
// A cue the file gives no end shows this long at most.
const FALLBACK_CUE_S = 5;
// The Cluster header length is learned once two blocks agree on it.
const HEADER_AGREEMENT = 2;

export type Inflate = (data: Uint8Array) => Uint8Array;

export class MkvTrackCues extends IndexedTrackCues<MkvSubtitleCuePoint, MkvSubtitleTrack> {
  private clusterHeader: number;
  private headerVotes = new Map<number, number>();

  constructor(
    reader: RangeReader,
    private readonly header: MkvSubtitleHeader,
    track: MkvSubtitleTrack,
    points: MkvSubtitleCuePoint[],
    private readonly inflate: Inflate | null = null,
    restored: SavedCue[] = [],
  ) {
    super(reader, track, points, restored);
    this.clusterHeader = header.clusterHeader;
  }

  protected async readCue(point: MkvSubtitleCuePoint, index: number): Promise<VttCue | null> {
    const block = await this.readBlock(point);
    const next = this.points[index + 1];
    const end = point.time + (block?.duration || point.duration
      || Math.min(FALLBACK_CUE_S, next ? Math.max(next.time - point.time, 0.5) : FALLBACK_CUE_S));
    if (!block || !block.text.trim()) return null;
    if (this.track.webVtt) return mkvWebVttCue(this.track.webVtt, point.time, end, block.text);
    return this.assHeader
      ? { start: point.time, end, text: block.text } : srtTextCue(point.time, end, block.text);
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
}

export type MkvSubtitleProbe =
  | { outcome: 'found'; tracks: MkvTrackCues[]; audioTracks: EmbeddedAudioTrack[]; saved?: boolean }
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
    outcome = await probe(reader, signal, options.cacheKey ? { key: `mkv:${options.cacheKey}`, store: options.store ?? idbCueStore } : null);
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
      `tracks=${outcome.tracks.length}`, `forced=${outcome.tracks.filter(cues => cues.track.isForced).length}`,
      `saved=${outcome.saved ? 'yes' : 'no'}`);
  } else if (outcome.outcome === 'no_index') {
    log.info('Embedded subtitles not indexed', 'event=vod.subtitle.embedded', 'outcome=no_index');
  } else if (outcome.outcome === 'none') {
    log.info('No readable MKV subtitle tracks', 'event=vod.subtitle.embedded', 'outcome=none');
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

function mkvFileId(header: MkvSubtitleHeader): string {
  const tracks = header.tracks.map(track => {
    const style = track.assHeader ? `/ass/${contentHash([track.assHeader])}`
      : track.webVtt ? `/webvtt/${track.webVtt}` : '';
    return `${track.number}/${track.language}/${track.encoding?.kind ?? ''}${style}`;
  });
  return [header.segmentStart, header.cuesPosition, header.nextSeekHead, header.timecodeScale, ...tracks].join(':');
}

async function probe(
  reader: RangeReader,
  signal: AbortSignal,
  cache: { key: string; store: CueStore } | null,
): Promise<MkvSubtitleProbe> {
  const header = parseMkvSubtitleHeader(await reader.read(0, HEADER_BYTES, signal));
  if (!header || !header.tracks.length) return { outcome: 'none' };
  const file = mkvFileId(header);
  const saved = cache ? await readSavedTracks<MkvSubtitleCuePoint>(cache.store, cache.key, file) : null;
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
  saved: (track: MkvSubtitleTrack) => SavedTrack<MkvSubtitleCuePoint> | null,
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
