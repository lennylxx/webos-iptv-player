import type {
  Action,
  AudioOption,
  AudioPref,
  AudioTrackOption,
  Channel,
  ManifestAudio,
  ManifestClosedCaption,
  ManifestSubtitle,
  SidecarSubtitle,
  SubtitleOption,
  SubtitlePref,
  SubtitleTrackOption,
  TranslationLanguageOption,
  VodPlayback,
} from '../types';
import { StorageService } from '../services/storage-service';
import { SUBTITLE_PRESETS } from '../../shared/subtitle-languages';
import {
  HlsSubtitles,
  isPermanentSubtitleFailure,
  type HlsSubtitlesOptions,
} from '../services/hls-subtitles';
import { DashSubtitles } from '../services/dash-subtitles';
import { VodSubtitles } from '../services/vod-subtitles';
import { probeMkvSubtitles, type MkvTrackCues } from '../services/mkv-embedded-subtitles';
import { mp4SubtitleTracks, type Mp4TrackCues } from '../services/mp4-embedded-subtitles';
import type { ProbedMedia } from '../services/media-probe';
import type { EmbeddedAudioTrack, InspectionUpdate } from '../../shared/inspection';
import { ObservedSubtitles, type ObservedTrack } from '../services/observed-subtitles';
import { vodInspectionMode } from '../utils/url';
import { AssSubtitles, isAssSidecar } from '../services/ass-subtitles';
import { AssTranslationDoc, RedrawThrottle } from '../services/ass-translation';
import { CueTranslationDoc } from '../services/cue-translation';
import { StreamingTranslation } from '../services/streaming-translation';
import { getCachedSubtitle, setCachedSubtitle } from '../services/idb-cache';
import { idbCueStore } from '../services/indexed-cue-cache';
import { isLunaAvailable, lunaRequest } from '../services/luna';
import {
  audioLabel,
  audioLanguageKey,
  chooseAudioIndex,
  isPrefMatch,
  mapLunaAudio,
  mergeManifestNames,
  nativeAudioOptions,
} from '../utils/audio-tracks';
import {
  chooseSubtitleIndex,
  clampSubtitleOffset,
  closedCaptionLabel,
  formatSubtitleOffset,
  isSubtitlePrefMatch,
  subtitleTrackName,
  languageKey,
  languageName,
  manifestSubtitleOptions,
  nativeSubtitleOptions,
  shiftForeignTrack,
  subtitleLanguageName,
  subtitleTrackLanguage,
  subtitleLabel,
} from '../utils/subtitle-tracks';
import { playbackPreferenceKey } from '../utils/channel';
import { createLogger } from '../utils/logger';
import { isWebOS } from '../utils/platform';
import { $ } from '../utils/dom';
import { getLocale, t } from '../i18n';
import { showToast } from './toast';
import type { VttCue } from '../utils/webvtt';
import { cleanSearchTitle, workTitle } from '../services/subtitle-search/title-cleanup';
import { SUBTITLE_TITLE_FEATURE, suggestSearchTitle, type AiSearchTitle } from '../services/subtitle-search/ai-title';
import { LlmError } from '../services/llm/client';
import { LlmService } from '../services/llm/llm-service';
import { ParentalControlService, vodParentalRequest } from '../services/parental-control';
import {
  needsTranslation,
  sameTarget,
  SUBTITLE_TRANSLATION_FEATURE,
  SubtitleTranslation,
  targetCode,
  translationTarget,
} from '../services/subtitle-translation';
import { subtitleSearchService } from '../services/subtitle-search/subtitle-search-service';
import { SubtitleSearchOverlay } from './subtitle-search-overlay';
import { SubtitleOffsetOverlay } from './subtitle-offset-overlay';
import type {
  OnlineSubtitleResult,
  SubtitleQuery,
} from '../services/subtitle-search/types';
import type { PipelineManifest, PlayerPipeline } from './player-pipeline';

const log = createLogger('Player');

// Picker sentinel for the in-band CEA-608/708 toggle. -1 is the synthetic "Off"
// row; -2 is the single closed-caption entry, drawn by the native compositor via
// setSubtitleEnable (channel selection is impossible — selectTrack decode-freezes).
const CC_SUBTITLE_INDEX = -2;


// Base for the synthetic picker indices of ASS/SSA sidecars, which can't surface
// as native <track>s (assjs draws them). Kept high so it never collides with a
// real textTracks index or the -1 Off / -2 CC sentinels; the i-th ASS sidecar is
// ASS_SUBTITLE_BASE + i.
export const ASS_SUBTITLE_BASE = 1000;
export const VOD_SUBTITLE_BASE = 2000;

// Rebuilt ASS lines this close to the playback position redraw at once.
const ASS_NEAR_BEFORE_S = 5;
const ASS_NEAR_AFTER_S = 60;

type SidecarKind = 'text' | 'ass';
type IndexedTrack = MkvTrackCues | Mp4TrackCues;

function sidecarName(sidecar: SidecarSubtitle): string {
  return sidecar.name || sidecar.lang || t('player.subtitles');
}

function translationSourceName(sidecar: SidecarSubtitle): string {
  return subtitleTrackName(sidecarName(sidecar), sidecar.forced);
}

interface PlayerTracksOptions {
  getMediaProbe?: () => Promise<ProbedMedia | null> | undefined;
  getVideoElement: () => HTMLVideoElement | null;
  getChannel: () => Channel | null;
  getVod: () => VodPlayback | null;
  isHidden?: () => boolean;
  playbackLabel: () => string;
  // The pick changed without a user action, e.g. a reset to Off.
  onChanged?: () => void;
}

export class PlayerTracks {
  private manifestAudio: ManifestAudio[] = []; // real track names parsed from the HLS master (webOS)
  private manifestSubtitles: ManifestSubtitle[] = []; // subtitle names parsed from the stream manifest (webOS)
  private manifestClosedCaptions: ManifestClosedCaption[] = []; // CEA-608/708 declared in the HLS master (webOS)
  private ccEnabled = false; // live state of the native caption compositor (setSubtitleEnable)
  private ccPending: boolean | null = null;
  private ccRequestSeq = 0;
  private ccMediaId = ''; // the pipeline ccEnabled/ccPending describe
  private ccRefusedMediaId = ''; // Luna pipeline that refused an enable; only a user pick retries it
  private selfRenderIndex = -1; // manifest subtitle rendition currently self-rendered (-1 = off)
  private masterUrl = ''; // HLS master URL of the active stream, for re-pointing self-render
  private masterText: string | undefined; // the master as the bundled service read it, if it did
  // One subtitles.luna.unavailable event per load, plus one when a permanent reason follows.
  private lunaSubsReported: 'none' | 'transient' | 'permanent' = 'none';
  private manifestSettled = false; // this load's master playlist was parsed or failed
  private lunaAudioReported = false; // one audio.luna.tracks decision per load
  private lunaAudioPicked = false; // the user switched Luna audio this load
  private lunaAudioSeq = 0;
  private unavailableSubs = new Set<number>(); // renditions Luna can never self-render this load
  private subtitlePick: 'saved' | 'forced' | 'user' = 'user';
  private subs = new HlsSubtitles(); // self-rendered subtitles on the webOS native path
  private dashSubs = new DashSubtitles(); // self-rendered DASH WebVTT on the native path
  private attachedVod: VodPlayback | null = null;
  private assSubs = new AssSubtitles(() => this.options.playbackLabel());
  private vodSubs = new VodSubtitles(this.assSubs, () => this.options.playbackLabel());
  private lastVodChoice = '';
  private vodTextSidecars: SidecarSubtitle[] = []; // SRT/WebVTT sidecars of the current VOD item
  private vodAssSidecars: SidecarSubtitle[] = []; // the ASS/SSA sidecars of the current VOD item
  private activeAssIndex = -1; // index into vodAssSidecars currently shown (-1 = none)
  private translations = new Map<number, SubtitleTranslation>(); // by the translated entry's picker index
  private streamingTranslations = new Map<number, StreamingTranslation>();
  private assSources = new Map<number, number>(); // ASS translation entry -> its source entry
  private assDocs = new Map<number, AssTranslationDoc>(); // by ASS translation entry
  private assRedraws = new Map<number, RedrawThrottle>(); // by ASS translation entry
  private assUnreadable = new Set<number>(); // ASS sources with no events to translate
  private restoredAss = -1; // the ASS translation entry a saved pick brought back
  private assParsed: { source: number; doc: AssTranslationDoc | null } | null = null; // the shown ASS source, parsed once
  private assChecking = -1; // the ASS source being loaded for its check
  private seekVideo: HTMLVideoElement | null = null;
  private translationGen = 0;
  // Reads indexed subtitles the native pipeline doesn't surface.
  private embeddedProbe: AbortController | null = null;
  private awaitingProxyTracks = false;
  private embeddedSubtitles = false;
  // undefined: automatic/restored; null: explicit Off or an app-rendered track.
  private manualVodTrack: TextTrack | null | undefined;
  private manualVodAudio?: AudioTrack;
  // The file's tracks and the cues they loaded, kept across a reload of the same file.
  private embedded: { url: string; tracks: IndexedTrack[]; audioTracks: EmbeddedAudioTrack[] } | null = null;
  private embeddedAudio: EmbeddedAudioTrack[] = [];
  private observed: ObservedSubtitles | null = null;
  private translationRestoreLoggedFor = ''; // one subtitle.translate.restore per opening, across reloads
  private subsOverlay: SubtitleSearchOverlay | null = null; // online subtitle search overlay
  private searchSeq = 0; // the online search under way; a newer one or a close supersedes it
  private searchAbort: AbortController | null = null;
  private subtitleOffsetS = 0; // per-stream subtitle timing offset (seconds; + = later)
  private offsetOverlay: SubtitleOffsetOverlay | null = null;

  constructor(
    private pipeline: PlayerPipeline,
    private options: PlayerTracksOptions,
  ) {}

  // `reload` reloads the same item (e.g. a quality change) rather than opening it.
  resetForLoad(reload = false): void {
    if (!reload) this.translationRestoreLoggedFor = '';
    this.manifestAudio = [];
    this.manifestSubtitles = [];
    this.manifestClosedCaptions = [];
    this.ccEnabled = false; // fresh pipeline — captions start off (608 doesn't auto-draw)
    this.ccPending = null;
    this.ccRequestSeq++;
    this.ccMediaId = '';
    this.ccRefusedMediaId = '';
    this.selfRenderIndex = -1;
    this.masterUrl = '';
    this.masterText = undefined;
    this.lunaSubsReported = 'none';
    this.manifestSettled = false;
    this.lunaAudioReported = false;
    this.lunaAudioPicked = false;
    this.lunaAudioSeq++;
    this.unavailableSubs.clear();
    this.subs.stop();
    this.dashSubs.stop();
    this.clearVodSubtitles(reload);
  }

