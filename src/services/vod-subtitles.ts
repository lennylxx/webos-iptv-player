import type { SidecarSubtitle } from '../types';
import { parseSubtitleFile } from '../utils/srt';
import { fetchText } from '../utils/fetch-helper';
import { createLogger } from '../utils/logger';
import { t } from '../i18n';
import { WebVttCueTrack } from './webvtt-cue-track';
import type { VttCue } from '../utils/webvtt';
import { MkvAssWindow, type EmbeddedAssRenderer } from './mkv-ass';
import { Tx3gStyles } from './tx3g-styles';
import type { InspectionTrack } from '../../shared/inspection';

const log = createLogger('VodSubs');

export type CueListener = (added: VttCue[], removed?: VttCue) => void;

/** Cues that arrive over time, such as a subtitle track read out of the video file. */
export interface ProgressiveCueSource {
  readonly track?: InspectionTrack;
  readonly assHeader?: string;
  /** Cues loaded so far, in no particular order. */
  readonly loaded: VttCue[];
  /** Every cue in time order, once all have loaded. */
  readonly done: Promise<VttCue[]> | null;
  subscribe(listener: CueListener): () => void;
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
  constructor(private ass?: EmbeddedAssRenderer, private playbackLabel = () => '') {}

  private entries: Array<{
    name: string;
    lang: string;
    url: string;
    text?: string;
    cues?: VttCue[];
    loading?: Promise<VttCue[]>;
    progressive?: ProgressiveCueSource;
    // A translation of this entry index; its cues start as copies of the source's.
    source?: number;
  }> = [];
  // Cues added for the shown entry, by its cue index, so a translation can update them.
  private shownCues: Array<VTTCue | null> = [];
  private video: HTMLVideoElement | null = null;
  private cueTrack = new WebVttCueTrack(() => this.renderFallback('position'));
  private styles?: Tx3gStyles;
  private renderReported = false;
  private renderFailed = false;
  private fallbacks = new Set<string>();
  private gen = 0;
  private _activeIndex = -1;
  // The progressive source being shown, and how its live cues stop.
  private streaming: { source: ProgressiveCueSource; unsubscribe: () => void; window?: MkvAssWindow } | null = null;
  private offset = 0;
  private readonly onSeeking = (): void => {
    if (!this.streaming || !this.video) return;
    const time = this.cueTime(this.video);
    this.streaming.window?.advance(time);
    this.streaming.source.focus(time);
  };
  private readonly onTimeUpdate = (): void => {
    if (!this.streaming || !this.video) return;
    const time = this.cueTime(this.video);
    this.streaming.window?.advance(time);
    this.streaming.source.advance(time);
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
    // Switching renditions of the same track is not a seek: keep the
    // reader's queue and any pause after repeated read failures.
    const previous = this._activeIndex;
    const continuing = !!this.streaming && !!entry.progressive && !entry.cues
      && (this.entries[previous].source ?? previous) === (entry.source ?? index);
    const gen = ++this.gen;
    this._activeIndex = index;
    this.renderReported = this.renderFailed = false;
    this.fallbacks.clear();
    this.shownCues = [];
    this.stopStreaming(continuing);
    this.cueTrack.disable();
    this.styles?.clear();
    this.styles = this.entries[entry.source ?? index].progressive?.track?.mp4Codec === 'tx3g'
      ? new Tx3gStyles(() => this.renderFallback('style_limit')) : undefined;
    if (entry.progressive && !entry.cues) {
      this.stream(entry, entry.progressive, video, gen, continuing);
      return;
    }
    try {
      const cues = await this.load(entry);
      if (gen !== this.gen) return;
      this.cueTrack.attach(video, entry.name, entry.lang);
      this.shownCues = cues.map(cue => this.addCue(cue));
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

  // Indexed tracks can finish. Streaming tracks update by cue identity instead.
  private stream(
    entry: typeof this.entries[number],
    source: ProgressiveCueSource,
    video: HTMLVideoElement,
    gen: number,
    continuing: boolean,
  ): void {
    const time = this.cueTime(video);
    if (source.assHeader) {
      if (!this.ass) return;
      const window = new MkvAssWindow(source, this.ass, () => this.renderFallback('ass_packet'));
      this.streaming = { source, window, unsubscribe: source.subscribe(window.update) };
      window.advance(time);
    } else {
      this.cueTrack.attach(video, entry.name, entry.lang);
      const add = this.renderCues(source, video);
      add(source.loaded);
      this.streaming = { source, unsubscribe: source.subscribe(add) };
    }
    video.addEventListener('seeking', this.onSeeking);
    video.addEventListener('timeupdate', this.onTimeUpdate);
    if (continuing) source.advance(time);
    else source.focus(time);
    if (!source.done || source.assHeader) return;
    this.load(entry).then((cues) => {
      if (gen !== this.gen) return;
      this.stopStreaming();
      this.cueTrack.clear();
      this.shownCues = cues.map(cue => this.addCue(cue));
      this.cueTrack.redraw();
      log.info('loaded', cues.length, 'embedded cues');
    }, () => {
      // The source logged why; the cues loaded so far stay on screen.
      if (gen === this.gen) this.stopStreaming();
    });
  }

  private renderFallback(reason: 'position' | 'style_limit' | 'ass_packet'): void {
    if (this.fallbacks.has(reason)) return;
    this.fallbacks.add(reason);
    log.warn('Subtitle rendering fallback', 'event=vod.subtitle.render', this.playbackLabel(),
      `renderer=${reason === 'ass_packet' ? 'ass' : 'blink'} outcome=degraded reason=${reason}`);
  }

  private addCue(cue: VttCue): VTTCue | null {
    this.styles?.add(cue.text);
    const added = this.cueTrack.addCue(cue.start, cue.end, cue.text, cue.settings);
    if (!added && !this.renderFailed) {
      this.renderFailed = true;
      log.warn('VOD cue rejected', 'event=vod.subtitle.render', this.playbackLabel(),
        'renderer=blink outcome=failed reason=add_cue');
    } else if (added && !this.renderReported && this.entries[this._activeIndex]?.progressive) {
      this.renderReported = true;
      log.info('First embedded cue', 'event=vod.subtitle.render', this.playbackLabel(),
        'renderer=blink outcome=queued', `positioned=${+!!cue.settings}`, `styled=${+!!(this.styles && /<(?:[biu]|c\.tx-[^>]+)>/.test(cue.text))}`,
        `startS=${Math.floor(cue.start)}`, `endS=${Math.ceil(cue.end)}`);
    }
    return added;
  }

  private renderCues(source: ProgressiveCueSource, video: HTMLVideoElement): CueListener {
    const rendered = source.done ? null : new Map<VttCue, VTTCue>();
    return (cues, removed) => {
      let redraw = false;
      if (removed && rendered) {
        const old = rendered.get(removed);
        if (old) this.cueTrack.remove([old]);
        rendered.delete(removed);
      }
      for (const cue of cues) {
        const shown = rendered?.get(cue);
        if (shown) {
          shown.endTime = cue.end + this.offset;
          if (shown.text !== cue.text) {
            shown.text = cue.text;
            if (shown.startTime <= video.currentTime && video.currentTime < shown.endTime) redraw = true;
          }
        } else {
          const added = this.addCue(cue);
          if (added) rendered?.set(cue, added);
        }
      }
      if (rendered && (redraw || video.paused)) this.cueTrack.redraw();
    };
  }

  private stopStreaming(keepReader = false): void {
    if (!this.streaming) return;
    this.streaming.unsubscribe();
    this.streaming.window?.stop();
    if (!keepReader) this.streaming.source.pause();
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
      if (!entry.progressive.done) return Promise.reject(new Error('No complete subtitle index'));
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

  /** Add a translation of entry `source` and return its picker index. */
  addTranslation(source: number, name: string, lang: string, progressive?: ProgressiveCueSource): number {
    this.entries.push({ name, lang, url: '', source, progressive });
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
    this.styles?.clear();
    this.styles = undefined;
  }

  setOffset(seconds: number): void {
    this.offset = seconds;
    this.cueTrack.setOffset(seconds);
    if (this.streaming) this.onTimeUpdate();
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
