import type { SidecarSubtitle } from '../types';
import { parseSubtitleFile } from '../utils/srt';
import { fetchText } from '../utils/fetch-helper';
import { createLogger } from '../utils/logger';
import { t } from '../i18n';
import { WebVttCueTrack } from './webvtt-cue-track';
import type { VttCue } from '../utils/webvtt';

const log = createLogger('VodSubs');

/** Cues that arrive over time, such as a subtitle track read out of the video file. */
/** Cues to read as they load. */
export interface CuePeer {
  readonly loaded: readonly VttCue[];
  subscribe(listener: (added: VttCue[]) => void): () => void;
}

export interface ProgressiveCueSource {
  /** Cues loaded so far, in no particular order. */
  readonly loaded: VttCue[];
  /** Every cue in time order, once all have loaded. */
  readonly done: Promise<VttCue[]>;
  subscribe(listener: (added: VttCue[]) => void): () => void;
  /** Load from this cue time on first (a show or a seek). */
  focus(time: number): void;
  /** Playback reached this cue time. */
  advance(time: number): void;
  pause(): void;
}

/**
 * Loads Xtream sidecar subtitle files (SRT / WebVTT) into one reusable
 * application-created TextTrack. Empty `<track>` elements accept cues but do not
 * paint them on some older webOS releases, while `addTextTrack()` does.
 */
export class VodSubtitles {
  private entries: Array<{
    name: string;
    lang: string;
    url: string;
    text?: string;
    cues?: VttCue[];
    peer?: CuePeer;
    loading?: Promise<VttCue[]>;
    progressive?: ProgressiveCueSource;
    // A translation of this entry index; its cues start as copies of the source's.
    source?: number;
  }> = [];
  // Cues added for the shown entry, by its cue index, so a translation can update them.
  private shownCues: Array<VTTCue | null> = [];
  private video: HTMLVideoElement | null = null;
  private cueTrack = new WebVttCueTrack();
  private gen = 0;
  private _activeIndex = -1;
  // The progressive source being shown, and how its live cues stop.
  private streaming: { source: ProgressiveCueSource; unsubscribe: () => void } | null = null;
  private offset = 0;
  private readonly onSeeking = (): void => {
    if (this.streaming && this.video) this.streaming.source.focus(this.cueTime(this.video));
  };
  private readonly onTimeUpdate = (): void => {
    if (this.streaming && this.video) this.streaming.source.advance(this.cueTime(this.video));
  };

  get activeIndex(): number {
    return this._activeIndex;
  }

  attach(video: HTMLVideoElement, sidecars: SidecarSubtitle[]): void {
    this.clear();
    this.video = video;
    this.entries = sidecars.map(sidecar => ({
      name: sidecar.name || sidecar.lang || t('player.subtitles'),
      lang: sidecar.lang,
      url: sidecar.url,
      text: sidecar.text,
    }));
    if (sidecars.length) log.info('attached', this.entries.length, 'sidecar track(s)');
  }

  async show(index: number): Promise<void> {
    const entry = this.entries[index];
    const video = this.video;
    if (!entry || !video) {
      this.hide();
      return;
    }
    if (this._activeIndex === index) return;
    const gen = ++this.gen;
    this._activeIndex = index;
    this.shownCues = [];
    this.stopStreaming();
    this.cueTrack.disable();
    if (entry.progressive && !entry.cues) {
      this.stream(entry, entry.progressive, video, gen);
      return;
    }
    try {
      const cues = await this.load(entry);
      if (gen !== this.gen) return;
      this.cueTrack.attach(video, entry.name, entry.lang);
      this.shownCues = cues.map(cue => this.cueTrack.addCue(cue.start, cue.end, cue.text, cue.settings));
      this.cueTrack.redraw();
      log.info('loaded', cues.length, 'cues', entry.source === undefined ? 'from sidecar' : 'for translation');
    } catch (e) {
      if (gen === this.gen) {
        this._activeIndex = -1;
        this.cueTrack.disable();
      }
      log.warn(
        'VOD sidecar subtitle load failed',
        'event=xtream.subtitle.load.failed',
        e,
      );
    }
  }

  // Show a progressive source's cues as they arrive, then all of them in order
  // once complete, so a translation's cue indices match the shown cues.
  private stream(
    entry: typeof this.entries[number],
    source: ProgressiveCueSource,
    video: HTMLVideoElement,
    gen: number,
  ): void {
    this.cueTrack.attach(video, entry.name, entry.lang);
    const add = (cues: VttCue[]): void => {
      for (const cue of cues) this.cueTrack.addCue(cue.start, cue.end, cue.text, cue.settings);
    };
    add(source.loaded);
    this.streaming = { source, unsubscribe: source.subscribe(add) };
    video.addEventListener('seeking', this.onSeeking);
    video.addEventListener('timeupdate', this.onTimeUpdate);
    source.focus(this.cueTime(video));
    this.load(entry).then((cues) => {
      if (gen !== this.gen) return;
      this.stopStreaming();
      this.cueTrack.clear();
      this.shownCues = cues.map(cue => this.cueTrack.addCue(cue.start, cue.end, cue.text, cue.settings));
      this.cueTrack.redraw();
      log.info('loaded', cues.length, 'embedded cues');
    }, () => {
      // The source logged why; the cues loaded so far stay on screen.
      if (gen === this.gen) this.stopStreaming();
    });
  }