  applyManifest(manifest: PipelineManifest): void {
    this.manifestAudio = manifest.audio;
    this.manifestSubtitles = manifest.subtitles;
    this.manifestClosedCaptions = manifest.closedCaptions;
    this.masterUrl = manifest.masterUrl;
    this.masterText = manifest.masterText;
    this.manifestSettled = true;
    if (this.pipeline.isLunaActive()) this.applyLunaAudioSelection();
    else if (manifest.audio.length) this.applyNativeAudioSelection();
    // Off unless FORCED or a saved pick (spec-correct — see applySelfRenderSelection).
    if (manifest.subtitles.length) this.applySelfRenderSelection();
    // Re-apply a saved CC choice now the manifest confirms captions exist.
    if (manifest.closedCaptions.length) this.applyNativeSubtitleSelection();
  }

  attachVod(vod: VodPlayback, mode: 'probe' | 'proxy' | 'disabled' = 'probe'): void {
    const video = this.options.getVideoElement();
    if (!video) return;
    this.attachedVod = vod;
    // Split sidecars: SRT/WebVTT use a reusable application TextTrack; ASS/SSA
    // are drawn by assjs. Both attach after loadStream resets the video.
    this.activeAssIndex = -1;
    this.vodTextSidecars = vod.subtitles.filter((s) => !isAssSidecar(s.url));
    this.vodAssSidecars = vod.subtitles.filter((s) => isAssSidecar(s.url));
    this.vodSubs.attach(video, this.vodTextSidecars);
    this.assSubs.attach(video, video.parentElement ?? document.body, this.vodAssSidecars);
    void this.restoreOnlineSubtitle(vod);
    if (this.embedded && (mode !== 'probe' || this.embedded.url !== vod.url)) this.releaseEmbedded();
    const format = vodInspectionMode(vod.url);
    this.awaitingProxyTracks = mode === 'proxy' && (format === 'mkv' || format === 'mp4');
    if (mode === 'probe' && format === 'mkv') void this.loadEmbeddedSubtitles(vod, video);
    if (mode !== 'proxy' && format === 'mp4') {
      const probe = this.options.getMediaProbe?.();
      if (probe && mode === 'probe') void this.loadEmbeddedSubtitles(vod, video, probe);
      else if (probe) void probe.then(info => {
        if (this.attachedVod === vod && this.options.getVideoElement() === video) this.setEmbeddedAudio(info?.audioTracks);
      });
    }
  }

  inspectVod(update: InspectionUpdate): void {
    const video = this.options.getVideoElement();
    if (!video || !this.attachedVod) return;
    if (update.audioTracks) this.setEmbeddedAudio(update.audioTracks);
    if (this.awaitingProxyTracks && update.tracks) {
      this.awaitingProxyTracks = false;
      if (!update.tracks.length) this.applyNativeSubtitleSelection();
    }
    if (!this.observed && update.tracks?.length) {
      this.observed = new ObservedSubtitles(update.tracks);
      this.attachEmbedded(video, this.observed.tracks);
    }
    if (update.cues) this.observed?.append(update.cues);
  }

  private releaseEmbedded(): void {
    this.embedded?.tracks.forEach(track => track.stop());
    this.embedded = null;
  }

  // Keep every entry indexed: the TV can expose native tracks after the probe.
  private async loadEmbeddedSubtitles(vod: VodPlayback, video: HTMLVideoElement, media?: Promise<ProbedMedia | null>): Promise<void> {
    let found = this.embedded?.url === vod.url ? this.embedded.tracks : null;
    let audioTracks = this.embedded?.url === vod.url ? this.embedded.audioTracks : [];
    if (!found) {
      const probe = new AbortController();
      this.embeddedProbe = probe;
      const cacheKey = `${vod.accountId}:${vod.kind}:${vod.itemId}`;
      // The final cache write may run after the viewer has changed titles.
      const store = { ...idbCueStore, label: this.options.playbackLabel() };
      if (media) {
        const info = await media;
        audioTracks = info?.audioTracks ?? [];
        found = await mp4SubtitleTracks(vod.url, info?.mp4Tracks ?? [], cacheKey, probe.signal, store);
      } else {
        const result = await probeMkvSubtitles(vod.url, probe.signal, { cacheKey, store });
        if (result.outcome === 'found') {
          found = result.tracks;
          audioTracks = result.audioTracks;
        }
      }
      if (probe.signal.aborted || this.embeddedProbe !== probe || this.options.getVod() !== vod) {
        found?.forEach(track => track.stop());
        return;
      }
      this.embeddedProbe = null;
      if (!found?.length) {
        this.setEmbeddedAudio(audioTracks);
        this.applyNativeSubtitleSelection();
        return;
      }
      this.embedded = { url: vod.url, tracks: found, audioTracks };
    }
    this.setEmbeddedAudio(audioTracks);
    for (const cues of found) cues.onPaused = () => this.embeddedLoadFailed(cues);
    this.attachEmbedded(video, found);
  }

  private attachEmbedded(video: HTMLVideoElement, found: (IndexedTrack | ObservedTrack)[]): void {
    const mp4 = this.attachedVod && vodInspectionMode(this.attachedVod.url) === 'mp4';
    let forcedCount = 0;
    let samples = 0;
    let restored = 0;
    let styled = 0;
    let webvtt = 0;
    for (const cues of found) {
      const lang = subtitleTrackLanguage(cues.track.language);
      const forced = cues.track.isForced || (lang && 'forcedBy' in cues.track
        && cues.track.forcedBy?.some(source => subtitleTrackLanguage(source) === lang));
      if (forced) forcedCount++;
      if (cues.track.assHeader) styled++;
      if (cues.track.webVtt || ('mp4Codec' in cues.track && cues.track.mp4Codec === 'wvtt')) webvtt++;
      if ('size' in cues) {
        samples += cues.size;
        restored += cues.resolvedSamples;
      }
      const subtitle: SidecarSubtitle = {
        id: `${mp4 ? 'mp4' : 'mkv'}:${cues.track.number}`,
        name: cues.track.name || subtitleLanguageName(lang) || t('player.subtitleFallback', { number: cues.track.number }),
        lang,
        url: '',
        ...(forced ? { forced: true } : {}),
      };
      this.vodTextSidecars.push(subtitle);
      this.vodSubs.addProgressive(video, subtitle, cues);
    }
    this.embeddedSubtitles = true;
    log.info('Embedded tracks', 'event=vod.subtitle.tracks', this.options.playbackLabel(),
      `container=${mp4 ? 'mp4' : 'mkv'}`, `source=${this.observed ? 'proxy' : 'range'}`,
      `tracks=${found.length}`, `forced=${forcedCount}`, `audio=${this.embeddedAudio.length}`,
      `paired=${+(!!this.embeddedAudio.length && this.audioOrderMatches(this.audioOptions()))}`,
      ...(mp4 ? [`tx3g=${found.length - webvtt}`, `wvtt=${webvtt}`]
        : [`ass=${styled}`, `utf8=${found.length - styled - webvtt}`, `webvtt=${webvtt}`]),
      ...(this.observed ? [] : [`samples=${samples}`, `resolved=${restored}`]));
    this.applyNativeSubtitleSelection();
    this.options.onChanged?.();
  }

  private setEmbeddedAudio(tracks?: EmbeddedAudioTrack[]): void {
    if (!tracks?.length) return;
    this.embeddedAudio = tracks;
    if (this.attachedVod && vodInspectionMode(this.attachedVod.url) === 'mp4') {
      this.applyNativeAudioSelection();
      this.options.onChanged?.();
    }
  }

  // The language the viewer hears: the playing audio track's, as the element
  // or else the file names it. The element's list matches the file's only
  // when it lists every track; else the file's default stands in.
  private audioLanguage(): string {
    const options = this.audioOptions();
    const active = options.find(option => option.active);
    if (active?.lang) return active.lang;
    const file = this.embeddedAudio;
    const paired = active && this.audioOrderMatches(options) ? file[active.index]?.language : '';
    return paired || file.find(audio => audio.isDefault && audio.language)?.language
      || file.find(audio => audio.language)?.language || '';
  }

  private audioOrderMatches(options: AudioOption[]): boolean {
    return options.length === this.embeddedAudio.length && options.every(option => {
      const lang = this.embeddedAudio[option.index]?.language;
      return !lang || !option.lang || audioLanguageKey(lang) === audioLanguageKey(option.lang);
    });
  }

  // Only a track on screen tells the viewer; one loading unseen stays quiet.
  private embeddedLoadFailed(cues: IndexedTrack): void {
    const index = this.vodSubs.activeIndex;
    const active = this.vodSubs.progressiveOf(index);
    if (active === cues || (active instanceof StreamingTranslation && active.source === cues)) showToast(t('subtitle.loadFailed'));
  }

  /** The audio track changed. With no subtitle pick saved, the forced
   *  track follows the audio's language. */
  refreshAutoSubtitle(): void {
    if (!this.embeddedSubtitles || !this.options.getVod()) return;
    if (this.manualVodTrack !== undefined) return;
    if (StorageService.getSubtitlePref(this.preferenceKey())) return;
    const options = this.subtitleOptions();
    const index = chooseSubtitleIndex(options, null, this.audioLanguage());
    const active = options.find(option => option.active)?.index ?? -1;
    if (index === active) return;
    this.logVodChoice(index, index < 0 ? 'no_match' : 'forced');
    this.applySubtitleChoice(index);
    this.options.onChanged?.();
  }

  suspend(): void {
    this.subs.stop();
    this.dashSubs.stop();
    this.streamingTranslations.forEach(job => job.stop());
    if (this.attachedVod && ParentalControlService.protects(vodParentalRequest(this.attachedVod))) {
      this.closeSubtitleSearch();
      this.translations.forEach(job => job.stop());
    }
  }

  resumeVodTranslation(): void {
    const vod = this.attachedVod;
    const stream = this.streamingTranslations.get(VOD_SUBTITLE_BASE + this.vodSubs.activeIndex);
    if (stream && !stream.failed && this.canTranslate()) stream.start();
    if (!vod || !ParentalControlService.protects(vodParentalRequest(vod))) return;
    const options = this.subtitleOptions();
    const active = options.find(option => option.active);
    if (!active) return;
    const pref = StorageService.getSubtitlePref(this.preferenceKey());
    const source = this.savedTranslationSource(options, pref);
    const index = source && source.index === active.index ? this.restoreTranslation(source, pref) : active.index;
    if (index !== active.index) this.applySubtitleChoice(index);
    else void this.runTranslation(index);
  }

  stop(): void {
    this.subs.stop();
    this.dashSubs.stop();
    this.clearVodSubtitles();
    this.releaseEmbedded();
  }

  private clearVodSubtitles(reload = false): void {
    this.lastVodChoice = '';
    if (!reload && this.attachedVod) this.closeSubtitleSearch();
    this.attachedVod = null;
    this.translations.forEach(job => job.stop());
    this.translations.clear();
    this.streamingTranslations.forEach(job => job.stop());
    this.streamingTranslations.clear();
    this.assRedraws.forEach(redraw => redraw.cancel());
    this.assRedraws.clear();
    this.assSources.clear();
    this.assDocs.clear();
    this.assUnreadable.clear();
    this.restoredAss = -1;
    this.assParsed = null;
    this.assChecking = -1;
    this.seekVideo?.removeEventListener('seeking', this.onSeeking);
    this.seekVideo = null;
    this.translationGen++;
    this.embeddedProbe?.abort();
    this.embeddedProbe = null;
    this.awaitingProxyTracks = false;
    this.embeddedSubtitles = false;
    this.manualVodTrack = undefined;
    this.manualVodAudio = undefined;
    this.embeddedAudio = [];
    this.observed = null;
    this.vodSubs.clear();
    this.assSubs.destroy();
    this.vodTextSidecars = [];
    this.vodAssSidecars = [];
    this.activeAssIndex = -1;
  }

