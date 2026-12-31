import { MAX_MP4_SAMPLE_BYTES, sampleText, type Mp4SubtitleIndex } from '../../shared/mp4-subtitles';
import type { InspectionTrack } from '../../shared/inspection';
import { decodeSubtitleText } from '../utils/subtitle-decode';
import { stableStreamUrl } from '../utils/channel-identity';
import type { VttCue } from '../utils/webvtt';
import { IndexedTrackCues, RangeReader, type CuePoint } from './indexed-subtitles';
import { idbCueStore, persistTracks, readSavedTracks, type CueStore } from './indexed-cue-cache';
import { contentHash } from './llm/hash';
import { embeddedCueText } from './observed-subtitles';

interface Mp4Point extends CuePoint { offset: number; size: number }

function decode(bytes: Uint8Array): string {
  const bom = (bytes[0] << 8) | bytes[1];
  return decodeSubtitleText(bytes, bom === 0xfeff ? 'utf-16be' : bom === 0xfffe ? 'utf-16le' : 'utf-8') ?? '';
}

export class Mp4TrackCues extends IndexedTrackCues<Mp4Point, InspectionTrack> {
  protected async readCue(point: Mp4Point): Promise<VttCue | null> {
    const bytes = await this.reader.read(point.offset, point.size, this.abort.signal);
    if (bytes.length !== point.size) throw new Error('Incomplete MP4 subtitle sample');
    const text = sampleText(this.track.mp4Codec!, bytes, decode).replace(/\r\n?/g, '\n');
    return text.trim() ? { start: point.time, end: point.time + point.duration, text: embeddedCueText(this.track, text) } : null;
  }
}

export async function mp4SubtitleTracks(
  url: string, index: Mp4SubtitleIndex[], key: string, signal: AbortSignal, store: CueStore = idbCueStore,
): Promise<Mp4TrackCues[]> {
  if (!index.length || signal.aborted) return [];
  const reader = new RangeReader(url);
  const file = contentHash([stableStreamUrl(url), JSON.stringify(index)]);
  const cacheKey = `mp4:${key}`;
  const saved = await readSavedTracks<Mp4Point>(store, cacheKey, file);
  if (signal.aborted) return [];
  const tracks: Mp4TrackCues[] = [];
  for (const { description, samples } of index) {
    const points = samples.filter(s => s.end > s.start && s.size > 0 && s.size <= MAX_MP4_SAMPLE_BYTES
      && !(description.mp4Codec === 'tx3g' && s.size === 2))
      .map(s => ({ time: s.start, duration: s.end - s.start, size: s.size, offset: s.offset }))
      .sort((a, b) => a.time - b.time);
    if (points.length) tracks.push(new Mp4TrackCues(reader, description, points, saved?.[description.number]?.cues));
  }
  // The index already lives with the media probe. Persist just the decoded cues.
  persistTracks(store, cacheKey, file, tracks, false);
  return tracks;
}