  private stopStreaming(): void {
    if (!this.streaming) return;
    this.streaming.unsubscribe();
    this.streaming.source.pause();
    this.streaming = null;
    this.video?.removeEventListener('seeking', this.onSeeking);
    this.video?.removeEventListener('timeupdate', this.onTimeUpdate);
  }

  // Cues are timed on media time less the sync offset.
  private cueTime(video: HTMLVideoElement): number {
    return video.currentTime - this.offset;
  }

  /** The cues of entry `index`, loading them on first use. */
  cuesOf(index: number): Promise<VttCue[]> {
    const entry = this.entries[index];
    return entry ? this.load(entry) : Promise.reject(new Error('No such subtitle'));
  }

  private load(entry: typeof this.entries[number]): Promise<VttCue[]> {
    if (entry.cues) return Promise.resolve(entry.cues);
    if (entry.progressive && !entry.loading) {
      entry.loading = entry.progressive.done.then((cues) => {
        entry.cues = cues;
        entry.loading = undefined;
        return cues;
      }, (error: unknown) => {
        entry.loading = undefined;
        throw error;
      });
    }
    if (entry.source !== undefined && !entry.loading) {
      entry.loading = this.cuesOf(entry.source).then((cues) => {
        entry.cues = cues.map(cue => ({ ...cue }));
        entry.loading = undefined;
        return entry.cues;
      }, (error: unknown) => {
        entry.loading = undefined;
        throw error;
      });
    }
    if (!entry.loading) {
      entry.loading = (entry.text != null
        ? Promise.resolve(entry.text)
        : fetchText(entry.url))
        .then(parseSubtitleFile)
        .then((cues) => {
          entry.cues = cues;
          entry.loading = undefined;
          return cues;
        }, (error: unknown) => {
          entry.loading = undefined;
          throw error;
        });
    }
    return entry.loading;
  }

  /** Append a sidecar downloaded during playback and return its picker index. */
  addOnline(video: HTMLVideoElement, sub: SidecarSubtitle): number {
    if (this.video !== video) {
      this.clear();
      this.video = video;
    }
    this.entries.push({
      name: sub.name || sub.lang || t('player.subtitles'),
      lang: sub.lang,
      url: sub.url,
      text: sub.text,
    });
    return this.entries.length - 1;
  }

  /** Append a subtitle whose cues load over time and return its picker index. */
  addProgressive(video: HTMLVideoElement, sub: SidecarSubtitle, source: ProgressiveCueSource): number {
    if (this.video !== video) {
      this.clear();
      this.video = video;
    }
    this.entries.push({
      name: sub.name || sub.lang || t('player.subtitles'),
      lang: sub.lang,
      url: '',
      progressive: source,
    });
    return this.entries.length - 1;
  }

  /** Entry `index`'s source when its cues load along with playback. */
  progressiveOf(index: number): ProgressiveCueSource | null {
    return this.entries[index]?.progressive ?? null;
  }

  /** Entry `index`'s cues as they load, one object per entry. */
  cuePeer(index: number): CuePeer | null {
    const entry = this.entries[index];
    if (!entry) return null;
    if (entry.progressive) return entry.progressive;
    if (!entry.peer) {
      entry.peer = {
        get loaded() { return entry.cues ?? []; },
        subscribe: (listener) => {
          let live = true;
          if (!entry.cues) {
            this.load(entry).then((cues) => { if (live) listener(cues); }, () => {});
          }
          return () => { live = false; };
        },
      };
    }
    return entry.peer;
  }

  /** Whether entry `index` loads its cues along with playback, so it never has them all up front. */
  isProgressive(index: number): boolean {
    return !!this.entries[index]?.progressive;
  }

  /** Add a translation of entry `source` and return its picker index. */
  addTranslation(source: number, name: string, lang: string): number {
    this.entries.push({ name, lang, url: '', source });
    return this.entries.length - 1;
  }

  /** Index of the translation of `source` into `lang`, or -1. */
  translationOf(source: number, lang: string): number {
    return this.entries.findIndex(entry => entry.source === source && entry.lang === lang);
  }

  sourceOf(index: number): number {
    return this.entries[index]?.source ?? -1;
  }

  /** Replace the text of translated cues, live if the entry is shown. */
  setCueTexts(index: number, cueIndices: readonly number[], texts: readonly string[]): void {
    const cues = this.entries[index]?.cues;
    if (!cues) return;
    const shown = this._activeIndex === index && this.shownCues.length === cues.length;
    const now = this.video?.currentTime ?? NaN;
    let onScreen = false;
    cueIndices.forEach((cueIndex, k) => {
      const cue = cues[cueIndex];
      if (!cue) return;
      cue.text = texts[k];
      const live = shown ? this.shownCues[cueIndex] : null;
      if (!live) return;
      live.text = texts[k];
      if (live.startTime <= now && now < live.endTime) onScreen = true;
    });
    if (onScreen) this.cueTrack.redraw();
  }

  hide(): void {
    this.gen++;
    this.stopStreaming();
    this.shownCues = [];
    this._activeIndex = -1;
    this.cueTrack.disable();
  }

  setOffset(seconds: number): void {
    this.offset = seconds;
    this.cueTrack.setOffset(seconds);
  }

  owns(track: TextTrack): boolean {
    return this.cueTrack.owns(track);
  }

  clear(): void {
    this.hide();
    // The sources belong to the caller, which may hand them back after a reload.
    this.entries.forEach(entry => entry.progressive?.pause());
    this.entries = [];
    this.video = null;
  }
}