  handleAction(action: Action): boolean {
    if (!this.subsOverlay?.visible) return false;
    this.subsOverlay.handleAction(action);
    return true;
  }

  isSubtitleSearchOpen(): boolean {
    return !!this.subsOverlay?.visible;
  }

  // Whether one of the app's own subtitle renderers created this track.
  ownsTextTrack(track: TextTrack): boolean {
    return this.subs.owns(track) || this.dashSubs.owns(track) || this.vodSubs.owns(track);
  }

  // In-container text tracks, without the app's own renderer tracks.
  nativeTextTrackCount(list: TextTrackList | undefined): number {
    let count = 0;
    for (let i = 0; list && i < list.length; i++) if (!this.ownsTextTrack(list[i])) count++;
    return count;
  }

  /** Dismiss the online subtitle-search overlay if it is open. Called on every
   *  view transition (App.showView) so it never lingers over another view or
   *  reappears when its player view is shown again. */
  closeSubtitleSearch(): void {
    this.cancelSearch();
    this.subsOverlay?.close();
  }

  private ensureOffsetOverlay(): SubtitleOffsetOverlay | null {
    if (this.offsetOverlay) return this.offsetOverlay;
    const container = $('#subtitle-offset');
    if (!container) return null;
    let changed = false;
    this.offsetOverlay = new SubtitleOffsetOverlay(container, (s) => {
      changed = true;
      this.setSubtitleOffset(s);
    }, () => {
      if (changed && this.attachedVod) {
        log.info('VOD subtitle sync', 'event=vod.subtitle.sync', this.options.playbackLabel(),
          `offsetMs=${Math.round(this.subtitleOffsetS * 1000)}`);
      }
      changed = false;
    });
    return this.offsetOverlay;
  }

  /** Open the subtitle-sync adjuster, seeded with the current offset. */
  openSubtitleOffset(): void {
    const overlay = this.ensureOffsetOverlay();
    if (overlay) overlay.open(this.subtitleOffsetS);
  }

  /** Dismiss the subtitle-sync adjuster (called on every view transition). */
  closeSubtitleOffset(): void {
    this.offsetOverlay?.close();
  }

  // Whether an offset-capable subtitle is currently active (a subtitle is on and it's a
  // path whose cues we can shift — not the native-compositor CC).
  private subtitleOffsetAvailable(): boolean {
    if (this.pipeline.isMseActive()) return this.pipeline.mseSubtitleOptions().some(o => o.active);
    if (this.ccEnabled) return false;
    if (this.options.getVod()) {
      if (this.vodSubs.activeIndex >= 0) return true;
      if (this.activeAssIndex >= 0) return true;
      const list = this.options.getVideoElement()?.textTracks;
      if (list) for (let i = 0; i < list.length; i++) {
        const track = list[i];
        if ((track.kind === 'subtitles' || track.kind === 'captions')
            && track.mode === 'showing') return true;
      }
      return false;
    }
    return this.selfRenderIndex >= 0;
  }

  /** State for the menu's "Subtitle Sync" row. */
  subtitleOffsetState(): { available: boolean; label: string } {
    return {
      available: this.subtitleOffsetAvailable(),
      label: formatSubtitleOffset(this.subtitleOffsetS),
    };
  }

  /** Set the subtitle offset (clamped), persist it per stream, and apply it live. */
  setSubtitleOffset(seconds: number): void {
    this.subtitleOffsetS = clampSubtitleOffset(seconds);
    const key = this.preferenceKey();
    if (key) StorageService.setSubtitleOffset(key, this.subtitleOffsetS);
    this.applySubtitleOffset();
    if (!this.attachedVod) log.debug('subtitle offset', formatSubtitleOffset(this.subtitleOffsetS),
      key ? '(persisted)' : '(not persisted)');
  }

  // Push the current offset to every engine. Owned tracks are shifted by their engine;
  // foreign native tracks (in-container VOD, hls.js preview) go through the idempotent
  // shifter. Safe to call anytime — inactive engines no-op.
  private applySubtitleOffset(): void {
    const seconds = this.subtitleOffsetS;
    this.subs.setOffset(seconds);
    this.dashSubs.setOffset(seconds);
    this.vodSubs.setOffset(seconds);
    this.assSubs.setOffset(seconds);
    const list = this.options.getVideoElement()?.textTracks;
    if (list) for (let i = 0; i < list.length; i++) {
      const track = list[i];
      if (track.kind !== 'subtitles' && track.kind !== 'captions') continue;
      if (this.ownsTextTrack(track)) continue; // an engine already shifted these
      shiftForeignTrack(track, seconds);
    }
  }

  // Load the saved offset for the current stream and apply it (called on tune-in).
  private loadSubtitleOffset(): void {
    this.subtitleOffsetS = StorageService.getSubtitleOffset(this.preferenceKey());
    this.applySubtitleOffset();
  }

  private ensureSubsOverlay(): SubtitleSearchOverlay | null {
    if (this.subsOverlay) return this.subsOverlay;
    const container = $('#subtitle-search');
    if (!container) return null;
    this.subsOverlay = new SubtitleSearchOverlay(
      container,
      (result) => void this.applyOnlineSubtitle(result),
      () => this.cancelSearch(),
      (query) => void this.runSubtitleSearch(query),
    );
    return this.subsOverlay;
  }

  // The name of the work itself: an episode searches by its series.
  private searchName(vod: VodPlayback): string {
    return vod.kind === 'episode' ? (vod.watchlistOwner?.name || workTitle(vod.title)) : vod.title;
  }

  private buildSubtitleQuery(vod: VodPlayback): SubtitleQuery {
    const meta = vod.searchMeta ?? {};
    const clean = cleanSearchTitle(this.searchName(vod));
    return {
      type: vod.kind === 'episode' ? 'episode' : 'movie',
      title: clean.title,
      imdbId: meta.imdbId,
      tmdbId: meta.tmdbId,
      year: meta.year || clean.year || undefined,
      season: meta.season,
      episode: meta.episode,
    };
  }

  // With nothing found for the catalog name, asks the AI model for a clean
  // title, then its original or English title, and searches by those.
  // Null once a newer search or a closed overlay superseded this one.
  private async searchByAiTitle(
    vod: VodPlayback,
    base: SubtitleQuery,
    current: () => boolean,
    signal: AbortSignal,
  ): Promise<OnlineSubtitleResult[] | null> {
    let suggestion: AiSearchTitle | null;
    try {
      suggestion = await suggestSearchTitle(this.searchName(vod), base.type, signal);
    } catch (error) {
      if (!current()) return null;
      const reason = error instanceof LlmError ? error.reason : 'network';
      log.warn('AI search title failed', 'event=subtitle.search.ai_title', 'outcome=failed', `reason=${reason}`, 'results=0');
      return [];
    }
    if (!current()) return null;
    const overlay = this.ensureSubsOverlay();
    // Ids found nothing, so the retries go by title alone.
    const query: SubtitleQuery = {
      ...base,
      imdbId: undefined,
      tmdbId: undefined,
      year: base.year || suggestion?.year || undefined,
      season: base.season ?? (suggestion?.season || undefined),
      episode: base.episode ?? (suggestion?.episode || undefined),
    };
    const titles = suggestion ? [suggestion.title, suggestion.originalTitle] : [];
    // With ids, SubDL and OpenSubtitles never searched by the title itself.
    const tried = base.imdbId || base.tmdbId ? [] : [base.title.toLowerCase()];
    let outcome = suggestion ? 'unchanged' : 'empty';
    let results: OnlineSubtitleResult[] = [];
    for (let i = 0; i < titles.length && !results.length; i++) {
      const title = titles[i];
      if (!title || tried.indexOf(title.toLowerCase()) >= 0) continue;
      tried.push(title.toLowerCase());
      overlay?.setQuery(title);
      results = await subtitleSearchService.search({ ...query, title });
      if (!current()) return null;
      outcome = results.length ? (i === 0 ? 'found_title' : 'found_original') : 'none';
    }
    log.info('AI search title', 'event=subtitle.search.ai_title', `outcome=${outcome}`, `results=${results.length}`);
    return results;
  }

  subtitleSearchAvailable(): boolean {
    return !!this.options.getVod() && subtitleSearchService.isAvailable();
  }

  // A picker index's sidecar kind and its entry within that kind.
  private sidecarEntry(index: number): { kind: SidecarKind; entry: number } | null {
    if (index >= VOD_SUBTITLE_BASE) return { kind: 'text', entry: index - VOD_SUBTITLE_BASE };
    if (index >= ASS_SUBTITLE_BASE) return { kind: 'ass', entry: index - ASS_SUBTITLE_BASE };
    return null;
  }

  private sidecarsOf(kind: SidecarKind): SidecarSubtitle[] {
    return kind === 'text' ? this.vodTextSidecars : this.vodAssSidecars;
  }

  private pickerIndex(kind: SidecarKind, entry: number): number {
    return (kind === 'text' ? VOD_SUBTITLE_BASE : ASS_SUBTITLE_BASE) + entry;
  }

  // Lists each translation right after its source; picker indices stay as they are.
  private besideSources<T extends { index: number }>(kind: SidecarKind, options: T[]): T[] {
    const sourceOf = (option: T): number => this.sourceOf(kind, option.index - this.pickerIndex(kind, 0));
    const out: T[] = [];
    options.forEach((option) => {
      if (sourceOf(option) >= 0) return;
      out.push(option);
      options.forEach((other) => {
        if (sourceOf(other) === option.index - this.pickerIndex(kind, 0)) out.push(other);
      });
    });
    // A translation whose source is not listed keeps its place at the end.
    options.forEach((option) => { if (out.indexOf(option) < 0) out.push(option); });
    return out;
  }

  // The translated entry's source entry, or -1 for an entry that isn't a translation.
  private sourceOf(kind: SidecarKind, entry: number): number {
    return kind === 'text' ? this.vodSubs.sourceOf(entry) : this.assSources.get(entry) ?? -1;
  }

  // The name a sidecar's picker option carries, which a saved pick matches.
  private optionName(kind: SidecarKind, sidecar: SidecarSubtitle): string {
    return kind === 'text' ? sidecarName(sidecar) : sidecar.name;
  }

  // A queued title can be current before its PIN check. Only authorized
  // playback attaches tracks, including when the PIN unlock lasts just once.
  private aiReady(feature: string): boolean {
    const vod = this.options.getVod();
    return !!vod && LlmService.isReady(feature) && (!ParentalControlService.protects(vodParentalRequest(vod))
      || (vod === this.attachedVod && !this.options.isHidden?.()));
  }

