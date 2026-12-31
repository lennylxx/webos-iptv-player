import type { MkvSubtitleCuePoint, MkvSubtitleHeader } from '../parsers/mkv-subtitles';
import type { VttCue } from '../utils/webvtt';
import { getCachedSubtitle, setCachedSubtitle } from './idb-cache';
import { createLogger } from '../utils/logger';
import { contentHash } from './llm/hash';

const log = createLogger('MkvSubs');

const VERSION = 1;
// New cues are saved this long after the first of them, so a film's worth of
// reads costs a write every so often, not one per cue.
export const SAVE_DELAY_MS = 10000;

/** A loaded block: its cue, or the block's index alone when it held no text. */
export type SavedCue = [number, number, number, string, VttCue['settings']?] | [number];

export interface SavedTrack {
  points: MkvSubtitleCuePoint[];
  cues: SavedCue[];
}

interface Saved {
  v: number;
  file: string;
  tracks: Record<string, SavedTrack>;
}

export interface CueStore {
  get(key: string): Promise<string | null>;
  set(key: string, text: string): Promise<void>;
}

export const idbCueStore: CueStore = { get: getCachedSubtitle, set: setCachedSubtitle };

/** What the file's front says about the rest: a replaced file reads differently. */
export function mkvFileId(header: MkvSubtitleHeader): string {
  const tracks = header.tracks.map(track => {
    const style = track.assHeader ? `/ass/${contentHash([track.assHeader])}` : '';
    return `${track.number}/${track.language}/${track.encoding?.kind ?? ''}${style}`;
  });
  return [header.segmentStart, header.cuesPosition, header.nextSeekHead, header.timecodeScale, ...tracks].join(':');
}

const storeKey = (key: string): string => `mkv:${key}`;

/** The tracks saved for `key`, if they were read from the same file. */
export async function readSavedTracks(store: CueStore, key: string, file: string): Promise<Record<string, SavedTrack> | null> {
  try {
    const text = await store.get(storeKey(key));
    if (!text) return null;
    const saved = JSON.parse(text) as Saved;
    return saved && saved.v === VERSION && saved.file === file && saved.tracks ? saved.tracks : null;
  } catch (error) {
    log.warn('Saved embedded subtitles unreadable:', error);
    return null;
  }
}

export interface CueSnapshot {
  readonly track: { number: number };
  snapshot(): SavedTrack;
  subscribe(listener: (added: VttCue[]) => void): () => void;
}

/** Saves the tracks now, then again a while after new cues load. */
export function persistTracks(store: CueStore, key: string, file: string, tracks: CueSnapshot[]): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const save = (): void => {
    timer = null;
    const saved: Saved = { v: VERSION, file, tracks: {} };
    for (const cues of tracks) saved.tracks[cues.track.number] = cues.snapshot();
    store.set(storeKey(key), JSON.stringify(saved)).catch((error: unknown) => {
      log.warn('Embedded subtitles not saved:', error);
    });
  };
  save();
  // The timer outlives a stopped track, so the last cues it read are kept.
  for (const cues of tracks) {
    cues.subscribe(() => {
      if (!timer) timer = setTimeout(save, SAVE_DELAY_MS);
    });
  }
}
