import type { VttCue } from '../utils/webvtt';
import { getCachedSubtitle, setCachedSubtitle } from './idb-cache';
import { createLogger } from '../utils/logger';

const log = createLogger('EmbeddedSubs');

const VERSION = 1;
// New cues are saved this long after the first of them, so a film's worth of
// reads costs a write every so often, not one per cue.
export const SAVE_DELAY_MS = 10000;

/** A loaded block: its cue, or the block's index alone when it held no text. */
export type SavedCue = [number, number, number, string, VttCue['settings']?] | [number];

export interface SavedTrack<P> {
  points: P[];
  cues: SavedCue[];
}

interface Saved<P> {
  v: number;
  file: string;
  tracks: Record<string, SavedTrack<P>>;
}

export interface CueStore {
  get(key: string): Promise<string | null>;
  set(key: string, text: string): Promise<void>;
}

export const idbCueStore: CueStore = { get: getCachedSubtitle, set: setCachedSubtitle };

/** The tracks saved for `key`, if they were read from the same file. */
export async function readSavedTracks<P>(store: CueStore, key: string, file: string): Promise<Record<string, SavedTrack<P>> | null> {
  try {
    const text = await store.get(key);
    if (!text) return null;
    const saved = JSON.parse(text) as Saved<P>;
    return saved && saved.v === VERSION && saved.file === file && saved.tracks ? saved.tracks : null;
  } catch (error) {
    log.warn('Saved embedded subtitles unreadable:', error);
    return null;
  }
}

export interface CueSnapshot<P> {
  readonly track: { number: number };
  snapshot(): SavedTrack<P>;
  onSampleRead?: () => void;
}

/** Saves the tracks now, then again a while after new cues load. */
export function persistTracks<P>(store: CueStore, key: string, file: string, tracks: CueSnapshot<P>[], saveIndex = true): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const save = (): void => {
    timer = null;
    const saved: Saved<P> = { v: VERSION, file, tracks: {} };
    for (const cues of tracks) {
      const track = cues.snapshot();
      if (!saveIndex) track.points = [];
      saved.tracks[cues.track.number] = track;
    }
    store.set(key, JSON.stringify(saved)).catch((error: unknown) => {
      log.warn('Embedded subtitles not saved:', error);
    });
  };
  if (saveIndex) save();
  // The timer outlives a stopped track, so the last cues it read are kept.
  const schedule = () => {
    if (!timer) timer = setTimeout(save, SAVE_DELAY_MS);
  };
  for (const track of tracks) track.onSampleRead = schedule;
}