  // The subtitle a translation would come from: the shown SRT/WebVTT or ASS/SSA
  // sidecar, or the source of a shown translation.
  private canTranslate(): boolean {
    return !this.pipeline.isMseActive() && this.aiReady(SUBTITLE_TRANSLATION_FEATURE);
  }

  private translationContext(): { kind: SidecarKind; active: number; source: number } | null {
    if (!this.canTranslate()) return null;
    let text = this.vodSubs.activeIndex;
    if (text < 0 && this.embeddedSubtitles && this.activeAssIndex < 0) {
      const paired = this.subtitleOptions().find(option => option.active)?.menuIndex;
      if (paired !== undefined) text = paired - VOD_SUBTITLE_BASE;
    }
    const kind: SidecarKind | null = this.vodTextSidecars[text] ? 'text' : this.vodAssSidecars[this.activeAssIndex] ? 'ass' : null;
    if (!kind) return null;
    const active = kind === 'text' ? text : this.activeAssIndex;
    const source = this.sourceOf(kind, active);
    if (kind === 'ass' && source < 0) this.checkAssReadable(active);
    if (kind === 'ass' && this.assUnreadable.has(source >= 0 ? source : active)) return null;
    return { kind, active, source: source >= 0 ? source : active };
  }

  // The target of the one-press translate row: the default target, or a shown
  // translation that stopped before it finished.
  private translateOffer(): string | null {
    const context = this.translationContext();
    if (!context) return null;
    const sidecars = this.sidecarsOf(context.kind);
    const target = translationTarget();
    if (context.source !== context.active) {
      const lang = sidecars[context.active].lang;
      const index = this.pickerIndex(context.kind, context.active);
      if (this.streamingTranslations.get(index)?.failed) return lang;
      const job = this.translations.get(index);
      if (job && !job.complete && !job.running) return lang;
      if (sameTarget(lang, target)) return null;
    }
    return needsTranslation(sidecars[context.source].lang, target) ? target : null;
  }

  /** Label of the menu's translate row, or null to hide it. */
  subtitleTranslationLabel(): string | null {
    const target = this.translateOffer();
    return target ? t('player.translateTo', { language: subtitleLanguageName(target) }) : null;
  }

  /** Languages the shown subtitle can be translated into, the shown one active; null when none. */
  subtitleTranslationLanguages(): TranslationLanguageOption[] | null {
    const context = this.translationContext();
    if (!context) return null;
    const sidecars = this.sidecarsOf(context.kind);
    const sourceLang = sidecars[context.source].lang;
    const shown = context.source !== context.active ? sidecars[context.active].lang : '';
    const used = sidecars
      .filter((_, index) => this.sourceOf(context.kind, index) === context.source)
      .map(sidecar => sidecar.lang);
    const codes: string[] = [];
    [translationTarget(), ...SUBTITLE_PRESETS.map(language => language.code), getLocale(), ...used]
      .forEach((code) => {
        if (code && needsTranslation(sourceLang, code) && !codes.some(known => sameTarget(known, code))) codes.push(code);
      });
    if (!codes.length) return null;
    return codes.map(code => ({
      code,
      label: subtitleLanguageName(code),
      active: !!shown && sameTarget(shown, code),
    }));
  }

  /** Translate the shown subtitle into `target` (else the translate row's), reusing or resuming one. */
  translateSubtitles(target?: string): void {
    const context = this.translationContext();
    const into = target ?? this.translateOffer();
    if (!context || !into) return;
    const existing = this.sidecarsOf(context.kind).findIndex((sidecar, index) =>
      this.sourceOf(context.kind, index) === context.source && sameTarget(sidecar.lang, into));
    const entry = existing >= 0 ? existing : this.translationEntry(context.kind, context.source, into);
    // The OSD beside the menu names the translation and its progress, so no toast covers it.
    this.selectSubtitleTrack(this.pickerIndex(context.kind, entry), false);
  }

  private translationEntry(kind: SidecarKind, source: number, target: string): number {
    const sidecars = this.sidecarsOf(kind);
    const existing = kind === 'text'
      ? this.vodSubs.translationOf(source, target)
      : sidecars.findIndex((sidecar, index) => this.assSources.get(index) === source && sidecar.lang === target);
    if (existing >= 0) return existing;
    const sidecar = sidecars[source];
    const name = t('player.aiTranslation', { name: translationSourceName(sidecar), language: subtitleLanguageName(target) });
    sidecars.push({ id: `${sidecar.id}|${target}`, name, lang: target, url: '' });
    if (kind === 'text') {
      const embedded = this.vodSubs.progressiveOf(source);
      const stream = embedded && new StreamingTranslation(embedded, target,
        () => !this.options.isHidden?.() && this.canTranslate(),
        error => {
          this.options.onChanged?.();
          this.translationFailed(error);
        }, () => this.options.playbackLabel());
      const entry = this.vodSubs.addTranslation(source, name, target, stream ?? undefined);
      if (stream) this.streamingTranslations.set(VOD_SUBTITLE_BASE + entry, stream);
      return entry;
    }
    this.assSources.set(sidecars.length - 1, source);
    return sidecars.length - 1;
  }

  // Shows an ASS translation entry: its source with what is translated so far.
  private async showAssTranslation(entry: number): Promise<void> {
    const gen = this.translationGen;
    const source = this.assSources.get(entry) ?? -1;
    let content: string;
    try {
      content = await this.assSubs.contentOf(source);
    } catch (e) {
      log.warn('ASS load failed:', e);
      return;
    }
    if (gen !== this.translationGen || this.activeAssIndex !== entry) return;
    let doc = this.assDocs.get(entry);
    if (!doc) {
      doc = this.parsedAss(source, content)?.fork();
      if (!doc) {
        // Nothing to translate: the source shows, and the menu leaves the entry out.
        if (this.restoredAss === entry) {
          log.info('Saved subtitle translation', 'event=subtitle.translate.restore',
            'outcome=nothing_to_translate', `target=${this.vodAssSidecars[entry].lang}`);
        }
        this.applySubtitleChoice(ASS_SUBTITLE_BASE + source);
        this.options.onChanged?.();
        return;
      }
      this.assDocs.set(entry, doc);
    }
    this.assSubs.setText(entry, doc.build());
    await this.assSubs.show(entry);
    if (gen !== this.translationGen || this.activeAssIndex !== entry) return;
    void this.runTranslation(ASS_SUBTITLE_BASE + entry);
  }

  // A shown ASS source with no events to translate hides the Translate row.
  // Parsed only while a translation could be offered: on show, or when the menu first asks.
  private checkAssReadable(entry: number): void {
    if (!this.canTranslate() || this.assUnreadable.has(entry) || this.assParsed?.source === entry || this.assChecking === entry) return;
    const gen = this.translationGen;
    this.assChecking = entry;
    const done = (): void => { if (this.assChecking === entry) this.assChecking = -1; };
    this.assSubs.contentOf(entry).then((content) => {
      done();
      if (gen !== this.translationGen || this.activeAssIndex !== entry || this.parsedAss(entry, content)) return;
      this.options.onChanged?.();
    }, done); // AssSubtitles.show logs the load failure
  }

  // The source's parse, kept while it or a translation of it shows; null for a file with nothing to translate.
  private parsedAss(source: number, content: string): AssTranslationDoc | null {
    if (this.assParsed?.source !== source) this.assParsed = { source, doc: AssTranslationDoc.parse(content) };
    if (!this.assParsed.doc) this.assUnreadable.add(source);
    return this.assParsed.doc;
  }

  private async textTranslationJob(entry: number, source: number, gen: number): Promise<SubtitleTranslation | null> {
    let cues: VttCue[];
    try {
      cues = await this.vodSubs.cuesOf(source);
      await this.vodSubs.cuesOf(entry);
    } catch {
      return null; // VodSubtitles.show logs the load failure
    }
    if (gen !== this.translationGen || this.vodSubs.activeIndex !== entry) return null;
    const doc = new CueTranslationDoc(cues);
    return new SubtitleTranslation(
      doc.units,
      this.vodTextSidecars[entry].lang,
      () => this.cueTime(),
      (indices, texts) => {
        // A stopped job's last batches can land after the item changed.
        if (gen === this.translationGen) this.vodSubs.setCueTexts(entry, indices, doc.texts(indices, texts));
      },
      () => { if (gen === this.translationGen) this.options.onChanged?.(); },
      { finish: () => [`tags_dropped=${doc.tagsDropped}`] },
    );
  }

  private assTranslationJob(entry: number, gen: number): SubtitleTranslation | null {
    const doc = this.assDocs.get(entry);
    if (!doc || this.activeAssIndex !== entry) return null;
    const redraw = new RedrawThrottle(() => {
      if (gen === this.translationGen) this.assSubs.setText(entry, doc.build());
    });
    this.assRedraws.set(entry, redraw);
    this.watchSeeks();
    return new SubtitleTranslation(
      doc.units,
      this.vodAssSidecars[entry].lang,
      () => this.cueTime(),
      (indices, texts) => {
        if (gen !== this.translationGen) return;
        doc.apply(indices, texts);
        const now = this.cueTime();
        redraw.changed(doc.touches(indices, now - ASS_NEAR_BEFORE_S, now + ASS_NEAR_AFTER_S));
      },
      () => { if (gen === this.translationGen) this.options.onChanged?.(); },
      { start: ['format=ass', `skipped=${doc.skipped}`], finish: () => [`tags_dropped=${doc.tagsDropped}`] },
    );
  }

  // Cue times are media time less the subtitle offset.
  private cueTime(): number {
    return (this.options.getVideoElement()?.currentTime || 0) - this.subtitleOffsetS;
  }

  // A seek draws the ASS translations waiting for their next redraw at once.
  private watchSeeks(): void {
    const video = this.options.getVideoElement();
    if (!video || this.seekVideo === video) return;
    this.seekVideo?.removeEventListener('seeking', this.onSeeking);
    this.seekVideo = video;
    video.addEventListener('seeking', this.onSeeking);
  }

  private onSeeking = (): void => {
    this.assRedraws.forEach(redraw => redraw.flush());
  };

  // Translates the batches of a shown translation entry that are still missing.
  private async runTranslation(index: number): Promise<void> {
    const at = this.sidecarEntry(index);
    if (!at || this.sourceOf(at.kind, at.entry) < 0 || !this.aiReady(SUBTITLE_TRANSLATION_FEATURE)) return;
    const stream = this.streamingTranslations.get(index);
    if (stream) {
      if (!this.options.isHidden?.()) stream.start();
      return;
    }
    const gen = this.translationGen;
    let job = this.translations.get(index);
    if (!job) {
      const made = at.kind === 'text'
        ? await this.textTranslationJob(at.entry, this.sourceOf(at.kind, at.entry), gen)
        : this.assTranslationJob(at.entry, gen);
      if (!made) return;
      job = this.translations.get(index) ?? made;
      this.translations.set(index, job);
    }
    if (job.complete || job.running || !this.aiReady(SUBTITLE_TRANSLATION_FEATURE)) return;
    const report = await job.start();
    if (gen !== this.translationGen) return;
    if (at.kind === 'ass') this.assRedraws.get(at.entry)?.flush();
    this.options.onChanged?.();
    if (report.error && report.error.reason !== 'cancelled') this.translationFailed(report.error);
  }

