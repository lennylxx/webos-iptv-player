import {
  MAX_INSPECTION_CUES, MAX_INSPECTION_TEXT, type InspectionCue, type InspectionTrack,
} from '../../shared/inspection';
import type { CueListener, ProgressiveCueSource } from './vod-subtitles';
import { mkvWebVttCue, parseCueSettings, type VttCue } from '../utils/webvtt';
import { escapeCueText, tx3gText } from './tx3g-styles';

export function embeddedCue(track: InspectionTrack, cue: InspectionCue): VttCue {
  const { start, end } = cue;
  const text = track.mp4Codec === 'tx3g'
    ? tx3gText(cue.text, track.tx3gStyle, cue.styles)
    : cue.text.replace(/\r\n?/g, '\n');
  if (track.mp4Codec === 'wvtt') {
    const settings = cue.sttg && parseCueSettings(cue.sttg.trim().split(/\s+/));
    return settings ? { start, end, text, settings } : { start, end, text };
  }
  return { start, end, text: track.assHeader || track.mp4Codec === 'tx3g' ? text : escapeCueText(text) };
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
      const parsed = source.track.webVtt
        ? mkvWebVttCue(source.track.webVtt, cue.start, cue.end, cue.text)
        : embeddedCue(source.track, cue);
      if (!parsed) continue;
      source.add({ track: cue.track, offset: cue.offset, fallback: cue.fallback, ...parsed });
      this.history.push(source);
      this.length += parsed.text.length;
      while (this.history.length > MAX_INSPECTION_CUES || this.length > MAX_INSPECTION_TEXT) {
        const oldest = this.history.shift()!;
        this.length -= oldest.loaded[0].text.length;
        oldest.evict();
      }
    }
  }
}
