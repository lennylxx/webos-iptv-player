import {
  MAX_INSPECTION_CUES, MAX_INSPECTION_TEXT, type InspectionCue, type InspectionTrack,
} from '../../shared/inspection';
import type { CueListener, ProgressiveCueSource } from './vod-subtitles';

export function embeddedCueText(track: InspectionTrack, text: string): string {
  return track.assHeader || track.mp4Codec === 'wvtt' ? text
    : text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export class ObservedTrack implements ProgressiveCueSource {
  readonly done = null;
  readonly loaded: InspectionCue[] = [];
  private listener?: CueListener;

  constructor(readonly track: InspectionTrack) {}

  get assHeader(): string | undefined { return this.track.assHeader; }

  subscribe(listener: CueListener): () => void {
    this.listener = listener;
    return () => { this.listener = undefined; };
  }

  // The native track follows the media clock, including seeks.
  focus(): void {}
  advance(): void {}
  pause(): void {}
  add(cue: InspectionCue): void {
    const changed = this.listener ? [cue] : null;
    for (const other of this.loaded) {
      if (other.start === cue.start) continue;
      const earlier = other.start < cue.start ? other : cue;
      const later = earlier === other ? cue : other;
      if (!earlier.fallback || earlier.end <= later.start) continue;
      const end = Math.max(earlier.start + 0.5, later.start);
      if (end < earlier.end) {
        earlier.end = end;
        if (earlier === other) changed?.push(other);
      }
    }
    this.loaded.push(cue);
    if (changed) this.listener?.(changed);
  }
  evict(): void {
    const removed = this.loaded.shift();
    this.listener?.([], removed);
  }
}

export class ObservedSubtitles {
  readonly tracks: ObservedTrack[];
  private history: ObservedTrack[] = [];
  private length = 0;

  constructor(tracks: InspectionTrack[]) {
    this.tracks = tracks.map(track => new ObservedTrack(track));
  }

  append(cues: InspectionCue[]): void {
    for (const cue of cues) {
      const source = this.tracks.find(item => item.track.number === cue.track);
      if (!source || source.loaded.some(item => item.offset === cue.offset)) continue;
      const text = embeddedCueText(source.track, cue.text);
      source.add({ ...cue, text });
      this.history.push(source);
      this.length += text.length;
      while (this.history.length > MAX_INSPECTION_CUES || this.length > MAX_INSPECTION_TEXT) {
        const oldest = this.history.shift()!;
        this.length -= oldest.loaded[0].text.length;
        oldest.evict();
      }
    }
  }
}