  private translationFailed({ reason }: LlmError): void {
    // A prompt too long for the model needs a smaller Context size, a setup matter.
    const setup = reason === 'auth' || reason === 'disabled' || reason === 'config' || reason === 'context';
    showToast(reason === 'cap' || reason === 'quota' ? t('ai.translateLimit') : setup ? t('ai.setupProblem') : t('subtitle.translateFailed'));
  }

  private translationSource(index: number): string | undefined {
    const at = this.sidecarEntry(index);
    const source = at ? this.sourceOf(at.kind, at.entry) : -1;
    return at && source >= 0 ? translationSourceName(this.sidecarsOf(at.kind)[source]) : undefined;
  }

  private translationDetail(index: number): string | undefined {
    const job = this.translations.get(index);
    return job?.running ? t('subtitle.translationProgress', { percent: job.percent }) : undefined;
  }

  private translationSourceId(kind: SidecarKind, entry: number): string {
    const id = this.sidecarsOf(kind)[entry].id;
    return kind === 'text' && this.vodSubs.progressiveOf(entry) ? id : `${kind}:${id}`;
  }

  private savedTranslationSource(options: SubtitleOption[], pref: SubtitlePref | null): SubtitleOption | undefined {
    if (!pref?.translateTo || pref.off) return undefined;
    if (!pref.translationSourceId && (this.embeddedProbe || this.awaitingProxyTracks)) return undefined;
    // A provisional language match can play, but must not be sent to AI.
    const matches = options.filter(option => {
      const at = this.sidecarEntry(option.menuIndex ?? option.index);
      if (!at || this.sourceOf(at.kind, at.entry) >= 0) return false;
      const source = this.sidecarsOf(at.kind)[at.entry];
      return source && !!source.forced === !!pref.forced
        && this.optionName(at.kind, source).toLowerCase() === pref.name.toLowerCase()
        && subtitleTrackLanguage(source.lang) === subtitleTrackLanguage(pref.lang)
        && (!pref.translationSourceId || this.translationSourceId(at.kind, at.entry) === pref.translationSourceId);
    });
    return matches.length === 1 ? matches[0] : undefined;
  }

  private restoreTranslation(option: SubtitleOption, pref: SubtitlePref | null): number {
    const index = option.index;
    const at = this.sidecarEntry(option.menuIndex ?? index);
    if (!at || !pref?.translateTo) return index;
    if (at.kind === 'ass' && this.assUnreadable.has(at.entry)) return index;
    const ready = this.aiReady(SUBTITLE_TRANSLATION_FEATURE);
    const unread = LlmService.isReady(SUBTITLE_TRANSLATION_FEATURE) ? 'locked' : 'ai_off';
    const item = this.preferenceKey();
    if (this.translationRestoreLoggedFor !== item) {
      this.translationRestoreLoggedFor = item;
      log.info('Saved subtitle translation', 'event=subtitle.translate.restore',
        `outcome=${ready ? 'restored' : unread}`, `target=${pref.translateTo}`);
    }
    if (!ready) return index;
    const entry = this.translationEntry(at.kind, at.entry, pref.translateTo);
    if (at.kind === 'ass') this.restoredAss = entry;
    return this.pickerIndex(at.kind, entry);
  }

  async openSubtitleSearch(): Promise<void> {
    const overlay = this.ensureSubsOverlay();
    const vod = this.options.getVod();
    if (!overlay || !vod) return;
    overlay.setQuery(this.buildSubtitleQuery(vod).title); // prefill the box with the detected title
    await this.runSubtitleSearch(null);
  }

  /** Run an online subtitle search and feed the overlay. `query === null` uses the
   *  structured keys (imdb/tmdb/title); a string is a manual free-form title that
   *  overrides them via `manualQuery`. Errors/empties stay on screen (no
   *  auto-close) so the persistent search box can be edited and retried. */
  // A new search or a closed overlay supersedes the search under way.
  private cancelSearch(): void {
    this.searchSeq++;
    this.searchAbort?.abort();
    this.searchAbort = null;
  }

  private async runSubtitleSearch(query: string | null): Promise<void> {
    const overlay = this.ensureSubsOverlay();
    const vod = this.options.getVod();
    if (!overlay || !vod) return;
    this.cancelSearch();
    const seq = this.searchSeq;
    const abort = new AbortController();
    this.searchAbort = abort;
    const current = (): boolean => seq === this.searchSeq && this.options.getVod() === vod;
    if (query != null) overlay.setQuery(query);
    overlay.showStatus(t('subtitle.searching'));
    try {
      const base = this.buildSubtitleQuery(vod);
      const search = query != null ? { ...base, manualQuery: query } : base;
      let results: OnlineSubtitleResult[] | null = await subtitleSearchService.search(search);
      if (!current()) return;
      if (!results.length && query == null && this.aiReady(SUBTITLE_TITLE_FEATURE)) {
        results = await this.searchByAiTitle(vod, base, current, abort.signal);
        if (!results || !current()) return;
      }
      if (!results.length) {
        overlay.showStatus(t('subtitle.noneFound'));
        return;
      }
      overlay.open(results);
    } catch (e) {
      log.warn('subtitle search failed:', e);
      overlay.showStatus(t('subtitle.searchFailed'));
    }
  }

  private async applyOnlineSubtitle(result: OnlineSubtitleResult): Promise<void> {
    const overlay = this.subsOverlay;
    const vod = this.options.getVod();
    if (!vod) return;
    const seq = this.searchSeq;
    overlay?.showStatus(t('subtitle.downloading'));
    try {
      const download = await subtitleSearchService.download(result);
      if (this.options.getVod() !== vod) return; // the user switched items mid-download — don't apply/persist to the wrong VOD
      const cacheKey = `${result.providerId}:${result.id}`;
      void setCachedSubtitle(cacheKey, download.text);
      StorageService.setPickedOnlineSub(vod.accountId, vod.kind, vod.itemId, {
        providerId: result.providerId,
        id: result.id,
        name: result.releaseName || result.language,
        lang: result.language,
        format: download.format,
      });
      const subtitle = {
        id: cacheKey,
        name: result.releaseName || result.language,
        lang: result.language,
        url: '',
        text: download.text,
      };
      if (download.format === 'ass' || download.format === 'ssa') {
        this.vodAssSidecars.push(subtitle);
        this.applySubtitleChoice(ASS_SUBTITLE_BASE + this.vodAssSidecars.length - 1);
      } else {
        const video = this.options.getVideoElement();
        if (video) {
          this.vodTextSidecars.push(subtitle);
          const sidecarIndex = this.vodSubs.addOnline(video, subtitle);
          this.applySubtitleChoice(VOD_SUBTITLE_BASE + sidecarIndex);
        }
      }
      this.rememberSubtitle({
        off: false,
        name: result.releaseName || result.language,
        lang: result.language,
      });
      // A search typed while this downloaded must not reopen the overlay.
      this.cancelSearch();
      overlay?.close();
      showToast(t('player.subtitlesTrack', {
        name: result.releaseName || result.language,
      }));
      // A menu opened during the download still lists the tracks before it.
      this.options.onChanged?.();
    } catch (e) {
      if (seq !== this.searchSeq || this.options.getVod() !== vod) return;
      log.warn('online subtitle download failed:', e);
      overlay?.showStatus(t('subtitle.downloadFailed'), true);
    }
  }

  private async restoreOnlineSubtitle(vod: VodPlayback): Promise<void> {
    const pick = StorageService.getPickedOnlineSub(vod.accountId, vod.kind, vod.itemId);
    if (!pick || this.options.getVod() !== vod) return;
    const cacheKey = `${pick.providerId}:${pick.id}`;
    let text = await getCachedSubtitle(cacheKey);
    if (this.options.getVod() !== vod) return;
    if (text == null) {
      try {
        const download = await subtitleSearchService.download({
          providerId: pick.providerId,
          id: pick.id,
          language: pick.lang,
          releaseName: pick.name,
          fileName: pick.name,
          format: pick.format,
          hearingImpaired: false,
          downloads: 0,
        });
        if (this.options.getVod() !== vod) return;
        text = download.text;
        void setCachedSubtitle(cacheKey, text);
      } catch (e) {
        log.warn('restore online subtitle failed:', e);
        return;
      }
    }
    const subtitle = {
      id: cacheKey,
      name: pick.name,
      lang: pick.lang,
      url: '',
      text,
    };
    if (pick.format === 'ass' || pick.format === 'ssa') {
      this.vodAssSidecars.push(subtitle);
    } else {
      const video = this.options.getVideoElement();
      if (video) {
        this.vodTextSidecars.push(subtitle);
        this.vodSubs.addOnline(video, subtitle);
      }
    }
    this.applyNativeSubtitleSelection();
    this.options.onChanged?.();
  }

  /**
   * Normalized audio renditions of the active stream — from hls.js in the desktop
   * preview, or the native `HTMLMediaElement.audioTracks` on webOS (whose alternate
   * tracks come back empty-named, so real labels are overlaid from the parsed
   * manifest — see the manifest handling in PlayerPipeline).
   */
  private audioOptions(): AudioOption[] {
    if (this.pipeline.isMseActive()) return this.pipeline.mseAudioOptions();
    if (this.pipeline.isLunaActive()) return this.lunaAudioOptions().options;
    const list = this.options.getVideoElement()?.audioTracks;
    if (!list) return [];
    const options = mergeManifestNames(nativeAudioOptions(list), this.manifestAudio);
    if (this.attachedVod && vodInspectionMode(this.attachedVod.url) === 'mp4' && this.audioOrderMatches(options)) {
      for (const option of options) {
        if (!option.lang) option.lang = this.embeddedAudio[option.index].language;
      }
    }
    return options;
  }

  // Picker-facing options. When webOS collapses same-language renditions (the
  // native list is shorter than the manifest), surface every manifest rendition
  // but mark the hidden ones unavailable — the TV can't switch to them, so the
  // picker grays them rather than pretending. `available` assumes the manifest
  // lists the native-exposed renditions first (default / first-per-language).
  private displayAudioOptions(): Array<AudioOption & { available: boolean }> {
    const options = this.audioOptions();
    if (this.manifestAudio.length > options.length && !this.pipeline.isLunaActive()) {
      return this.manifestAudio.map((manifest, index) => ({
        index,
        name: manifest.name,
        lang: manifest.lang,
        isDefault: manifest.isDefault,
        // Mark the playing native track, not the manifest DEFAULT flag — a
        // non-conformant playlist can carry >1 DEFAULT=YES (collapsed alternates),
        // which would otherwise check several rows at once.
        active: index < options.length ? options[index].active : false,
        available: index < options.length,
      }));
    }
    return options.map(option => ({ ...option, available: true }));
  }

