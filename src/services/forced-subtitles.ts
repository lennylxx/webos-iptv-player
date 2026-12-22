import type { VttCue } from '../utils/webvtt';
import { WebVttCueTrack } from './webvtt-cue-track';
import type { CuePeer, ProgressiveCueSource } from './vod-subtitles';

// Markup and spacing aside, the same words.
function sameText(a: string, b: string): boolean {
  const plain = (text: string) => text.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  return plain(a) === plain(b);
}

function duplicates(a: VttCue, b: VttCue): boolean {
  return a.start < b.end && b.start < a.end && sameText(a.text, b.text);
}

/**
 * Forced subtitles (signs, foreign dialogue) drawn on a track of their own,
 * beside or without the chosen subtitle. A line the chosen track also has
 * shows once, from that track.
 */
export class ForcedSubtitles {
  private readonly cueTrack = new WebVttCueTrack();
  private video: HTMLVideoElement | null = null;
  private source: ProgressiveCueSource | null = null;
  private peer: CuePeer | null = null;
  private readonly live = new Map<VttCue, VTTCue>();
  private stops: Array<() => void> = [];
  private offset = 0;
  private readonly onSeeking = (): void => {
    if (this.source && this.video) this.source.focus(this.video.currentTime - this.offset);
  };
  private readonly onTimeUpdate = (): void => {
    if (this.source && this.video) this.source.advance(this.video.currentTime - this.offset);
  };

  get shown(): ProgressiveCueSource | null {
    return this.source;
  }

  /** Show `source`, leaving out the lines `peer` (the chosen track, if any) also has. */
  show(video: HTMLVideoElement, source: ProgressiveCueSource, peer: CuePeer | null, lang: string): void {
    if (this.source === source && this.peer === peer && this.video === video) {
      // Something else may have switched every subtitle track off.
      const track = this.cueTrack.current;
      if (track && track.mode !== 'showing') track.mode = 'showing';
      return;
    }
    this.hide();
    this.video = video;
    this.source = source;
    this.peer = peer;
    this.cueTrack.attach(video, '', lang);
    this.add(source.loaded);
    this.stops.push(source.subscribe(cues => this.add(cues)));
    if (peer) this.stops.push(peer.subscribe(cues => this.dropShared(cues)));
    video.addEventListener('seeking', this.onSeeking);
    video.addEventListener('timeupdate', this.onTimeUpdate);
    this.stops.push(() => {
      video.removeEventListener('seeking', this.onSeeking);
      video.removeEventListener('timeupdate', this.onTimeUpdate);
    });
    source.focus(video.currentTime - this.offset);
  }

  hide(): void {
    this.stops.forEach(stop => stop());
    this.stops = [];
    this.source?.pause();
    this.source = null;
    this.peer = null;
    this.live.clear();
    this.cueTrack.disable();
  }

  setOffset(seconds: number): void {
    this.offset = seconds;
    this.cueTrack.setOffset(seconds);
  }

  owns(track: TextTrack): boolean {
    return this.cueTrack.owns(track);
  }

  private add(cues: readonly VttCue[]): void {
    const peerCues = this.peer?.loaded ?? [];
    for (const cue of cues) {
      if (this.live.has(cue) || peerCues.some(other => duplicates(cue, other))) continue;
      const added = this.cueTrack.addCue(cue.start, cue.end, cue.text, cue.settings);
      if (added) this.live.set(cue, added);
    }
  }

  private dropShared(cues: readonly VttCue[]): void {
    for (const [cue, added] of this.live) {
      if (!cues.some(other => duplicates(cue, other))) continue;
      this.cueTrack.removeCue(added);
      this.live.delete(cue);
    }
  }
}