  /** Audio tracks for the picker. Labels prefer name, then language, then a position. */
  getAudioTracks(): AudioTrackOption[] {
    const options = this.displayAudioOptions();
    return options.map(option => ({
      index: option.index,
      label: this.audioOptionLabel(option, options),
      active: option.active,
      available: option.available,
    }));
  }

  /** Switch the active audio track and remember it for this channel. No-op for a
   *  grayed (unavailable) track — webOS can't switch to a collapsed rendition. */
  selectAudioTrack(index: number): void {
    const option = this.displayAudioOptions().find(item => item.index === index);
    if (!option || !option.available) return;
    if (this.pipeline.isLunaActive()) {
      this.switchLunaAudio(option);
      return;
    }
    if (this.pipeline.isMseActive()) {
      if (!this.pipeline.setMseAudioTrack(index)) return;
    } else {
      const list = this.options.getVideoElement()?.audioTracks;
      if (!list || index < 0 || index >= list.length) return;
      if (this.attachedVod) this.manualVodAudio = list[index];
      for (let i = 0; i < list.length; i++) list[i].enabled = (i === index);
    }
    this.rememberAudio(option);
    this.refreshAutoSubtitle();
    showToast(t('player.switchingAudio', { name: audioLabel(option) }));
  }

  // Luna names only what the manifest pairs one-to-one; otherwise a language
  // (as an endonym) or, when two unnamed tracks share it, a position.
  private audioOptionLabel(option: AudioOption, options: readonly AudioOption[]): string {
    if (!this.pipeline.isLunaActive() || option.name || !option.lang) return audioLabel(option);
    const key = languageKey(option.lang);
    const shared = options.some(other => other.index !== option.index && !other.name
      && (key ? languageKey(other.lang) === key : other.lang === option.lang));
    return shared ? audioLabel({ ...option, lang: '' }) : languageName(option.lang);
  }

  lunaAtmos(): boolean {
    if (!this.manifestAudio.some(track => track.atmos)) return false;
    const tracks = this.pipeline.lunaAudioTracks();
    const { renditions } = mapLunaAudio(tracks, this.manifestAudio);
    if (!renditions) return false;
    const selected = tracks.filter(track => track.selected);
    if (selected.length !== 1 || !renditions[selected[0].index]?.atmos) return false;
    // Order alone can label a picker row, but cannot distinguish JOC from
    // ordinary audio among renditions with the same (or missing) language.
    const key = audioLanguageKey(selected[0].language);
    return renditions.every(track => track.atmos || (!!key && audioLanguageKey(track.lang) !== key));
  }

  private lunaAudioOptions(): { options: AudioOption[]; naming: string } {
    const tracks = this.pipeline.lunaAudioTracks();
    const { renditions, naming } = mapLunaAudio(tracks, this.manifestAudio);
    const options = tracks.map(track => {
      const rendition = renditions?.[track.index];
      return {
        index: track.index,
        name: rendition?.name ?? '',
        lang: rendition?.lang || track.language,
        // UMS's pick stands in for the manifest DEFAULT, as on the native path.
        isDefault: track.selected,
        active: track.selected,
      };
    });
    return { options, naming };
  }

  // The saved pick is matched once UMS lists the audio and the manifest has
  // settled (its names may be what the pick saved), once per load.
  applyLunaAudioSelection(): void {
    if (!this.pipeline.isLunaActive() || this.lunaAudioReported || !this.manifestSettled) return;
    const { options, naming } = this.lunaAudioOptions();
    if (options.length < 2) return;
    this.lunaAudioReported = true;
    const pref = StorageService.getAudioPref(this.preferenceKey());
    // UMS may list ISO 639-2 codes where the pick saved a 2-letter one.
    const keyed = options.map(option => ({ ...option, lang: audioLanguageKey(option.lang) }));
    // Names paired by position are display-only: a wrong guess must not switch.
    const paired = naming !== 'order';
    const keyedPref = pref && paired ? { name: pref.name, lang: audioLanguageKey(pref.lang) } : null;
    const index = chooseAudioIndex(keyed, keyedPref);
    const matched = isPrefMatch(keyed.find(option => option.index === index), keyedPref);
    const pick = !pref ? 'none' : !paired ? 'unpaired' : matched ? 'saved' : 'missed';
    this.logAudioChoice('luna', options, pref, index);
    log.info('Luna audio tracks', 'event=audio.luna.tracks', this.options.playbackLabel(),
      `count=${String(options.length)}`, `manifest=${String(this.manifestAudio.length)}`,
      `naming=${naming}`, `pick=${pick}`, `index=${String(index)}`);
    const option = options.find(item => item.index === index);
    if (!matched || !option || option.active || this.lunaAudioPicked) return;
    this.switchLunaAudio(option, false);
  }

  // The menu reads UMS's selection, so a refused switch leaves the old track checked.
  private switchLunaAudio(option: AudioOption, user = true): void {
    const seq = ++this.lunaAudioSeq;
    if (user) {
      this.lunaAudioPicked = true;
      showToast(t('player.switchingAudio', {
        name: this.audioOptionLabel(option, this.lunaAudioOptions().options),
      }));
    }
    void this.pipeline.selectLunaAudio(option.index).then(ok => {
      if (ok && user && seq === this.lunaAudioSeq) this.rememberAudio(option);
    });
  }

  private rememberAudio(option: AudioOption): void {
    const key = this.preferenceKey();
    if (key) StorageService.setAudioPref(key, { name: option.name, lang: option.lang });
    log.info('audio: user picked', option.index, audioLabel(option),
      key ? '— saved to storage' : '(no channel key, not saved)');
  }

  // Report the storage read and the resolved track on every tune-in — even when
  // no switch is needed (the chosen track is already active) — so the default
  // pick and the pref lookup are both visible in the log.
  private logAudioChoice(
    path: string,
    options: AudioOption[],
    pref: AudioPref | null,
    index: number,
  ): void {
    const option = options.find(item => item.index === index);
    const label = option
      ? audioLabel(option)
      : t('player.audioFallback', { number: index + 1 });
    log.info(`audio: ${path} | tracks:`, options.length,
      '| storage pref:', pref ? (pref.name || pref.lang || '(unnamed)') : 'none',
      '| using:', index, label,
      isPrefMatch(option, pref) ? '(saved pref)' : '(stream default)');
  }

  // Re-apply the remembered choice on tune-in; with no saved pick the stream
  // default stands. hls.js drives its own rendition, so the two paths are split.
  applyHlsAudioSelection(): void {
    if (!this.pipeline.isMseActive()) return;
    const options = this.audioOptions();
    if (options.length < 2) return;
    const pref = StorageService.getAudioPref(this.preferenceKey());
    const index = chooseAudioIndex(options, pref);
    this.logAudioChoice('hls', options, pref, index);
    if (index >= 0) this.pipeline.setMseAudioTrack(index);
  }

  applyNativeAudioSelection(): void {
    if (this.pipeline.isMseActive()) return; // hls.js owns the rendition; videoEl exposes only the active one
    if (this.pipeline.isLunaActive()) return; // the element holds only the placeholder clip
    this.restoreNativeAudio();
    // An already enabled track can arrive without a change event.
    this.refreshAutoSubtitle();
  }

  private restoreNativeAudio(): void {
    const list = this.options.getVideoElement()?.audioTracks;
    if (!list || list.length < 2) return;
    if (this.manualVodAudio?.enabled && Array.prototype.indexOf.call(list, this.manualVodAudio) >= 0) return;
    const options = this.audioOptions();
    const pref = StorageService.getAudioPref(this.preferenceKey());
    const index = chooseAudioIndex(options, pref);
    this.logAudioChoice('native', options, pref, index);
    if (index < 0 || list[index].enabled) return; // already active — don't disturb playback
    for (let i = 0; i < list.length; i++) list[i].enabled = (i === index);
  }

  /**
   * Normalized subtitle renditions of the active stream — from hls.js in the
   * desktop preview, or the native `HTMLMediaElement.textTracks` on webOS (whose
   * tracks can come back empty-named, so real labels are overlaid from the parsed
   * manifest — see the manifest handling in PlayerPipeline).
   */
  private subtitleOptions(): SubtitleOption[] {
    if (this.pipeline.isMseActive()) return this.pipeline.mseSubtitleOptions();
    // VOD: keep in-container tracks native. Sidecars are synthetic picker
    // options because their reusable addTextTrack renderer must stay hidden.
    if (this.options.getVod()) {
      const list = this.options.getVideoElement()?.textTracks;
      const native = list
        ? nativeSubtitleOptions(list)
          .filter(option => !this.ownsTextTrack(list[option.index]))
        : [];
      const sidecars = this.besideSources('text', this.vodTextSidecars.map((sidecar, index) => ({
        index: VOD_SUBTITLE_BASE + index,
        name: sidecarName(sidecar),
        lang: sidecar.lang,
        isDefault: false,
        isForced: !!sidecar.forced,
        active: this.vodSubs.activeIndex === index,
      })));
      const ass = this.besideSources('ass', this.vodAssSidecars.map((sidecar, index) => ({
        index: ASS_SUBTITLE_BASE + index,
        name: sidecar.name,
        lang: sidecar.lang,
        isDefault: false,
        isForced: false,
        active: this.activeAssIndex === index,
      })).filter(option => !this.assUnreadable.has(this.assSources.get(option.index - ASS_SUBTITLE_BASE) ?? -1)));
      if (!this.embeddedSubtitles || !native.length) return native.concat(sidecars, ass);
      // Pair one-to-one. Native tracks lack forced metadata, and a language
      // alone cannot distinguish different editions of the same subtitle.
      const unmatched = native.slice();
      const distinct = sidecars.filter(option => {
        if (option.isForced || !option.lang || !unmatched.length) return true;
        const source = this.vodSubs.progressiveOf(option.index - VOD_SUBTITLE_BASE);
        const embedded = source && (this.embedded?.tracks.find(cues => cues === source)
          ?? this.observed?.tracks.find(cues => cues === source));
        if (!embedded) return true;
        const name = embedded.track.name.trim().toLowerCase();
        const match = unmatched.findIndex(track => track.name.trim().toLowerCase() === name
          && subtitleTrackLanguage(track.lang) === option.lang);
        if (match < 0) return true;
        const [duplicate] = unmatched.splice(match, 1);
        // Don't interrupt playback when a native duplicate arrives late.
        if (option.active) native.splice(native.indexOf(duplicate), 1);
        else {
          duplicate.menuIndex = option.index;
          if (!name) duplicate.matchName = option.name;
        }
        return option.active;
      });
      return native.concat(distinct, ass);
    }
    // webOS native live/catch-up: in-manifest WebVTT is self-rendered (not surfaced
    // as switchable textTracks), so the choices are the parsed master renditions and
    // the active one is what we self-render.
    const options = manifestSubtitleOptions(this.manifestSubtitles, this.selfRenderIndex);
    const native = options.filter(option =>
      this.manifestSubtitles[option.index]?.dash?.kind === 'native');
    // The firmware compositor draws only the first native AdaptationSet,
    // whatever its role, so that is the one the menu can truthfully name.
    return options.filter(option =>
      this.manifestSubtitles[option.index]?.dash?.kind !== 'native'
      || option.index === native[0]?.index);
  }

  // Each displayed rendition has a distinct control path. Native DASH exposes
  // one compositor toggle because setSubtitleEnable cannot select a rendition.
  private displaySubtitleOptions(): Array<SubtitleOption & { available: boolean }> {
    return this.subtitleOptions().map(option => ({
      ...option,
      available: !this.unavailableSubs.has(option.index),
    }));
  }

  /** Subtitle tracks for the picker (the menu prepends its own "Off" row). On the
   *  webOS native path a single "Closed Captions" toggle is appended when the
   *  manifest declares in-band CEA-608/708 — drawn by the native compositor. */
  getSubtitleTracks(): SubtitleTrackOption[] {
    const tracks: SubtitleTrackOption[] = this.displaySubtitleOptions().map(option => {
      const aiSource = this.translationSource(option.index);
      return {
        index: option.index,
        menuIndex: option.menuIndex,
        label: subtitleLabel(option),
        active: option.active,
        available: option.available,
        detail: this.translationDetail(option.index),
        aiSource,
        aiCode: aiSource === undefined ? undefined : targetCode(option.lang),
      };
    });
    if (this.ccAvailable()) {
      tracks.push({
        index: CC_SUBTITLE_INDEX,
        label: closedCaptionLabel(this.manifestClosedCaptions),
        // A pick re-renders the menu before setSubtitleEnable answers.
        active: (this.ccPending ?? this.ccEnabled) && this.selfRenderIndex < 0,
        available: true,
      });
    }
    return tracks;
  }

  // In-band CC is offered only on webOS (setSubtitleEnable is a Luna verb),
  // native or Luna playback, and only when the master advertises CLOSED-CAPTIONS.
  private ccAvailable(): boolean {
    return isWebOS() && this.manifestClosedCaptions.length > 0;
  }

  /** Switch the active subtitle (index -1 = off, -2 = in-band CC) and remember it
   *  for this channel. No-op for a grayed (unavailable) track the platform didn't
   *  expose. CC and the other subtitle paths are mutually exclusive. */
  selectSubtitleTrack(index: number, announce = true): void {
    if (index === CC_SUBTITLE_INDEX) {
      this.ccRefusedMediaId = '';
      this.subs.stop(); // self-render and the native compositor can't both draw
      this.dashSubs.stop();
      this.selfRenderIndex = -1;
      this.setNativeCC(true);
      this.rememberSubtitle({ off: false, cc: true, name: '', lang: '' });
      showToast(t('player.subtitlesTrack', {
        name: closedCaptionLabel(this.manifestClosedCaptions),
      }));
      return;
    }
    if (index === -1) {
      this.ccRefusedMediaId = '';
      this.setNativeCC(false);
      this.applySubtitleChoice(-1);
      this.rememberSubtitle({ off: true, name: '', lang: '' });
      showToast(t('player.subtitlesOff'));
      return;
    }
    const option = this.displaySubtitleOptions().find(item => item.index === index);
    if (!option || !option.available) return;
    this.ccRefusedMediaId = '';
    this.setNativeCC(false);
    this.subtitlePick = 'user';
    if (option.active) this.streamingTranslations.get(index)?.retrySkipped();
    this.applySubtitleChoice(index);
    const at = this.sidecarEntry(index);
    const source = at ? this.sourceOf(at.kind, at.entry) : -1;
    if (at && source >= 0) {
      const sidecar = this.sidecarsOf(at.kind)[source];
      const forced = sidecar.forced ? { forced: true } : {};
      this.rememberSubtitle({
        off: false, name: this.optionName(at.kind, sidecar), lang: sidecar.lang, translateTo: option.lang,
        translationSourceId: this.translationSourceId(at.kind, source), ...forced,
      });
    } else {
      const forced = option.isForced ? { forced: true } : {};
      this.rememberSubtitle({ off: false, name: option.name, lang: option.lang, ...forced }, index);
    }
    if (announce) showToast(t('player.subtitlesTrack', { name: subtitleLabel(option) }));
  }

  // Toggle the native caption compositor (CEA-608/708, IMSC/stpp and wvtt) via Luna. Only
  // fires on a real state change of the current pipeline, and needs its mediaId — the
  // native element's once decoding starts, or on Luna playback the Luna pipeline's own
  // (the element's is the placeholder's). selectTrack is deliberately avoided:
  // it decode-freezes the video, so this is enable/disable only.
  private setNativeCC(enable: boolean): void {
    if (!isWebOS()) return;
    const luna = this.pipeline.isLunaActive();
    const mediaId = luna
      ? this.pipeline.lunaMediaId()
      : (this.options.getVideoElement() as (HTMLVideoElement & { mediaId?: string }) | null)?.mediaId;
    if (!mediaId) {
      if (enable) log.warn('CC: no mediaId yet — will retry on track/metadata events');
      return;
    }
    if (mediaId !== this.ccMediaId) {
      // A new pipeline starts with captions off; answers for the old one are stale.
      this.ccMediaId = mediaId;
      this.ccEnabled = false;
      this.ccPending = null;
      this.ccRequestSeq++;
    }
    if (this.ccPending === enable || (this.ccPending === null && enable === this.ccEnabled)) return;
    if (enable && mediaId === this.ccRefusedMediaId) return;
    if (!isLunaAvailable()) return;
    const requestSeq = ++this.ccRequestSeq;
    this.ccPending = enable;
    lunaRequest('luna://com.webos.media', {
      method: 'setSubtitleEnable',
      parameters: { mediaId, enable },
      onSuccess: () => {
        if (requestSeq !== this.ccRequestSeq) return;
        this.ccEnabled = enable;
        this.ccPending = null;
        log.info('CC: setSubtitleEnable', enable, 'ok');
      },
      onFailure: (error) => {
        if (requestSeq !== this.ccRequestSeq) return;
        this.ccPending = null;
        log.warn('CC: setSubtitleEnable failed:', JSON.stringify(error));
        if (luna) {
          log.warn('Luna subtitle compositor refused', 'event=subtitles.luna.compositor.failed',
            this.options.playbackLabel(), `enable=${String(enable)}`,
            `code=${String(typeof error.errorCode === 'number' ? error.errorCode : -1)}`);
          if (enable) {
            // Every buffering cycle replays `playing`; don't re-ask this pipeline.
            this.ccRefusedMediaId = mediaId;
            if (this.manifestSubtitles[this.selfRenderIndex]?.dash?.kind === 'native') {
              this.unavailableSubs.add(this.selfRenderIndex);
              this.selfRenderIndex = -1;
            }
          }
        }
        this.options.onChanged?.();
      },
    });
  }

  private disableNativeSubtitles(list: TextTrackList | undefined, keep?: TextTrack | null): void {
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      const track = list[i];
      if (this.ownsTextTrack(track)) continue;
      if (track.kind === 'subtitles' || track.kind === 'captions') track.mode = track === keep ? 'showing' : 'disabled';
    }
  }

  // Route a subtitle pick to the active engine (index -1 = off). stpp and wvtt
  // use the native compositor; the webOS native path self-renders the chosen WebVTT
  // rendition. selectTrack is never used — it decode-freezes the video on webOS.
  private applySubtitleChoice(index: number): void {
    this.applySubtitleChoiceRaw(index);
    this.applySubtitleOffset();
  }

  private applySubtitleChoiceRaw(index: number): void {
    if (this.pipeline.isMseActive()) {
      this.pipeline.setMseSubtitleTrack(index);
      return;
    }
    // VOD has three mutually exclusive paths: reusable SRT/WebVTT TextTrack,
    // ASS overlay, or native in-container track.
    if (this.options.getVod()) {
      const shownEntry = index >= VOD_SUBTITLE_BASE ? index - VOD_SUBTITLE_BASE : -1;
      // A translation stops when its subtitle is switched away; picking it again resumes.
      this.translations.forEach((job, shown) => { if (shown !== index) job.stop(); });
      const assEntry = index >= ASS_SUBTITLE_BASE && index < VOD_SUBTITLE_BASE ? index - ASS_SUBTITLE_BASE : -1;
      const assSource = assEntry >= 0 ? this.assSources.get(assEntry) ?? assEntry : -1;
      if (this.assParsed && this.assParsed.source !== assSource) this.assParsed = null;
      const list = this.options.getVideoElement()?.textTracks;
      if (index >= VOD_SUBTITLE_BASE) {
        this.disableNativeSubtitles(list);
        this.activeAssIndex = -1;
        if (this.vodSubs.activeIndex !== shownEntry) this.assSubs.hide();
        void this.vodSubs.show(shownEntry);
        void this.runTranslation(index);
        return;
      }
      if (index >= ASS_SUBTITLE_BASE) {
        this.vodSubs.hide();
        this.disableNativeSubtitles(list);
        const entry = index - ASS_SUBTITLE_BASE;
        // A repeated pick (each addtrack re-applies the saved one) would rebuild assjs for nothing.
        if (this.activeAssIndex === entry && this.assSubs.isShowing(entry)) {
          // A stopped translation picked again still resumes.
          if (this.assSources.has(entry)) void this.runTranslation(index);
          return;
        }
        const sidecar = this.vodAssSidecars[entry];
        this.activeAssIndex = sidecar ? entry : -1;
        if (!sidecar) return;
        if (this.assSources.has(entry)) void this.showAssTranslation(entry);
        else {
          void this.assSubs.show(entry);
          this.checkAssReadable(entry);
        }
        return;
      }
      this.vodSubs.hide();
      this.activeAssIndex = -1;
      this.assSubs.hide();
      if (!list) return;
      for (let i = 0; i < list.length; i++) {
        const track = list[i];
        if (track.kind !== 'subtitles' && track.kind !== 'captions') continue;
        track.mode = i === index ? 'showing' : 'disabled';
      }
      return;
    }
    const manifest = index >= 0 ? this.manifestSubtitles[index] : undefined;
    const video = this.options.getVideoElement();
    if (!manifest || !video || !this.masterUrl) {
      this.subs.stop();
      this.dashSubs.stop();
      this.setNativeCC(false);
      this.selfRenderIndex = -1;
      return;
    }
    this.selfRenderIndex = index;
    const want = {
      name: manifest.name,
      lang: manifest.lang,
    };
    if (manifest.dash?.kind === 'native') {
      this.subs.stop();
      this.dashSubs.stop();
      this.setNativeCC(true);
    } else if (manifest.dash?.kind === 'webvtt') {
      this.subs.stop();
      this.setNativeCC(false);
      const clock = this.pipeline.lunaClock();
      if (clock) {
        log.info('Luna subtitles self-rendered', 'event=subtitles.luna.start',
          this.options.playbackLabel(), `index=${String(index)}`,
          `count=${String(this.manifestSubtitles.length)}`, `pick=${this.subtitlePick}`, 'format=dash');
      }
      // Every reason DASH reports is permanent.
      const onUnavailable = clock || this.masterText !== undefined
        ? (reason: string) => this.lunaSubsUnavailable(index, reason, true)
        : undefined;
      void this.dashSubs.start(video, this.masterUrl, want, clock ?? undefined, this.masterText, onUnavailable);
    } else {
      this.dashSubs.stop();
      this.setNativeCC(false);
      const luna = this.lunaSubtitleOptions(index);
      if (luna) {
        log.info('Luna subtitles self-rendered', 'event=subtitles.luna.start',
          this.options.playbackLabel(), `index=${String(index)}`,
          `count=${String(this.manifestSubtitles.length)}`, `pick=${this.subtitlePick}`, 'format=hls');
        luna.masterText = this.masterText;
        void this.subs.start(video, this.masterUrl, want, luna);
      } else {
        void this.subs.start(video, this.masterUrl, want, { masterText: this.masterText });
      }
    }
  }

  // Luna plays behind a placeholder element, so cues follow Luna's clock, and
  // a failed header-less subtitle fetch stays silent. A rendition that can
  // never render moves the checkmark to Off without touching the saved pick.
  private lunaSubtitleOptions(index: number): HlsSubtitlesOptions | null {
    const clock = this.pipeline.lunaClock();
    if (!clock) return null;
    return {
      clock,
      onAnchor: (src, holdBackS) => {
        log.info('Luna subtitles anchored', 'event=subtitles.luna.anchor',
          this.options.playbackLabel(), `src=${src}`, `holdBackS=${String(holdBackS)}`);
      },
      onClockWait: waitedMs => {
        log.warn('Luna subtitles wait for the playback clock', 'event=subtitles.luna.clock.waiting',
          this.options.playbackLabel(), `waitedMs=${String(waitedMs)}`);
      },
      onUnavailable: reason => this.lunaSubsUnavailable(index, reason, isPermanentSubtitleFailure(reason)),
    };
  }

  private lunaSubsUnavailable(index: number, reason: string, permanent: boolean): void {
    const label = this.options.playbackLabel();
    // A service-read MPD also reaches the element after a Luna fallback;
    // only Luna playback logs its failures.
    const luna = this.pipeline.lunaClock() !== null;
    if (luna && (this.lunaSubsReported === 'none' || (permanent && this.lunaSubsReported === 'transient'))) {
      this.lunaSubsReported = permanent ? 'permanent' : 'transient';
      log.info('Subtitles unavailable on Luna playback', 'event=subtitles.luna.unavailable',
        label, 'stage=render', `reason=${reason}`);
    }
    if (!permanent || this.selfRenderIndex !== index) return;
    this.unavailableSubs.add(index);
    this.selfRenderIndex = -1;
    this.subs.stop();
    this.dashSubs.stop();
    if (luna) {
      log.info('Luna subtitle selection reset to Off', 'event=subtitles.luna.reset',
        label, `index=${String(index)}`, `reason=${reason}`);
    }
    this.options.onChanged?.();
  }

  /** Playback changed path mid-load; the next manifest restarts the remembered pick. */
  stopSelfRender(): void {
    this.unavailableSubs.clear();
    // The old pipeline's caption answers are stale; the new path starts off.
    this.ccRequestSeq++;
    this.ccPending = null;
    this.ccEnabled = false;
    this.ccMediaId = '';
    if (this.selfRenderIndex < 0 && !this.subs.active && !this.dashSubs.active) return;
    this.subs.stop();
    this.dashSubs.stop();
    this.selfRenderIndex = -1;
    log.info('Self-rendered subtitles stopped', 'event=subtitles.self_render.stopped',
      this.options.playbackLabel(), 'reason=path_change');
  }

  // Spec-correct tune-in default for self-rendered WebVTT: subtitles stay off
  // unless a rendition is FORCED, or the user saved a pick for this channel.
  // DEFAULT=YES does not auto-enable — per HLS it only marks the preferred
  // rendition once subtitles are on. A saved CC pick is applied separately.
  private applySelfRenderSelection(): void {
    if (this.pipeline.isMseActive()) return;
    const pref = StorageService.getSubtitlePref(this.preferenceKey());
    this.loadSubtitleOffset();
    if (pref?.cc) {
      this.applySubtitleChoice(-1);
      return;
    } // CC path owns it
    const options = this.subtitleOptions();
    const index = chooseSubtitleIndex(options, pref);
    this.logSubtitleChoice('self-render', options, pref, index);
    this.subtitlePick = pref && !pref.off ? 'saved' : 'forced';
    this.applySubtitleChoice(index);
  }

  private rememberSubtitle(pref: SubtitlePref, index = -1): void {
    if (this.options.getVod()) {
      this.manualVodTrack = index >= 0 && index < ASS_SUBTITLE_BASE
        ? this.options.getVideoElement()?.textTracks?.[index] ?? null : null;
    }
    const key = this.preferenceKey();
    if (key) StorageService.setSubtitlePref(key, pref);
    if (this.attachedVod) {
      const active = this.vodSubs.activeIndex >= 0 ? VOD_SUBTITLE_BASE + this.vodSubs.activeIndex
        : this.activeAssIndex >= 0 ? ASS_SUBTITLE_BASE + this.activeAssIndex : index;
      this.logVodChoice(pref.off ? -1 : active, 'manual');
      return;
    }
    log.info('subtitle: user picked',
      pref.off ? 'Off' : (pref.name || pref.lang || '(unnamed)'),
      key ? '— saved to storage' : '(no channel key, not saved)');
  }

  private logVodChoice(index: number, reason: 'manual' | 'forced' | 'no_match' | 'saved' | 'saved_off'): void {
    const at = this.sidecarEntry(index);
    const source = at ? this.sourceOf(at.kind, at.entry) : -1;
    const entry = at && source < 0 ? at.entry : source;
    const embedded = this.embeddedSubtitles && at?.kind === 'text' ? this.vodSubs.progressiveOf(entry)?.track : undefined;
    const format = embedded ? embedded.mp4Codec === 'tx3g' || embedded.mp4Codec === 'wvtt'
      ? embedded.mp4Codec : embedded.assHeader ? 'ass' : embedded.webVtt ? 'webvtt' : 'utf8'
      : index < 0 ? 'off' : at?.kind ?? 'native';
    const detail = `reason=${reason} index=${index} format=${format} embedded=${+!!embedded}`
      + ` forced=${+!!(at && this.sidecarsOf(at.kind)[entry]?.forced)} ai=${+(source >= 0)}`
      + ` offsetMs=${Math.round(this.subtitleOffsetS * 1000)}`;
    if (detail === this.lastVodChoice) return;
    this.lastVodChoice = detail;
    log.info('VOD subtitle choice', 'event=vod.subtitle.pick', this.options.playbackLabel(), detail);
  }

  private logSubtitleChoice(
    path: string,
    options: SubtitleOption[],
    pref: SubtitlePref | null,
    index: number,
  ): void {
    const option = options.find(item => item.index === index);
    const label = index < 0
      ? t('common.off')
      : option
        ? subtitleLabel(option)
        : t('player.subtitleFallback', { number: index + 1 });
    const source = pref?.off
      ? '(off pref)'
      : isSubtitlePrefMatch(option, pref)
        ? '(saved pref)'
        : '(stream default)';
    log.info(`subtitle: ${path} | tracks:`, options.length,
      '| storage pref:',
      pref ? (pref.off ? 'off' : (pref.name || pref.lang || '(unnamed)')) : 'none',
      '| using:', index, label, source);
  }

  // Re-apply the remembered choice on tune-in. With no saved pick subtitles stay
  // off unless the stream marks one forced. hls.js drives its own rendition, so
  // the two paths are split like audio.
  applyHlsSubtitleSelection(): void {
    if (!this.pipeline.isMseActive()) return;
    const options = this.subtitleOptions();
    if (!options.length) return;
    const pref = StorageService.getSubtitlePref(this.preferenceKey());
    const index = chooseSubtitleIndex(options, pref);
    this.logSubtitleChoice('hls', options, pref, index);
    this.pipeline.setMseSubtitleTrack(index);
    this.loadSubtitleOffset();
  }

  // Re-apply a remembered subtitle choice on the native path once the pipeline/
  // manifest confirms tracks exist (fires on loadedmetadata, an addtrack event,
  // and after the manifest parse). VOD picks from the in-container textTracks;
  // live/catch-up WebVTT is handled by applySelfRenderSelection, CC below.
  applyNativeSubtitleSelection(): void {
    if (this.pipeline.isMseActive()) return; // hls.js owns the rendition and its native text tracks
    const pref = StorageService.getSubtitlePref(this.preferenceKey());
    if (this.options.getVod()) {
      if (this.manualVodTrack !== undefined) {
        this.disableNativeSubtitles(this.options.getVideoElement()?.textTracks, this.manualVodTrack);
        return;
      }
      const active = this.vodSubs.activeIndex >= 0 ? VOD_SUBTITLE_BASE + this.vodSubs.activeIndex
        : this.activeAssIndex >= 0 ? ASS_SUBTITLE_BASE + this.activeAssIndex : -1;
      if (active >= 0) {
        this.disableNativeSubtitles(this.options.getVideoElement()?.textTracks);
        const sidecar = this.sidecarEntry(active);
        if (!pref || pref.off || (pref.translateTo && sidecar && this.sourceOf(sidecar.kind, sidecar.entry) >= 0)) return;
      }
      const options = this.subtitleOptions();
      if (!options.length) return;
      const source = this.savedTranslationSource(options, pref);
      const pick = source?.index ?? chooseSubtitleIndex(options, pref, this.audioLanguage());
      if (active >= 0 && !source) {
        // A late arrival must beat the provisional match, not just tie it.
        if (pick === active) return;
        const candidate = options.find(o => o.index === pick);
        const current = options.find(o => o.index === active);
        if (!candidate || !current || !isSubtitlePrefMatch(candidate, pref)
          || chooseSubtitleIndex([current, candidate], pref) !== pick) return;
      }
      const index = source ? this.restoreTranslation(source, pref) : pick;
      this.applySubtitleChoice(index);
      this.loadSubtitleOffset();
      this.logVodChoice(index, pref?.off ? 'saved_off' : index < 0 ? 'no_match'
        : isSubtitlePrefMatch(options.find(option => option.index === pick), pref) ? 'saved' : 'forced');
      return;
    }
    if (this.ccAvailable() && pref?.cc) {
      this.subs.stop(); // self-render and the native compositor can't both draw
      this.dashSubs.stop();
      this.selfRenderIndex = -1;
      this.setNativeCC(true);
      return;
    }
    const selected = this.manifestSubtitles[this.selfRenderIndex];
    if (selected?.dash?.kind === 'native') this.setNativeCC(true);
  }

  reapplyNativeSubtitleCompositor(): void {
    if (this.pipeline.isMseActive() || this.options.getVod()) return;
    const pref = StorageService.getSubtitlePref(this.preferenceKey());
    const selected = this.manifestSubtitles[this.selfRenderIndex];
    if ((this.ccAvailable() && pref?.cc) || selected?.dash?.kind === 'native') {
      this.setNativeCC(true);
    }
  }

  private preferenceKey(): string {
    return playbackPreferenceKey(this.options.getChannel(), this.options.getVod());
  }
}
