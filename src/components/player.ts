import type { PlayingSummary } from '../services/companion/companion-state';
import type {
  Action,
  AudioTrackOption,
  CatchupInfo,
  Channel,
  ChannelScope,
  LivePlaybackSnapshot,
  LivePlaybackStatus,
  NumberEvent,
  Programme,
  SubtitleTrackOption,
  TranslationLanguageOption,
  VodPlayback,
  XtreamCatchupSource,
} from '../types';
import {
  formatXtreamCatchupStart,
  xtreamCatchupSources as buildXtreamCatchupSources,
  xtreamCredentialsFromLiveUrl,
} from '../utils/xtream-url';
import { buildCatchupUrl, catchupPlan, catchupStartsOver, expandLiveUrl, hasCatchup } from '../utils/catchup-url';
import { show, hide } from '../utils/dom';
import {
  channelExactStreamIdentity,
  channelExactStreamKey,
  channelHttpHeaders,
  channelKey,
  channelStreamIdentity,
  aspectPreferenceKey,
  channelStreamKey,
} from '../utils/channel';
import { dvrState, type DvrWindow } from '../utils/dvr';
import { scrubStep } from '../utils/seek-scrub';
import { SeekPreview } from '../services/seek-preview';
import { PlaylistService } from '../services/playlist-service';
import { connectionLimit } from '../services/connection-limits';
import { connectionPolicy } from '../../shared/connection-policy';
import {
  ParentalControlService,
  liveParentalRequest,
  parentalTargetKey,
} from '../services/parental-control';
import { EpgService } from '../services/epg-service';
import { startOverCatchup, startOverProgramme } from '../services/start-over';
import { XtreamArchiveService } from '../services/xtream-archive';
import { StorageService, type UpNextTiming } from '../services/storage-service';
import type { AspectRatio } from '../services/aspect-ratio';
import { PlayerAspect } from './player-aspect';
import { CatchupSession } from './catchup-session';
import { replayProgramme, type CatchupProgramme } from '../utils/catchup-progress';
import { LiveAudio } from './live-audio';
import { LiveDvrClock, liveStartTarget, oldestDvrTarget } from './live-dvr-clock';
import {
  advanceSeriesResume,
  EpisodeSkip,
  finishVod,
  nextQueuedItem,
  playbackQueue,
  queuedItemConcealed,
  sameParentalItem,
  skippedEpisode,
  UpNextCountdown,
  upNextPlayback,
} from './vod-queue';
import { qualityRule, tierIndex, type QualityOverride, type QualityTier } from '../utils/video-quality';
import type { QualityMenuState } from './player-menu';
import { CONFIG } from '../config';
import { StallWatchdog, type StallProbe, type StallRecovery } from '../utils/stall-watchdog';
import { StartupWatchdog, type StartupFailure, type StartupProbe } from '../utils/startup-watchdog';
import { resolutionBadge } from '../utils/resolution';
import { hdrLabel, frameRateLabel, pickVariant, nativeAtmos, codecName, surroundLabel, audioSummary, subtitleSummary, type StreamVariant } from '../utils/stream-info';
import type { MediaInfo } from '../../shared/media-info';
import { extFromUrl, diagnosticStreamUrl, isMovieFileUrl, streamUrlMime, vodInspectionMode } from '../utils/url';
import { isWebOS } from '../utils/platform';
import { VodReconnect, type VodOutage } from './vod-reconnect';
import { reconnectDelayMs } from './reconnect-backoff';
import { Focus } from '../navigation/focus-scope';
import { KeyHandler } from '../navigation/key-handler';
import { probeMedia, type ProbedMedia } from '../services/media-probe';
import { ChannelHealthService } from '../services/channel-health';
import { createLogger } from '../utils/logger';
import { t } from '../i18n';
import { showToast } from './toast';
import { PlayerPipeline, type PipelineLoadOptions, type PipelineManifest, type VodProxyRoute } from './player-pipeline';
import type { Rectangle } from './player-presentation';
import {
  PlaybackRateController,
  type PlaybackRate,
  type PlaybackRateState,
} from '../services/playback-rate';
import {
  PlayerOsd,
  type PlayerOsdOptions,
  upNextCard,
  vodHeading,
  type PlayerOsdScrub,
  type PlayerOsdSnapshot,
  type PlayerOsdStreamInfo,
} from './player-osd';
import { PlayerTracks } from './player-tracks';

const log = createLogger('Player');

type LiveFailureKey = 'player.streamError' | 'player.streamErrorHeadersOff';

// A live seek window; `programme` is the program on air that a seek before
// the DVR window starts over, `aired` seconds after it began.
interface LiveSeek {
  win: DvrWindow;
  dvr: DvrWindow | null;
  edgeAt: number;
  programme: Programme | null;
  aired: number;
}

interface LunaResume {
  channel: Channel;
  position: number;
  paused: boolean;
}

// A coarse position for diagnostics, in 10 s steps.
function secondsBucket(seconds: number): string {
  return Number.isFinite(seconds) && seconds > 0 ? String(Math.floor(seconds / 10) * 10) : '0';
}

// True on the TV's webOS WebView; false in desktop preview / tests.
const STREAMING_MIMES = new Set(['application/vnd.apple.mpegurl', 'application/dash+xml']);

export class Player {
  private container: HTMLElement;
  private onBack: () => void;
  private onTvPlaybackChanged: (channelIndex: number, catchup: CatchupProgramme | null) => void;
  private canAutoRevealOsd: () => boolean;
  private onChannelHealthChanged: () => void;
  private videoEl: HTMLVideoElement | null = null;
  private pipeline: PlayerPipeline;
  private tracks: PlayerTracks;
  private playbackRate: PlaybackRateController;
  private osd: PlayerOsd;
  private currentChannel: Channel | null = null;
  // The live channel on before the latest switch to another, however briefly
  // it played; catch-up and movies between them leave both in place.
  private previousLiveKey: string | null = null;
  private lastLiveKey: string | null = null;
  private currentIndex = -1;
  private currentIndexAnchor = -1;
  // The view (group/playlist) the current channel was launched from, if any —
  // null for launches with no such view (search, reminders, resume-on-boot),
  // which keeps channel_up/channel_down on the full list exactly as before.
  private currentScope: ChannelScope | null = null;
  private catchupInfo: CatchupInfo | null = null;
  // The entry the catch-up started from: a rebind may swap currentChannel
  // for another copy of the channel under other parental groups.
  private catchupChannel: Channel | null = null;
  private vod: VodPlayback | null = null;
  private readonly upNext = new UpNextCountdown();
  private upNextTiming: UpNextTiming = 'after';
  private readonly episodeSkip = new EpisodeSkip();
  private vodTracksLatePending = false;
  private pendingResumeSecs = 0;
  private pendingSeekTarget: number | null = null;
  // Left/Right presses move this target; the seek itself is applied once the
  // presses stop (or on OK), so a long jump costs one native seek, not many.
  private scrub: {
    target: number | 'live' | { clockMs: number; dvrTime?: number };
    dir: 1 | -1;
    since: number;
  } | null = null;
  private scrubTimer: ReturnType<typeof setTimeout> | null = null;
  // The Magic Remote pointer over the seek bar previews that spot.
  private hoverFraction: number | null = null;
  private streamUrl = '';
  private previewUrl: string | null = null;
  private preview = new SeekPreview(() => this.osd.refreshProgress());
  private wasPlayingBeforeHide = false;
  private hidden = false;
  private syncOnResume = false;
  // Counts rebinds that only swapped the channel object, so a deferred play
  // can pick the copy a refresh put in its place.
  private rebinds = 0;
  private dvrPauseTick: ReturnType<typeof setInterval> | null = null;
  // Catch-up, movie-file and VOD progress checkpointing. Wall-clock time of
  // the last periodic save; every play() and playVod() resets it to
  // Date.now() so the first checkpoint fires CHECKPOINT_INTERVAL after
  // tune-in, not immediately.
  private catchupCheckpointAt = 0;
  // The VOD position the last checkpoint saved, so a pause writes nothing.
  private vodCheckpoint = -1;
  // The playing channel's URL names a movie file (see isMovieFile()).
  private movieFile = false;
  // A `.ts` channel, which may be live, becomes a movie file once the TV
  // reports a finite length: Infinity, or 0 on webOS 4, means live.
  private movieFileCandidate = false;
  private promotedTs = false;
  // This load's source is attached, so its length is not the last stream's.
  private movieFileLoadStarted = false;
  private movieFileMissLogged = false;
  // This load reported a live length. A live `.ts` whose server ends it
  // cleanly reports the length it played at its end, which is no file.
  private tsLiveReported = false;
  // A promoted `.ts` seek that missed once already; a second miss means its
  // server cannot seek (no Range), so it turns live.
  private tsSeekMissed = false;
  // Where a promoted `.ts` seek started and landed. PLEX on a server without
  // Range fires seeked at the target, then the next timeupdate snaps back to
  // where it was. `at` is 0 until playback runs after it.
  private tsSeekFrom: number | null = null;
  private tsSeekLanded: { at: number; time: number; from: number } | null = null;
  // Channels whose `.ts` could not seek stay live for the rest of the session.
  private readonly unseekableTsKeys = new Set<string>();
  // A promoted `.ts` that could not seek still plays a finite file, whose
  // ended is its end, not a lost connection.
  private demotedTs = false;
  // Each load of a live stream starts a new timeshift timeline, whose media
  // times mean nothing in another.
  private liveSession = 0;
  // That file reached its end; its element's pipeline is terminal on webOS.
  private movieEnded = false;
  // Position (seconds) saved from the video element before suspend() destroys it.
  // play() consumes this to restore the position on resume; -1 = not pending.
  private catchupSuspendPos = -1;
  private catchupSession: CatchupSession | null = null;
  // Seconds behind live a return to live seeks back to once its DVR window shows.
  private pendingLiveBehind: { behind: number; at: number } | null = null;
  // When an Xtream archive listing was last asked for, by channel.
  private archiveAskedAt = new Map<string, number>();
  private playbackGeneration = 0;
  private healthSuccessGeneration = -1;
  private healthStartedAt = 0;
  private liveHistoryGeneration = -1;
  private liveHistoryTimer: ReturnType<typeof setTimeout> | null = null;
  private errorAdvanceTimer: ReturnType<typeof setTimeout> | null = null;
  private errorRetryPending = false;
  private readonly vodRetry = new VodReconnect();
  private vodLimit: number | undefined;
  private vodProxy?: VodProxyRoute;
  private vodProxyCheck = -1;
  private vodSuspended = false;
  private vodRestartPaused = false;
  // Set while a live channel's recovery has failed: it stays until OK retries.
  private liveFailure: LiveFailureKey | null = null;
  // Manual A/V resync: true from the seek or reload until playback
  // resumes, gating the "Resyncing…" message and debouncing repeat presses.
  private resyncing = false;
  private resyncTimer: ReturnType<typeof setTimeout> | null = null;
  private manifestVariants: StreamVariant[] = []; // HLS master variants for best-effort codec readout
  private qualityTiers: QualityTier[] = [];
  // A Video quality reload keeps the stream's tiers, so the menu row stays.
  private keptQualityTiers: QualityTier[] | null = null;
  private vodInfo: MediaInfo | null = null; // container-header stream info for the active VOD (codec/fps/HDR)
  private vodProbe?: Promise<ProbedMedia | null>;
  private stallWatchdog: StallWatchdog;
  private startupWatchdog: StartupWatchdog;
  private startupPending = false;
  // A fresh element sits at media time 0, below a live DVR window, until
  // the first position inside the window or a seek.
  private liveStartPending = false;
  private proxyReopened = false;
  // A frame came from the current load, or from any load since the user's.
  private loadPlayed = false;
  private channelPlayed = false;
  // A reopened proxy session seeks back to where a finite stream was.
  private reopenResume = false;
  // The user paused the element; startup, reloads, and `play` clear it.
  private userPaused = false;
  // A catch-up of the program on air reads in clock time for as long as it
  // plays, even once that program has ended.
  private catchupClock = false;
  private lunaStallHeldLoad = -1; // one playback.luna.stall.held event per load
  // Hiding unloads Luna even when paused, unlike the element; resume reloads
  // at this position (0 for live) and pauses again once playing.
  private lunaResume: LunaResume | null = null;
  private lunaRestore: LunaResume | null = null;
  private liveSessionActive = false;
  private playbackActive = false;
  private livePreviewMode = false;
  private previewCatchup = false;
  private onPreviewProgress?: (position: number, duration: number) => void;
  private livePlaybackStatus: LivePlaybackStatus = 'loading';
  private readonly liveAudio = new LiveAudio();
  private readonly liveDvr = new LiveDvrClock();
  private readonly aspect = new PlayerAspect(
    () => this.videoEl,
    () => aspectPreferenceKey(this.currentChannel, this.vod),
  );
  constructor(
    container: HTMLElement,
    onBack: () => void,
    onTvPlaybackChanged: (channelIndex: number, catchup: CatchupProgramme | null) => void = () => {},
    canAutoRevealOsd: () => boolean = () => true,
    onChannelHealthChanged: () => void = () => {},
    private onPlaybackStateChanged: () => void = () => {},
    private canResumePlayback: () => boolean = () => true,
    private authorizeLive: (
      channel: Channel,
      action: () => void,
      preview: boolean,
      ask?: boolean,
    ) => boolean = (_channel, action) => {
      action();
      return true;
    },
    private authorizeVod: (
      item: VodPlayback,
      action: () => void,
    ) => boolean = (_item, action) => {
      action();
      return true;
    },
    openMenu?: PlayerOsdOptions['onMenu'],
  ) {
    this.container = container;
    this.onBack = onBack;
    this.onTvPlaybackChanged = onTvPlaybackChanged;
    this.canAutoRevealOsd = canAutoRevealOsd;
    this.onChannelHealthChanged = onChannelHealthChanged;
    this.pipeline = new PlayerPipeline({
      playbackLabel: loadToken => this.playbackLabel(loadToken),
      mediaState: video => this.mediaState(video),
      isCatchup: () => this.catchupInfo !== null,
      headerPlayback: () => StorageService.getHeaderPlayback(),
      qualityRule: () => qualityRule(StorageService.getVideoQuality(),
        StorageService.getQualityOverride(aspectPreferenceKey(this.currentChannel, this.vod))),
      onEngineQualityTiers: () => this.onPlaybackStateChanged(),
      onStreamInfoChanged: () => this.refreshOsd(),
      onError: reason => this.onError(reason),
      onAudioTracksUpdated: () => {
        this.tracks.applyHlsAudioSelection();
        this.tracks.applyLunaAudioSelection();
        this.refreshOsd();
        // A Luna switch confirms later, so the open menu's Audio row needs it too.
        this.onPlaybackStateChanged();
      },
      onSubtitleTracksUpdated: () => {
        this.tracks.applyHlsSubtitleSelection();
        if (this.osd.isVisible()) this.osd.render();
      },
      onManifest: manifest => this.applyPipelineManifest(manifest),
      onPlaybackPathChange: () => {
        this.tracks.stopSelfRender();
        // A path change reloads the element, which reads NETWORK_NO_SOURCE
        // until its resource selection runs: a tick due now would call that
        // source refused.
        if (this.startupPending) this.startupWatchdog.start();
        // The new path's clock starts at 0 again, below a live DVR window.
        this.liveStartPending = true;
        // Frozen ticks counted against Luna would reload the fallback source
        // in the same instant it starts.
        this.stallWatchdog.restartFreeze();
      },
      // A Luna stream that failed after playing moved to the proxy: that
      // step has its own start to make, and its failure must not rerun Luna.
      onStepRestarted: () => {
        this.loadPlayed = false;
        this.channelPlayed = false;
        this.startupPending = true;
        this.liveStartPending = true;
        this.startupWatchdog.start();
      },
      onProxyExpired: () => this.vod ? this.recoverVodProxy() : this.onError(),
      onInspection: update => {
        if (!this.vod || !this.vodProxy) return;
        this.tracks.inspectVod(update);
        if (update.info) {
          this.vodInfo = update.info;
          this.refreshOsd();
        }
      },
      onLunaDisplay: () => this.aspect.reapply(),
    });
    this.tracks = new PlayerTracks(this.pipeline, {
      getVideoElement: () => this.videoEl,
      getMediaProbe: () => this.vodProbe,
      getChannel: () => this.currentChannel,
      getVod: () => this.vod,
      isHidden: () => this.hidden,
      playbackLabel: () => this.playbackLabel(),
      // The OSD names the subtitle and a running translation's progress.
      onChanged: () => {
        this.refreshOsd();
        this.onPlaybackStateChanged();
      },
    });
    this.playbackRate = new PlaybackRateController(() => this.videoEl, {
      onFallback: rate => this.onPlaybackRateFallback(rate),
      onVerified: rate => log.info('Playback rate verified',
        'event=playback.rate.verified', ...this.playbackRateFields(rate)),
    });
    this.osd = new PlayerOsd(container, {
      getSnapshot: () => this.osdSnapshot(),
      canAutoReveal: () => this.canAutoRevealOsd(),
      canSeek: () => this.canPointerSeek(),
      onSeekFraction: fraction => this.seekToFraction(fraction),
      onHoverFraction: fraction => this.onHoverFraction(fraction),
      onPauseToggle: () => {
        if (!this.holdVodReconnect(!!this.videoEl?.paused)) this.pauseToggle();
      },
      onGoLive: () => this.goToLive(),
      onResync: () => this.resyncAV(),
      onPlayNext: () => this.playNextItem(),
      onCancelNext: () => this.cancelNextItem(),
      onSkipEpisode: (step) => this.skipEpisode(step),
      onMenu: openMenu,
      hasAudio: () => this.getAudioTracks().filter(track => track.available !== false).length >= 2,
      hasSubtitles: () => this.getSubtitleTracks().some(track => track.available !== false) || this.subtitleSearchAvailable(),
      onStep: dir => this.scrubBy(dir),
      // The OSD auto-reveals exactly while no sidebar or menu holds the keys.
      colorKeysTaken: () => !this.canAutoRevealOsd(),
    });
    this.stallWatchdog = new StallWatchdog({
      probe: (): StallProbe => {
        const v = this.videoEl;
        // No element -> report "paused" so a stray tick is a no-op.
        if (!v) return { currentTime: 0, readyState: 0, networkState: 0, paused: true, seeking: false };
        return {
          currentTime: v.currentTime,
          readyState: v.readyState,
          networkState: v.networkState,
          paused: this.userPaused || (v.paused && !this.startupPending),
          seeking: v.seeking,
        };
      },
      onReload: recovery => {
        log.warn('Reconnecting the stream',
          'event=playback.recovery.reload', this.playbackLabel(),
          `cause=${recovery.cause}`,
          this.recoveryState(recovery));
        this.reloadCurrentStream();
      },
      onEscalate: recovery => {
        log.error('Stream recovery exhausted',
          'event=playback.recovery.exhausted', this.playbackLabel(),
          `cause=${recovery.cause}`,
          this.recoveryState(recovery),
          ...(this.chainUnstarted() ? ['chain=unstarted'] : []));
        this.failLive(recovery.cause === 'stall' ? 'stall_exhausted' : 'playback_error');
      },
      // A step that hangs is the startup watchdog's to escalate.
      // A source still waiting on its master or MPD has not started to stall.
      holdStall: recovery => this.holdStallForLuna(recovery)
        || this.pipeline.isLunaPending() || this.pipeline.isSourcePending()
        || (this.startupPending && this.pipeline.canEscalate())
        || this.atDemotedTsEnd(),
      // A reload reruns a header chain from its first step, past HEADER_CHAIN_CAP_MS.
      canReload: () => !this.chainUnstarted(),
      pollMs: CONFIG.PLAYER.STALL_POLL_MS,
      freezeTicks: CONFIG.PLAYER.STALL_FREEZE_TICKS,
      maxReloads: CONFIG.PLAYER.DEFAULT_LIVE_RECONNECT_ATTEMPTS,
      stableMs: CONFIG.PLAYER.LIVE_RECONNECT_STABLE_MS,
    });
    this.startupWatchdog = new StartupWatchdog({
      probe: (): StartupProbe => {
        const v = this.videoEl;
        if (!v) return { readyState: 0, networkState: 0 };
        return { readyState: v.readyState, networkState: v.networkState };
      },
      onFailure: (failure, probe, elapsedMs) => this.onStartupFailure(failure, probe, elapsedMs),
      pollMs: CONFIG.PLAYER.STARTUP_POLL_MS,
      timeoutMs: CONFIG.PLAYER.STARTUP_TIMEOUT,
    });
  }

  init(videoEl: HTMLVideoElement): void {
    this.videoEl = videoEl;
    this.pendingSeekTarget = null;
    this.pipeline.setVideoElement(videoEl);
    this.bindVideoEvents(videoEl);

    // Suspend/resume playback when the app is actually backgrounded so the
    // native media pipeline (a separate process) stops pulling segments off the
    // network. Drive this off visibilitychange ONLY: a real background (Home /
    // app switch) flips visibilityState to 'hidden', whereas the TV's Quick
    // Settings overlay merely blurs the window — we stay 'visible' behind it.
    // Suspending on blur is what blacked the app out when settings opened, and
    // getForegroundAppInfo (the precise signal) is a privileged Luna method this
    // app isn't allowed to call.
    const onHidden = (src: string) => { log.debug('suspend trigger:', src); this.suspend(); };
    const onVisible = (src: string) => { log.debug('resume trigger:', src); this.resume(); };

    document.addEventListener('visibilitychange', () => {
      log.debug('visibilitychange →', document.visibilityState);
      if (document.hidden) onHidden('visibilitychange'); else onVisible('visibilitychange');
    });
    document.addEventListener('webkitvisibilitychange', () => {
      if ((document as unknown as Record<string, boolean>).webkitHidden) onHidden('webkitvisibilitychange');
      else onVisible('webkitvisibilitychange');
    });
  }

  private bindVideoEvents(el: HTMLVideoElement): void {
    const onCurrent = (type: string, listener: () => void): void => {
      el.addEventListener(type, () => {
        if (el === this.videoEl) listener();
      });
    };
    const update = (status?: LivePlaybackStatus) => {
      if (status && (this.liveSessionActive || this.previewCatchup) && !this.liveFailure) this.livePlaybackStatus = status;
      this.onPlaybackStateChanged();
    };
    const syncPlayback = () => {
      if (this.osd.isVisible()) this.osd.syncPlayback(el.paused);
    };
    // A title's or replay's metadata came without the length its resume needs.
    let awaitsLength = false;
    // Magic Remote OK can click the video, a sibling of the OSD container.
    onCurrent('click', () => {
      if (Focus.owner()?.id !== 'view.player') return;
      if (!this.osd.isVisible()) this.showOSD();
      else if (this.playbackOsdVisible()) {
        this.osd.clearPointer();
        this.selectPlayback();
      }
    });
    onCurrent('pause', () => {
      update('paused');
      syncPlayback();
    });
    onCurrent('volumechange', () => {
      if (this.liveSessionActive && !this.vod) this.rememberLiveAudio();
      update();
    });
    onCurrent('error', () => {
      if (this.reloadLiveTsOverPlex()) return;
      // A live stream that already played is a supported format; a later
      // MEDIA_ERR_SRC_NOT_SUPPORTED (e.g. HTTP 403/458 kick) uses the reconnect budget.
      const reconnect = this.channelPlayed && this.liveSessionActive && !this.catchupInfo && !this.vod;
      this.onError(el.error?.code === 4 && !reconnect ? 'unsupported' : undefined);
    });
    // Resource selection starts here. Until then readyState/networkState still
    // describe the previous stream — on webOS the content-type probe can defer
    // the attach by up to MANIFEST_TIMEOUT — and recreateVideoEl() loads a
    // sourceless element, which is not a startup attempt.
    onCurrent('loadstart', () => {
      this.vodTracksLatePending = false;
      awaitsLength = false;
      if (!el.currentSrc && !el.getAttribute('src') && !el.querySelector('source')) return;
      this.movieFileLoadStarted = true;
      this.startupWatchdog.start();
      // The previous stream's late ticks may have cleared it since play().
      this.liveStartPending = true;
    });
    onCurrent('loadedmetadata', () => {
      if (this.catchupSession?.heldClock) {
        if (this.liveFailure || this.pipeline.isSourcePending()) return;
        this.catchupSession.heldClock = null;
      }
      if (!this.reconcileMovieFile(el)) this.logMovieFileMiss(el);
      this.aspect.mediaReady();
      update();
      log.info('loadedmetadata', this.videoLabel(el), el.videoWidth + 'x' + el.videoHeight,
        this.mediaState(el), '| pendingResume:', this.pendingResumeSecs);
      if (this.vod) {
        this.logVodTracks(el);
        this.vodTracksLatePending = true;
      }
      this.applyPendingResume(el);
      awaitsLength = !!(this.vod || this.catchupInfo) && this.pendingResumeSecs > 0
        && !(el.duration > 0 && Number.isFinite(el.duration));
      this.tracks.applyNativeAudioSelection();
      this.tracks.applyNativeSubtitleSelection();
      if (this.osd.isVisible()) this.osd.render();
    });
    // The watchdog's own success condition — a decoded first frame, whether or
    // not playback was allowed to begin (autoplay can be rejected, or the user
    // can pause while the spinner is up).
    onCurrent('canplay', () => {
      this.playbackRate.reapply();
    });
    onCurrent('loadeddata', () => {
      this.startupPending = false;
      this.notePlayed();
      this.pipeline.notePlaying();
      if (this.catchupInfo && this.catchupSession) this.catchupSession.variantConfirmed = true;
    });
    // Intrinsic size changes mid-stream (ABR up/down-switch) so the OSD pills
    // (resolution, and on hls.js the codec/HDR/fps) reflect the live variant.
    onCurrent('resize', () => {
      this.aspect.resized();
      if (this.osd.isVisible()) this.osd.render();
    });
    // Some platforms populate audio/text tracks asynchronously, after loadedmetadata.
    const refreshAudio = () => {
      if (el !== this.videoEl) return;
      this.tracks.refreshAutoSubtitle();
      this.refreshOsd();
    };
    el.audioTracks?.addEventListener?.('change', refreshAudio);
    el.audioTracks?.addEventListener?.('removetrack', refreshAudio);
    el.audioTracks?.addEventListener?.('addtrack', () => {
      if (el !== this.videoEl) return;
      this.logLateVodTracks(el);
      this.tracks.applyNativeAudioSelection();
      this.refreshOsd();
    });
    el.textTracks?.addEventListener?.('addtrack', (e: TrackEvent) => {
      if (el !== this.videoEl) return;
      const track = e.track as TextTrack | null;
      if (this.vod && track && this.tracks.ownsTextTrack(track)) return;
      this.logLateVodTracks(el);
      this.tracks.applyNativeSubtitleSelection();
      if (this.vod && (track?.kind === 'subtitles' || track?.kind === 'captions')) {
        this.refreshOsd();
        this.onPlaybackStateChanged();
      }
    });
    // Any unpause, the pipeline's own play() included, ends the user's pause; a
    // `play` queued before a quick re-pause finds the element paused again.
    onCurrent('play', () => {
      if (!el.paused) this.userPaused = false;
      syncPlayback();
    });
    onCurrent('playing', () => {
      if (this.tsSeekLanded && this.tsSeekLanded.at === 0) this.tsSeekLanded.at = Date.now();
      this.aspect.mediaReady();
      this.startupPending = false;
      this.notePlayed();
      this.pipeline.notePlaying();
      const recovered = this.errorRetryPending || (!!this.vod && this.vodRetry.inOutage);
      if (this.errorRetryPending) {
        this.cancelErrorAdvance();
        if (isWebOS()) this.stallWatchdog.resume();
      }
      const vodRecovered = !!this.vod && this.vodRetry.notePlaying(Date.now());
      if (vodRecovered) {
        log.info('VOD reconnected', 'event=playback.vod.reconnect.recovered', this.playbackLabel(),
          `attempts=${String(this.vodRetry.attempts)}`);
      }
      update('playing');
      if (recovered || vodRecovered) this.osd.render();
      log.info('playing', this.videoLabel(el), this.mediaState(el));
      this.playbackRate.reapply();
      if (this.catchupInfo && this.catchupSession) this.catchupSession.variantConfirmed = true;
      this.startupWatchdog.stop();
      this.tracks.reapplyNativeSubtitleCompositor();
      this.markTrackedLiveHealthy();
      if (this.resyncing) this.endResync();
      this.confirmLiveHistory(el);
      this.finishLunaRestore(el);
      if (this.vod && this.vodRestartPaused) {
        this.vodRestartPaused = false;
        this.userPaused = true;
        el.pause();
      }
      const session = this.catchupSession;
      if (session) session.pausedRetry = false;
      if (session?.restartPaused) {
        session.restartPaused = false;
        this.userPaused = true;
        el.pause();
      }
      syncPlayback();
    });
    onCurrent('waiting', () => {
      this.vodRetry.noteWaiting();
      update('buffering');
      log.debug('waiting', this.videoLabel(el), this.mediaState(el));
      this.cancelLiveHistoryTimer();
    });
    onCurrent('stalled', () => {
      log.debug('stalled event', this.videoLabel(el), this.mediaState(el));
    });
    onCurrent('timeupdate', () => {
      if (this.catchupSession?.heldClock) return;
      // An Xtream part may play past its resume point without ever reporting a length.
      if (awaitsLength && this.catchupSession?.fromOffset && !el.seeking
          && this.pendingResumeSecs > 0 && el.currentTime >= this.pendingResumeSecs) {
        this.pendingResumeSecs = 0;
        awaitsLength = false;
      }
      if (this.tsSeekSnappedBack(el)) this.demoteUnseekableTs();
      if (this.vod && !el.paused && !el.seeking) this.vodRetry.observeProgress(el.currentTime, Date.now());
      if (this.liveSessionActive && !this.catchupInfo && !el.paused && !el.seeking) {
        const recovered = this.stallWatchdog.observeProgress(el.currentTime);
        if (recovered && this.errorRetryPending) {
          this.cancelErrorAdvance();
          if (isWebOS()) this.stallWatchdog.resume();
          update('playing');
          this.osd.render();
        }
      }
      this.reconcileLiveDvrPosition(el);
      this.reconcilePendingSeek(el);
      this.refreshProgress();
      const session = this.catchupSession;
      // A remainder seek moves currentTime with nothing played yet.
      const seeked = session?.fromOffset ? session.partFrom - session.offset : 0;
      if (this.catchupInfo && session && el.currentTime > seeked + 1) session.played = true;
      if (session?.fromOffset && this.playbackActive && el === this.videoEl
          && this.playbackPosition() >= this.catchupDuration()) {
        this.onEnded();
      }
    });
    onCurrent('progress', () => {
      this.reconcileLiveDvrPosition(el);
    });
    onCurrent('durationchange', () => {
      this.updateUpNextPrompt();
      // A length that settles after loadedmetadata still turns the channel
      // into a movie file, or back.
      const changed = this.reconcileMovieFile(el);
      if (el.readyState < HTMLMediaElement.HAVE_METADATA) {
        // loadedmetadata, still to come, applies the change.
      } else if (changed) {
        this.applyPendingResume(el);
        this.onPlaybackStateChanged();
        if (this.osd.isVisible()) this.osd.render();
      } else {
        // A file may only report its length at the end. A replay still owes its resume seek.
        if (awaitsLength && !this.liveFailure && !this.catchupSession?.heldClock
            && (this.catchupInfo || el.currentTime < CONFIG.XTREAM.RESUME_MIN_SECS)) {
          if (this.catchupInfo && el.currentTime >= this.pendingResumeSecs) this.pendingResumeSecs = 0;
          else this.applyPendingResume(el);
          if (!this.pendingResumeSecs) awaitsLength = false;
        }
        this.logMovieFileMiss(el);
      }
      this.reconcileLiveDvrPosition(el);
    });
    onCurrent('seeking', () => {
      // Repeating the same catch-up seek must not extend its deadline.
      if (!this.catchupSession) this.stallWatchdog.noteSeek();
      this.tsSeekLanded = null;
    });
    onCurrent('seeked', () => {
      log.info('seeked', this.videoLabel(el), this.mediaState(el));
      this.playbackRate.reapply();
      if (this.tsSeekFailed(el)) {
        this.demoteUnseekableTs();
      } else {
        this.reconcilePendingSeek(el, true);
        // A seek made while paused, or before the load played, snaps back
        // only once playback runs.
        if (this.promotedTs && el === this.videoEl && this.tsSeekFrom !== null && this.pendingSeekTarget === null) {
          const at = el.paused || !this.loadPlayed ? 0 : Date.now();
          this.tsSeekLanded = { at, time: el.currentTime, from: this.tsSeekFrom };
          this.tsSeekFrom = null;
        }
      }
      if (this.catchupInfo) this.saveCatchupProgress();
      this.saveChannelResume();
      this.refreshProgress();
    });
    onCurrent('ended', () => {
      if (this.catchupSession?.heldClock) return;
      if (this.reloadLiveTsOverPlex()) return;
      if (!this.playbackActive) return;
      if (this.playingLive() && !this.endsAsFile()) this.onLiveEnded();
      else this.onEnded();
    });
  }

  private finishLunaRestore(el: HTMLVideoElement): void {
    const restore = this.lunaRestore;
    if (!restore) return;
    this.lunaRestore = null;
    if (restore.paused) {
      this.userPaused = true;
      if (this.plainLive()) {
        this.liveDvr.pause();
        this.startDvrPauseTick();
        this.osd.refreshProgress();
      }
      // Luna answers its pause command asynchronously; unmute after it lands.
      const paused = el.pause() as unknown;
      void Promise.resolve(paused).then(() => {
        if (el === this.videoEl) this.liveAudio.endRestoreMute(el);
      });
    }
    log.info('Playback restored after a Luna suspend', 'event=playback.luna.resume',
      this.playbackLabel(), `atS=${secondsBucket(el.currentTime)}`, `paused=${restore.paused ? 1 : 0}`,
      `path=${this.pipeline.isLunaActive() ? 'luna' : 'native'}`);
  }

  private playbackLabel(load = this.pipeline.currentLoadToken()): string {
    return `session=${String(this.playbackGeneration)} load=${String(load)}`;
  }

  private videoLabel(el: HTMLVideoElement): string {
    return this.pipeline.videoLabel(el);
  }

  private mediaState(el: HTMLVideoElement): string {
    return `t=${el.currentTime.toFixed(3)} duration=${String(el.duration)}` +
      ` ready=${String(el.readyState)} network=${String(el.networkState)}` +
      ` paused=${String(el.paused)} seeking=${String(el.seeking)}`;
  }

  private recoveryState(recovery: StallRecovery): string {
    const p = recovery.probe;
    const limit = Number.isFinite(recovery.maxReloads) ? String(recovery.maxReloads) : 'unlimited';
    return `frozen=${String(recovery.frozenMs)}ms reloads=${String(recovery.reloadCount)}` +
      `/${limit} t=${p.currentTime.toFixed(3)}` +
      ` ready=${String(p.readyState)} network=${String(p.networkState)}` +
      ` paused=${String(p.paused)} seeking=${String(p.seeking)}`;
  }

  // Shares StallWatchdog's reload counter across stalls and errors.
  private liveReconnectDelayMs(): number {
    if (!this.stallWatchdog.hasReloadBudget()) return CONFIG.PLAYER.LIVE_RECONNECT_BASE_DELAY_MS;
    return reconnectDelayMs(this.stallWatchdog.currentReloadCount());
  }

  // A reload would restart Luna before its deadline could fall back to the
  // element, so a server that never answers would never leave Luna.
  private holdStallForLuna(recovery: StallRecovery): boolean {
    if (!this.pipeline.isLunaStarting()) return false;
    const load = this.pipeline.currentLoadToken();
    if (this.lunaStallHeldLoad !== load) {
      this.lunaStallHeldLoad = load;
      log.info('Stall left to the Luna start deadline', 'event=playback.luna.stall.held',
        this.playbackLabel(load), this.recoveryState(recovery));
    }
    return true;
  }

  suspend(): void {
    this.hidden = true;
    this.startupWatchdog.stop();
    // A pending skip waits for resume(); its kept origin marks it.
    this.episodeSkip.hold();
    const suspendProxy = this.vod && this.vodProxy && !this.vodProxy.direct && !this.vodSuspended
      && (this.pipeline.isProxied() || this.pipeline.isProxyPending() || this.pipeline.isSourcePending());
    if (suspendProxy) this.holdVodScrub();
    // The TV may close a hidden app, as at power-off, with no stop().
    this.checkpointVod();
    if (this.vod) this.tracks.suspend();
    if (suspendProxy) {
      this.holdVodPosition();
      this.preview.stop();
      this.previewUrl = null;
      this.vodRestartPaused = this.userPaused || this.vodRestartPaused;
      this.vodSuspended = true;
      if (this.vodRetry.pending) {
        this.vodRetry.cancel();
        this.vodRetry.waitsForResume = true;
      }
      this.pipeline.destroy();
      this.tracks.stop();
      this.emptyVideoEl();
    }
    if (!this.videoEl || !this.currentChannel) return;
    if (this.wasPlayingBeforeHide) return; // already suspended
    // A Luna pipeline lives outside the page, so hiding always unloads it,
    // as it does one still waiting on its PlayReady client. A proxied stream
    // is released too: the TV pauses the element before the app hears it is
    // hidden, and a paused player keeps fetching through its session.
    const liveRecovering = this.liveSessionActive && !this.catchupInfo && !this.liveFailure
      && !this.userPaused && (this.startupPending || this.stallWatchdog.currentReloadCount() > 0);
    if (!this.videoEl.paused || this.errorRetryPending
        || this.errorAdvanceTimer !== null || liveRecovering || this.pipeline.isLunaActive()
        || this.pipeline.isLunaPending() || this.pipeline.isSourcePending()
        || this.pipeline.isProxyPending() || this.pipeline.isProxied()) {
      this.suspendCurrentChannel();
    }
  }

  private suspendCurrentChannel(): void {
    if (!this.videoEl || !this.currentChannel) return;
    this.wasPlayingBeforeHide = true;
    this.cancelErrorAdvance();
    // Save catch-up position and remember it for resume() BEFORE the element is destroyed.
    // Prefer a not-yet-applied resume seek: if we suspend before loadedmetadata
    // seeks to pendingResumeSecs, currentTime is still 0 and would otherwise
    // collapse the resume point to the start on the next play().
    if (this.catchupInfo) {
      this.catchupSuspendPos = Math.max(this.catchupResumePosition(), this.pendingSeekTarget ?? 0);
      this.saveCatchupProgress();
    }
    this.saveChannelResume();
    // A proxied stream reopens its session on resume, a finite one where it
    // was, and a paused one paused again.
    if (this.pipeline.isLunaActive() || this.lunaRestore || this.pipeline.isProxied()) {
      this.captureLunaResume(this.videoEl, this.currentChannel);
    } else if (this.userPaused) {
      const { position, paused } = this.captureResumePoint(this.videoEl, this.currentChannel);
      if (paused) this.lunaResume = { channel: this.currentChannel, position, paused: true };
    }
    this.stallWatchdog.stop();
    this.tracks.suspend();
    this.pipeline.destroy();
    this.recreateVideoEl();
  }

  private captureResumePoint(el: HTMLVideoElement, channel: Channel): LunaResume & {
    kind: 'catchup' | 'finite' | 'live';
  } {
    const clock = this.pipeline.lunaClock();
    const at = this.pendingSeekTarget ?? (clock ? clock() : el.currentTime);
    const kind = this.catchupInfo ? 'catchup' : Number.isFinite(el.duration) ? 'finite' : 'live';
    // Catch-up keeps its own resume point; a live stream reloads at its edge.
    let position = kind === 'finite' && Number.isFinite(at) && at > 0 ? at : 0;
    let paused = this.userPaused && el.paused;
    // A restore that hasn't landed yet: its seek and pause still stand, and
    // userPaused is only set once the restore pauses.
    const restore = this.lunaRestore;
    if (restore) {
      if (this.pendingResumeSecs > 0 || position === 0) position = restore.position;
      paused = paused || restore.paused;
    }
    return { channel, position, paused, kind };
  }

  private captureLunaResume(el: HTMLVideoElement, channel: Channel): void {
    const { position, paused, kind } = this.captureResumePoint(el, channel);
    this.lunaRestore = null;
    this.lunaResume = { channel, position, paused };
    log.info('Luna playback suspended', 'event=playback.luna.suspend', this.playbackLabel(),
      `kind=${kind}`, `atS=${secondsBucket(kind === 'catchup' ? this.catchupSuspendPos : position)}`,
      `paused=${paused ? 1 : 0}`);
  }

  /**
   * Hard-reset playback by swapping in a fresh <video> element. Normal channel
   * changes replace the webOS native pipeline through source + load(), but a
   * wedged or ended pipeline can remain terminal and retain its buffer. A fresh
   * element kills that pipeline and frees it.
   */
  private recreateVideoEl(): void {
    const old = this.videoEl;
    if (!old) return;
    // The new element has no duration yet, so a pending target would be lost.
    this.dropScrub();
    this.userPaused = false;
    old.pause();
    old.removeAttribute('src');
    old.innerHTML = '';
    old.load();
    const fresh = document.createElement('video');
    fresh.id = old.id;
    fresh.autoplay = true;
    fresh.muted = !!old.muted;
    fresh.volume = Number.isFinite(old.volume) ? old.volume : 1;
    fresh.playbackRate = Number.isFinite(old.playbackRate) ? old.playbackRate : 1;
    this.bindVideoEvents(fresh);
    old.parentNode!.replaceChild(fresh, old);
    this.videoEl = fresh;
    this.pipeline.setVideoElement(fresh);
    this.aspect.videoReplaced();
    this.osd.refreshProgress();
    this.onPlaybackStateChanged();
  }

  resume(): void {
    this.hidden = false;
    const syncOnResume = this.syncOnResume;
    this.syncOnResume = false;
    if (!this.videoEl) return;
    if (!this.canResumePlayback()) {
      this.stop();
      return;
    }
    // A stream still starting when we were hidden gets a fresh budget. Element
    // state alone can't say that: a seek into an unbuffered region also drops
    // readyState below HAVE_CURRENT_DATA.
    if (this.startupPending && this.videoEl.readyState < 2) this.startupWatchdog.start();
    if (this.vod) {
      const outage = this.vodRetry.outage();
      const reload = this.vodRetry.takeResumeReload() || this.vodSuspended;
      // A fresh element, as after any VOD reconnect; it resumes at pendingResumeSecs.
      if (reload) this.recreateVideoEl();
      const skipped = this.episodeSkip.origin !== null;
      this.episodeSkip.clear();
      this.reauthorizeVod(this.vod, this.videoEl, skipped || reload, outage, skipped ? undefined : this.upNextTiming);
      return;
    }
    if (!this.currentChannel) return;
    if (!this.wasPlayingBeforeHide) {
      if (syncOnResume) this.syncCurrentIndex('resume');
      return;
    }
    this.wasPlayingBeforeHide = false;
    const channel = this.currentChannel;
    const index = this.currentIndex;
    const catchup = this.catchupInfo || undefined;
    const preview = this.livePreviewMode;
    // stop() below drops it; the PIN's play must still restore it.
    const lunaResume = this.lunaResume;
    const rebinds = this.rebinds;
    const play = () => {
      const latest = this.latestRebind(channel, index, rebinds);
      if (lunaResume) this.lunaResume = { ...lunaResume, channel: latest.channel };
      this.playResolved(latest.channel, latest.channelIndex, catchup);
    };
    // Backgrounding relocks parental controls, so a locked channel asks again
    // in full screen; a preview the user didn't start just stops.
    if (!this.authorizeLive(channel, play, preview, !preview)) {
      log.info('Resume waits for the parental PIN', 'event=parental.playback.relocked',
        'kind=live', `preview=${String(preview)}`, `catchup=${String(!!catchup)}`);
      this.stop();
      if (!preview) this.onBack();
    }
  }

  // A skip still pending when the app hid starts its target here. A reconnect
  // deferred while hidden keeps the movie counted as played, so it retries.
  private reauthorizeVod(
    v: VodPlayback, el: HTMLVideoElement, reload: boolean, outage: VodOutage | null, timing?: UpNextTiming,
  ): void {
    const resumeSecs = this.pendingSeekTarget ?? outage?.target ??
      (this.vodSuspended ? this.pendingResumeSecs : el.currentTime || this.pendingResumeSecs || v.resumeSecs);
    const resumed: VodPlayback = { ...v, resumeSecs };
    const route = this.vodProxy;
    const limit = this.vodLimit;
    const paused = this.vodRestartPaused;
    if (this.authorizeVod(resumed, () => {
      if (reload || this.vod !== v) this.playVodResolved(resumed, outage, timing, route, paused, limit);
      else this.tracks.resumeVodTranslation();
    })) return;
    log.info('Resume waits for the parental PIN', 'event=parental.playback.relocked',
      `kind=${v.kind}`);
    this.stop();
    v.onBack();
  }

  // Resolve the playable URL for a channel, applying the catch-up template when
  // a catch-up window is active. Shared by play() and the stall reload path.
  private xtreamCatchupSources(channel: Channel): XtreamCatchupSource[] {
    // A playlist's own catchup-source for `xc` is used as written.
    if (!channel.catchupAccountId && !channel.catchupStreamId) {
      return [{ kind: 'path-ts', url: channel.catchupSource }];
    }
    const inferred = xtreamCredentialsFromLiveUrl(channel.url);
    const account = channel.catchupAccountId
      ? StorageService.getPlaylists()
          .find(item => item.id === channel.catchupAccountId && item.source === 'xtream')
      : undefined;
    const credentials = account?.xtream
      ? { baseUrl: account.url, ...account.xtream }
      : inferred?.credentials;
    const streamId = channel.catchupStreamId || inferred?.streamId || '';
    if (credentials && streamId) {
      const output = /\.m3u8(?:[?#]|$)/i.test(channel.catchupSource) ? 'm3u8' : 'ts';
      return buildXtreamCatchupSources(credentials, streamId, output);
    }
    const sources: XtreamCatchupSource[] = [
      { kind: 'path-ts', url: channel.catchupSource },
    ];
    return sources;
  }

  private resolveStreamUrl(channel: Channel, catchup: CatchupInfo | null): string {
    const now = Math.floor(Date.now() / 1000);
    if (catchup && channel.catchup === 'xtream' && channel.catchupSource) {
      const start = catchup.start + (this.catchupSession?.fromOffset ? this.catchupSession.offset : 0);
      const durationMinutes = Math.max(1, Math.ceil((Math.min(catchup.end, now) - start) / 60));
      const source = this.xtreamCatchupSources(channel)[this.catchupSession?.sourceIndex ?? 0]?.url
        || channel.catchupSource;
      return source
        .replace('{duration}', String(durationMinutes))
        .replace('{start}', formatXtreamCatchupStart(
          start,
          channel.catchupTimeZone,
          channel.catchupTimeOffsetMinutes,
        ))
        .replace('{channel-id}', encodeURIComponent(channel.id || channel.name))
        .replace('{utc}', String(start))
        .replace('{utcend}', String(Math.min(catchup.end, now)));
    }
    if (catchup) {
      const url = this.m3uCatchupUrl(channel, catchup, now);
      if (url) return url;
    }
    return expandLiveUrl(channel.url, now);
  }

  // An unbounded archive URL starts at the program position it should play
  // from, since the stream itself cannot seek back past it. A program still
  // on air is asked for only up to now.
  private m3uCatchupUrl(channel: Channel, catchup: CatchupInfo, now: number): string | null {
    if (!hasCatchup(channel)) return null;
    return buildCatchupUrl({
      liveUrl: channel.url,
      type: channel.catchup,
      source: channel.catchupSource,
      start: catchup.start + (this.catchupSession?.fromOffset ? this.catchupSession.offset : 0),
      end: Math.min(catchup.end, now),
      now,
      channelId: encodeURIComponent(channel.id || channel.name),
      catchupId: catchup.catchupId,
      correctionHours: channel.catchupCorrection,
    });
  }

  private canPlayCatchup(channel: Channel, catchup: CatchupInfo): boolean {
    if (channel.catchup === 'xtream') return !!channel.catchupSource;
    return this.m3uCatchupUrl(channel, catchup, Math.floor(Date.now() / 1000)) !== null;
  }

  private catchupDuration(): number {
    return this.catchupInfo ? Math.max(0, this.catchupInfo.end - this.catchupInfo.start) : 0;
  }

  // Where a catch-up resumes: a resume seek still pending counts where it
  // goes. Starting at an offset, that is the part's own target, as its
  // remainder seek is in the part's time.
  private catchupResumePosition(): number {
    const session = this.catchupSession;
    if (session?.heldClock) return session.heldClock.position;
    if (session?.fromOffset) return this.pendingResumeSecs > 0 ? session.partFrom : this.playbackPosition();
    return Math.max(this.playbackPosition(), this.pendingResumeSecs);
  }

  // Whether the channel's live DVR window, as last seen, reaches this far behind now.
  private liveDvrHolds(behind: number): boolean {
    return !!this.currentChannel && this.liveDvr.holds(channelKey(this.currentChannel), behind);
  }

  private catchupOnAir(): boolean {
    return !!this.catchupInfo && this.catchupInfo.end * 1000 > Date.now();
  }

  /** Seconds of the catch-up program aired so far: all of it once it ended. */
  private catchupAired(): number {
    const info = this.catchupInfo;
    if (!info) return 0;
    return Math.max(0, Math.min(info.end, Date.now() / 1000) - info.start);
  }

  // Leaves the program still on air for the channel live, keeping where it
  // was, or, once it caught up with live, nothing to resume.
  private returnToLive(keep = true): void {
    const channel = this.currentChannel;
    const info = this.catchupInfo;
    if (!info || !channel) return;
    if (keep) this.saveCatchupProgress();
    else {
      StorageService.clearCatchupProgress(channelKey(channel), {
        start: info.start * 1000,
        title: info.title,
        ...(info.catchupId ? { catchupId: info.catchupId } : {}),
      });
    }
    const idx = this.currentIndex;
    this.catchupInfo = null; // before play(), which would save it again at 0
    this.recreateVideoEl();
    this.playResolved(channel, idx);
  }

  /** The position the OSD, progress, and seeks use: program time for an
   *  unbounded catch-up URL, else the element's (pending) time. */
  private playbackPosition(): number {
    const v = this.videoEl;
    const session = this.catchupSession;
    if (session && session.resumeTarget !== null) return session.resumeTarget;
    if (session?.fromOffset) {
      // An Xtream part starts on the minute until its remainder seek lands.
      if (this.pendingResumeSecs > 0 && !v?.currentTime) return session.partFrom;
      return session.offset + (v?.currentTime || 0);
    }
    if (this.pendingSeekTarget !== null) return this.pendingSeekTarget;
    // Until the tune-in seek runs, a render must not paint the oldest point.
    const win = this.liveStartPending ? this.liveDvrWindow() : null;
    if (win && v && v.currentTime < win.start) return liveStartTarget(win);
    return v?.currentTime ?? 0;
  }

  private playbackDuration(): number {
    if (this.catchupSession?.fromOffset) return this.catchupDuration();
    return this.videoEl ? this.videoEl.duration : NaN;
  }

  // Xtream names its start to the minute; the rest of the way is a seek.
  private setCatchupOffset(session: CatchupSession, target: number): void {
    const info = this.catchupInfo;
    let offset = target;
    if (info && this.currentChannel?.catchup === 'xtream') {
      offset = Math.max(0, Math.floor((info.start + target) / 60) * 60 - info.start);
    }
    session.offset = offset;
    session.partFrom = target;
    if (session.heldClock) session.heldClock.position = target;
    session.resumeTarget = null;
    this.pendingResumeSecs = target - offset;
  }

  private recoveringCatchup(): boolean {
    return !!this.catchupInfo && this.channelPlayed && !this.loadPlayed
      && this.stallWatchdog.currentReloadCount() > 0;
  }

  // Reloads a catch-up URL that starts at its offset at a new program position.
  private restartCatchupAt(offset: number): void {
    const session = this.catchupSession;
    if (!this.currentChannel || !this.catchupInfo || !session) return;
    if (this.errorRetryPending) {
      this.cancelErrorAdvance();
      if (isWebOS()) this.stallWatchdog.resume();
    }
    this.stallWatchdog.noteSeek();
    this.setCatchupOffset(session, offset);
    session.variantConfirmed = false;
    this.pendingSeekTarget = null;
    session.restartPaused = this.userPaused;
    const reload = this.recoveringCatchup();
    this.recreateVideoEl();
    this.videoEl?.classList.add('active');
    this.loadStream(
      this.resolveStreamUrl(this.currentChannel, this.catchupInfo),
      this.currentChannel.extras,
      { headers: channelHttpHeaders(this.currentChannel), reload },
    );
    this.saveCatchupProgress();
  }

  // A fresh element, as an ended pipeline on webOS cannot play again.
  private restartMovieFile(at: number): void {
    const channel = this.currentChannel;
    if (!channel) return;
    this.movieEnded = false;
    this.pendingResumeSecs = at;
    this.pendingSeekTarget = null;
    this.userPaused = false;
    this.recreateVideoEl();
    this.videoEl?.classList.add('active');
    this.loadStream(this.resolveStreamUrl(channel, null), channel.extras,
      { headers: channelHttpHeaders(channel) });
    this.showOSD();
  }

  private startPlaybackGeneration(): void {
    this.vodLimit = undefined;
    this.vodProbe = undefined;
    this.vodProxy = undefined;
    this.vodSuspended = false;
    this.vodRestartPaused = false;
    this.osd.setUpNextPrompt(0);
    this.upNextTiming = 'after';
    this.movieEnded = false;
    this.dropScrub();
    this.osd.clearPointer();
    this.hoverFraction = null;
    this.cancelLiveHistoryTimer();
    this.cancelErrorAdvance();
    this.cancelResync();
    this.vodRetry.reset();
    this.playbackGeneration++;
    this.healthStartedAt = Date.now();
    this.liveHistoryGeneration = -1;
  }

  private cancelErrorAdvance(): void {
    if (this.errorAdvanceTimer !== null) {
      clearTimeout(this.errorAdvanceTimer);
      this.errorAdvanceTimer = null;
    }
    this.errorRetryPending = false;
  }

  private cancelLiveHistoryTimer(): void {
    if (this.liveHistoryTimer === null) return;
    clearTimeout(this.liveHistoryTimer);
    this.liveHistoryTimer = null;
  }

  private confirmLiveHistory(el: HTMLVideoElement): void {
    if (el !== this.videoEl || this.vod || this.catchupInfo || !this.currentChannel) return;
    const generation = this.playbackGeneration;
    if (this.liveHistoryGeneration === generation || this.liveHistoryTimer !== null) return;
    const channel = this.currentChannel;
    this.liveHistoryTimer = setTimeout(() => {
      this.liveHistoryTimer = null;
      if (generation !== this.playbackGeneration || el !== this.videoEl || el.paused ||
          this.vod || this.catchupInfo || this.currentChannel !== channel) return;
      StorageService.touchRecentlyWatchedLive(channelKey(channel));
      this.liveHistoryGeneration = generation;
    }, CONFIG.RECENTLY_WATCHED.LIVE_CONFIRM_MS);
  }

  // scope: omit to keep whatever scope is already playing (channelUp/Down's
  // own internal calls do this); pass a ChannelScope to set a new one, or
  // null to explicitly clear it (e.g. a global number-entry jump).
  play(
    channelIndex: number,
    catchup?: CatchupInfo,
    scope?: ChannelScope | null,
    preview = this.livePreviewMode,
  ): void {
    const channel = PlaylistService.getByIndex(channelIndex);
    if (!channel || !this.videoEl) {
      log.warn('play() ignored — no channel or video element', { channelIndex, hasChannel: !!channel });
      return;
    }
    this.authorizeLive(
      channel,
      () => this.playResolved(channel, channelIndex, catchup, scope),
      preview,
    );
  }

  private playResolved(
    channel: Channel,
    channelIndex: number,
    catchup?: CatchupInfo,
    scope?: ChannelScope | null,
  ): void {
    if (!this.videoEl) return;
    // A resume plays the same catch-up again, which keeps how it reads.
    const sameCatchup = !!catchup && catchup === this.catchupInfo;
    if (catchup && !this.canPlayCatchup(channel, catchup)) {
      log.warn('Catch-up URL unavailable; playing live', 'event=catchup.url.unavailable',
        `type=${catchupPlan(channel.catchup, channel.catchupSource, channel.url)?.mode ?? 'none'}`);
      showToast(t('epg.catchupUnavailable'));
      catchup = undefined;
    }
    this.playbackRate.reset();
    if (this.liveSessionActive) this.rememberLiveAudio();
    this.playbackActive = true;
    this.stallWatchdog.stop();
    this.startPlaybackGeneration();

    // Save progress for the outgoing catch-up session (channel switch, stopping catch-up).
    // Skip when resuming from suspend: catchupSuspendPos >= 0 means the element is fresh
    // (currentTime=0) and we already saved the real position in suspend().
    if (this.catchupSuspendPos < 0) this.saveCatchupProgress();
    this.saveChannelResume();

    // Determine resume position: prefer the pre-suspend position if available, else the
    // position requested by the caller (CatchupInfo.resumeSecs). Reset for live channels.
    if (this.catchupSuspendPos >= 0) {
      this.pendingResumeSecs = this.catchupSuspendPos;
      this.catchupSuspendPos = -1;
    } else {
      this.pendingResumeSecs = catchup?.resumeSecs ?? 0;
    }
    this.pendingSeekTarget = null;
    // By stream, not object: a playlist rebind while hidden replaces the channel.
    this.lunaRestore = this.lunaResume
      && channelStreamIdentity(this.lunaResume.channel) === channelStreamIdentity(channel)
      ? this.lunaResume : null;
    this.lunaResume = null;
    if (this.lunaRestore && this.lunaRestore.position > 0) {
      this.pendingResumeSecs = this.lunaRestore.position;
    }
    this.movieFile = !catchup && isMovieFileUrl(channel.url);
    this.movieFileCandidate = !catchup && !this.movieFile && extFromUrl(channel.url) === 'ts'
      && !this.unseekableTsKeys.has(channelKey(channel));
    this.promotedTs = false;
    this.movieFileMissLogged = false;
    this.tsSeekMissed = false;
    this.tsSeekLanded = null;
    this.tsSeekFrom = null;
    this.demotedTs = false;
    if ((this.movieFile || this.movieFileCandidate) && !this.pendingResumeSecs) {
      this.pendingResumeSecs = StorageService.getChannelResume(channelKey(channel))?.position ?? 0;
    }

    log.info('play index', channelIndex, '|', channel.name, catchup ? '(catchup)' : '');
    if (!catchup) {
      const key = channelKey(channel);
      if (this.lastLiveKey && this.lastLiveKey !== key) this.previousLiveKey = this.lastLiveKey;
      this.lastLiveKey = key;
    }
    this.currentChannel = channel;
    this.currentIndex = channelIndex;
    if (channelIndex >= 0) this.currentIndexAnchor = channelIndex;
    if (scope !== undefined) this.currentScope = scope;
    this.catchupChannel = catchup ? (sameCatchup && this.catchupChannel) || channel : null;
    this.catchupInfo = catchup || null;
    // An expanded preview stays eligible for Back, unlike a direct full-screen replay.
    this.previewCatchup = !!catchup && (this.livePreviewMode || (sameCatchup && this.previewCatchup));
    this.liveSessionActive = !catchup;
    this.livePlaybackStatus = 'loading';
    this.liveFailure = null;
    this.liveDvr.forgetEdge();
    this.liveDvr.joinLive();
    this.onTvPlaybackChanged(channelIndex, this.getCurrentCatchupProgramme());
    const plan = catchup && channel.catchup !== 'xtream'
      ? catchupPlan(channel.catchup, channel.catchupSource, channel.url)
      : null;
    if (plan?.unknownType) {
      log.info('Unknown catch-up type; using catchup-source as the URL template',
        'event=catchup.type.unknown', 'fallback=default');
    }
    const unbounded = !!plan && !plan.bounded;
    const onAir = !!catchup && catchup.end * 1000 > Date.now();
    this.catchupClock = sameCatchup ? this.catchupClock : onAir;
    this.liveDvr.dropWindow();
    const session = catchup ? new CatchupSession(unbounded || onAir, onAir && !unbounded) : null;
    this.catchupSession = session;
    this.pendingLiveBehind = null;
    if (session?.fromOffset) {
      this.setCatchupOffset(session, Math.max(0, Math.min(this.pendingResumeSecs, this.catchupDuration())));
    }
    if (session && this.previewCatchup) {
      session.heldClock = {
        position: session.fromOffset ? session.partFrom : this.pendingResumeSecs,
        duration: this.catchupDuration(),
      };
    }
    this.vod = null;
    this.liveAudio.apply(this.videoEl, this.livePreviewMode, !!this.lunaRestore?.paused);
    this.catchupCheckpointAt = Date.now();
    this.osd.clearFailedIcons();
    StorageService.setLastChannel({
      index: channelIndex >= 0 ? channelIndex : StorageService.getLastChannel()?.index ?? 0,
      key: channelKey(channel),
      stream: channelStreamKey(channel),
      exact: channelExactStreamKey(channel),
    });

    const url = this.resolveStreamUrl(channel, catchup || null);
    if (catchup) log.debug('catchup URL:', diagnosticStreamUrl(url));

    this.videoEl.classList.add('active');
    this.onPlaybackStateChanged();
    this.loadStream(url, channel.extras, { headers: channelHttpHeaders(channel) });
    this.showOSD();
    if (!this.livePreviewMode) show(this.container);
    const reconnectLimit = StorageService.getLiveReconnectAttempts();
    this.stallWatchdog.start(
      isWebOS(),
      reconnectLimit === CONFIG.PLAYER.LIVE_RECONNECT_UNLIMITED ? Infinity : reconnectLimit,
    );
  }

  isVod(): boolean { return this.vod !== null; }

  // What plays, for the phone remote; null when nothing does.
  // The live channel to go back to: the one before the latest switch while
  // live plays, else the last live one (a movie, catch-up, or a stop since).
  previousLiveChannelKey(): string | null {
    const live = !!this.currentChannel && !this.catchupInfo && !this.vod;
    return live ? this.previousLiveKey : this.lastLiveKey;
  }

  playingSummary(): PlayingSummary | null {
    if (!this.playbackActive) return null;
    const paused = !!this.videoEl?.paused;
    if (this.vod) {
      return {
        kind: 'vod', title: this.vod.title, detail: this.vod.episodeTitle ?? '',
        channel: null, vod: this.vod, catchupStart: null, paused,
      };
    }
    const channel = this.currentChannel;
    if (!channel) return null;
    return {
      kind: this.catchupInfo ? 'catchup' : 'live',
      title: channel.name,
      detail: '',
      channel,
      catchupStart: this.getCurrentCatchupStart(),
      catchup: this.catchupInfo
        ? {
          title: this.catchupInfo.title, start: this.catchupInfo.start * 1000, stop: this.catchupInfo.end * 1000,
          channel: this.catchupChannel ?? channel,
          ...(this.catchupInfo.catchupId ? { catchupId: this.catchupInfo.catchupId } : {}),
        }
        : null,
      paused,
      ...(this.catchupInfo || this.movieFile ? {} : { session: this.liveSession }),
    };
  }

  playbackOsdVisible(): boolean {
    return this.osd.isVisible() && !this.osd.showsMessage() && !this.upNext.isRunning();
  }

  vodRightOpensMenu(): boolean {
    return !this.playbackOsdVisible() && !this.tracks.isSubtitleSearchOpen() && !this.upNext.isRunning()
      && !this.episodeSkip.isSettling();
  }

  hideOsdForBack(): boolean {
    if (!this.playbackOsdVisible() || this.tracks.isSubtitleSearchOpen()) return false;
    this.osd.hide();
    return true;
  }

  // `audio=none` means the engine lacks the audioTracks API, unlike an empty
  // list; under MSE the element's audioTracks don't describe the stream.
  private logVodTracks(el: HTMLVideoElement, phase?: 'late'): void {
    log.info('VOD tracks', 'event=vod.tracks', ...(phase ? [`phase=${phase}`] : []),
      `audio=${el.audioTracks ? el.audioTracks.length : 'none'}`,
      `text=${this.tracks.nativeTextTrackCount(el.textTracks)}`,
      `mse=${this.pipeline.isMseActive() ? 1 : 0}`, this.playbackLabel());
  }

  // Tracks can arrive after loadedmetadata; report the first such add once per load.
  private logLateVodTracks(el: HTMLVideoElement): void {
    if (!this.vod || !this.vodTracksLatePending) return;
    this.vodTracksLatePending = false;
    this.logVodTracks(el, 'late');
  }

  playVod(v: VodPlayback): void {
    this.authorizeVod(v, () => this.playVodResolved(v));
  }

  private playVodResolved(
    v: VodPlayback, outage: VodOutage | null = null, timing?: UpNextTiming,
    route?: VodProxyRoute, paused = false, limit?: number,
  ): void {
    this.saveChannelResume();
    this.episodeSkip.clear();
    if (this.liveSessionActive) this.rememberLiveAudio();
    this.playbackActive = true;
    this.livePreviewMode = false;
    this.previewCatchup = false;
    this.liveAudio.restore(this.videoEl);
    this.liveSessionActive = false;
    this.stallWatchdog.stop();
    if (!this.videoEl) { log.warn('playVod ignored — no video element'); return; }
    if (!route) this.playbackRate.reset();
    this.startPlaybackGeneration();
    log.info('playVod', v.title, '| resume', v.resumeSecs);
    this.saveCatchupProgress(); // save any active catch-up before switching to VOD
    this.movieFile = false;
    this.movieFileCandidate = false;
    this.promotedTs = false;
    this.demotedTs = false;
    this.currentChannel = null;
    this.currentIndex = -1;
    this.currentScope = null;
    this.catchupInfo = null;
    this.catchupSession = null;
    this.liveFailure = null;
    this.vod = v;
    this.vodLimit = limit ?? (isWebOS() ? connectionLimit([v.accountId]) : undefined);
    this.vodProxy = route ?? (/^https?:\/\/[^/?#]+/i.test(v.url) && StorageService.getVodProxy()
      ? { mode: vodInspectionMode(v.url), direct: false, reopened: false } : undefined);
    this.vodRestartPaused = paused;
    this.catchupCheckpointAt = Date.now();
    this.vodCheckpoint = -1;
    if (playbackQueue(v)?.length) {
      this.upNextTiming = timing ?? StorageService.getUpNextTiming();
    }
    this.lunaResume = null;
    this.lunaRestore = null;
    this.pendingResumeSecs = v.resumeSecs > 0 ? v.resumeSecs : 0;
    this.pendingSeekTarget = null;
    this.osd.clearFailedIcons();
    this.videoEl.classList.add('active');
    this.loadStream(v.url, null, { direct: true });
    // A reconnect the app was hidden for continues its outage.
    if (outage) {
      this.channelPlayed = true;
      this.vodRetry.restore(outage, Date.now());
    }
    // Read codec/fps/HDR from the container header — the video element can't
    // expose them on webOS. Fires once, off the playback path; re-renders the OSD
    // when it resolves. Guarded so a stale probe can't clobber a newer VOD.
    this.vodInfo = null;
    if (!this.vodProxy) {
      const key = `${v.accountId}|media_probe|${v.kind}|${v.itemId}`;
      this.vodProbe = probeMedia(v.url, key, this.playbackLabel());
      void this.vodProbe.then(info => {
        if (this.vod !== v || !info) return;
        this.vodInfo = info;
        if (this.osd.isVisible()) this.osd.render();
      });
    }
    this.attachVodTracks(v);
    this.showOSD();
    show(this.container);
  }

  private attachVodTracks(v: VodPlayback): void {
    const format = vodInspectionMode(v.url);
    const limited = (format === 'mkv' || format === 'mp4') && this.vodLimit !== undefined
      && !connectionPolicy(this.vodLimit).allowSubtitleProbe;
    const mode = this.vodProxy ? 'proxy' : limited ? 'disabled' : 'probe';
    const limit = this.vodLimit;
    log.info('VOD playback policy', 'event=vod.playback.policy', this.playbackLabel(),
      `container=${format ?? 'other'}`, `route=${this.vodProxy ? this.vodProxy.direct ? 'fallback' : 'proxy' : 'direct'}`,
      `limit=${limit === undefined ? 'unchecked' : limit === 1 ? 'single' : limit > 1 ? 'multiple' : 'unknown'}`,
      `subtitles=${format !== 'mkv' && format !== 'mp4' || this.vodProxy?.direct ? 'native' : mode}`);
    this.tracks.attachVod(v, mode);
  }

  // `advance: false` (stepping back) keeps an episode left in its credits from
  // moving the series' place on.
  private saveVodResume({ advance = true, target = this.pendingSeekTarget } = {}): void {
    const v = this.vod;
    const el = this.videoEl;
    if (!v || !el) return;
    const dur = Number.isFinite(el.duration) ? el.duration : 0;
    if (dur <= 0) return; // metadata not loaded yet — currentTime is 0/unknown; don't clobber the stored point
    const position = target ?? (el.currentTime || 0);
    // Leaving in the credits finishes the episode as `ended` would.
    if (advance && v.kind === 'episode' && v.watchlistOwner
        && position >= dur - CONFIG.XTREAM.RESUME_FINISH_PAD) {
      advanceSeriesResume(v);
      return;
    }
    StorageService.setResume({
      accountId: v.accountId, kind: v.kind, itemId: v.itemId,
      name: v.title, poster: v.poster, ext: extFromUrl(v.url),
      position,
      duration: dur,
      updatedAt: Date.now(),
      episodeQueue: v.episodeQueue,
      watchlistOwner: v.watchlistOwner,
      season: v.searchMeta?.season,
      episode: v.searchMeta?.episode,
      imdbId: v.searchMeta?.imdbId,
      tmdbId: v.searchMeta?.tmdbId,
      categoryId: v.categoryId,
      categoryIds: v.categoryIds,
    }, { keepStart: v.holdsSeriesPlace === true });
  }

  // A periodic or hide-time save moves the point and never ends, drops or
  // advances the title: its first seconds and its credits keep the last
  // point, and only an end, Back or a skip finishes it. A point not yet
  // landed or lost to a reconnect is no point: false then.
  private checkpointVod(): boolean {
    const v = this.vod;
    const el = this.videoEl;
    if (!v || !el || this.pendingResumeSecs > 0 || this.vodRetry.inOutage || this.episodeSkip.isSettling()) return false;
    const duration = Number.isFinite(el.duration) ? el.duration : 0;
    if (duration <= 0) return false;
    const at = this.pendingSeekTarget ?? (el.currentTime || 0);
    if (at >= duration - CONFIG.XTREAM.RESUME_FINISH_PAD) return true;
    const early = at < CONFIG.XTREAM.RESUME_MIN_SECS;
    if (early && !v.holdsSeriesPlace) return true;
    const position = early ? 0 : at;
    if (position === this.vodCheckpoint) return true;
    this.vodCheckpoint = position;
    if (!StorageService.setResumePoint(v.accountId, v.kind, v.itemId, position, duration)) {
      this.saveVodResume({ advance: false, target: position });
    }
    return true;
  }

  private saveCatchupProgress(opts?: { completed?: boolean }): void {
    const info = this.catchupInfo;
    const ch = this.currentChannel;
    if (!info || !ch || this.catchupSession?.heldClock || !hasCatchup(ch)) return;
    const el = this.videoEl;
    const pos = this.playbackPosition() || 0;
    // Before the resume seek, the element may still be playing the opening seconds.
    if (this.pendingResumeSecs > 0 && (this.catchupSession?.fromOffset || pos < this.pendingResumeSecs)) return;
    const progStartMs = info.start * 1000;
    const progEndMs = info.end * 1000;
    const epgDur = info.end - info.start; // seconds, as fallback when media duration unknown
    // An unbounded URL's position is program time; its stream's own length
    // only counts from the offset it started at.
    const dur = !this.catchupSession?.fromOffset && el && Number.isFinite(el.duration) && el.duration > 0
      ? el.duration
      : epgDur;
    const isCompleted = (opts?.completed ?? false) || (dur > 0 && pos >= dur - CONFIG.CATCHUP.FINISH_PAD);
    // Avoid writing a sub-threshold position that would delete a valid stored entry.
    if (!isCompleted && pos < CONFIG.CATCHUP.RESUME_MIN_SECS) return;
    StorageService.setCatchupProgress({
      channelKey: channelKey(ch),
      progStart: progStartMs,
      progEnd: progEndMs,
      epgSourceUrl: info.epgSourceUrl,
      title: info.title,
      description: info.description,
      icon: info.icon,
      ...(info.catchupId ? { catchupId: info.catchupId } : {}),
      position: pos,
      duration: dur,
      updatedAt: Date.now(),
      completed: isCompleted,
    }, ch.catchupDays);
  }

  private saveChannelResume(): void {
    const ch = this.currentChannel;
    const el = this.videoEl;
    if (!ch || !el || !this.isMovieFile()) return;
    const key = channelKey(ch);
    // Browsing past a file in the live preview does not start a resume point.
    if (this.livePreviewMode && !StorageService.getChannelResume(key)) return;
    StorageService.setChannelResume({
      channelKey: key,
      position: this.pendingSeekTarget ?? (el.currentTime || 0),
      duration: el.duration,
      updatedAt: Date.now(),
    });
  }

  private handleVodAction(action: Action): void {
    if (this.tracks.handleAction(action)) return;
    if (this.osd.handlePromptKey(action)) return;
    if (this.upNext.isRunning()) {
      if (action === 'select' || action === 'play') this.playNextItem();
      else if (action === 'back' || action === 'stop') this.cancelNextItem();
      else if ((action === 'channel_up' || action === 'channel_down') && !KeyHandler.isWheelAction()) {
        this.skipEpisode(action === 'channel_up' ? 1 : -1);
      }
      return;
    }
    switch (action) {
      case 'back':
      case 'stop': {
        const back = this.vod?.onBack;
        this.stop();       // saves the resume point, clears VOD state
        back?.();
        break;
      }
      case 'select':
        this.selectPlayback();
        break;
      case 'left':
      case 'right':
        this.stepPlayback(action);
        break;
      case 'rewind':
      case 'fast_forward':
        this.seekByKey(action);
        break;
      case 'play':
        if (this.holdVodReconnect()) break;
        if (this.videoEl?.paused) this.pauseToggle();
        break;
      case 'pause':
        if (this.holdVodReconnect(false)) break;
        if (this.videoEl && !this.videoEl.paused) this.pauseToggle();
        break;
      case 'yellow':
        this.showOSD();
        break;
      case 'green':
        this.osd.toggleTranslation();
        break;
      case 'channel_up':
      case 'channel_down':
        // A wheel flick sends several notches; only a deliberate key skips.
        if (!KeyHandler.isWheelAction()) this.skipEpisode(action === 'channel_up' ? 1 : -1);
        break;
      default:
        break; // up/down are no-ops (no channels in VOD)
    }
  }

  closeSubtitleSearch(): void {
    this.tracks.closeSubtitleSearch();
  }

  subtitleSearchAvailable(): boolean {
    return this.tracks.subtitleSearchAvailable();
  }

  openSubtitleSearch(): void {
    void this.tracks.openSubtitleSearch();
  }

  subtitleTranslationLabel(): string | null {
    return this.tracks.subtitleTranslationLabel();
  }

  subtitleTranslationLanguages(): TranslationLanguageOption[] | null {
    return this.tracks.subtitleTranslationLanguages();
  }

  translateSubtitles(target?: string): void {
    this.tracks.translateSubtitles(target);
    this.refreshOsd();
  }

  openSubtitleOffset(): void {
    this.tracks.openSubtitleOffset();
  }

  closeSubtitleOffset(): void {
    this.tracks.closeSubtitleOffset();
  }

  subtitleOffsetState(): { available: boolean; label: string } {
    return this.tracks.subtitleOffsetState();
  }

  setSubtitleOffset(seconds: number): void {
    this.tracks.setSubtitleOffset(seconds);
  }

  // Stall watchdog recovery: swap in a fresh <video> (kills the wedged native
  // pipeline) and reload the current channel WITHOUT going through play() — that
  // would reset the watchdog's reload budget and prevent escalation.
  private reloadCurrentStream(announce = true): void {
    if (!this.currentChannel) return;
    // A catch-up reload continues from the program position, not its start.
    const session = this.catchupSession;
    // Stop or suspend can arrive before the replacement stream reaches this point.
    if (this.catchupInfo) this.saveCatchupProgress();
    if (this.catchupInfo && session?.fromOffset) {
      this.setCatchupOffset(session, Math.min(this.catchupResumePosition(), this.catchupDuration()));
    } else if (this.catchupInfo || this.isMovieFile()) {
      const position = this.catchupInfo ? this.catchupResumePosition() : this.playbackPosition();
      if (position > 0) this.pendingResumeSecs = Math.max(this.pendingResumeSecs, position);
    }
    // A live reload plays from the live edge again.
    else if (!this.vod) this.liveDvr.joinLive();
    this.liveDvr.dropWindow();
    if (announce) {
      this.cancelResync();
      this.osd.updateMessage(t('player.reconnecting'));
    }
    this.recreateVideoEl();
    this.videoEl?.classList.add('active');
    this.loadStream(
      this.resolveStreamUrl(this.currentChannel, this.catchupInfo),
      this.currentChannel.extras,
      { headers: channelHttpHeaders(this.currentChannel), reload: true },
    );
  }

  // A finished catch-up VOD would otherwise freeze on its last frame; fall back
  // to the channel's live stream instead.
  private onEnded(): void {
    if (this.vod) {
      const v = this.vod;
      const timing = this.upNextTiming;
      this.vod = null; // before stop(), so it doesn't re-save a resume point for a finished movie
      finishVod(v);
      this.stop();
      const next = timing === 'off' ? null : upNextPlayback(v);
      if (next) {
        this.startNextItem(next, v, timing === 'after');
        return;
      }
      v.onBack();
      return;
    }
    if (this.endsAsFile()) {
      // Its end drops the resume point; the OSD stays up while paused, so OK
      // plays it again.
      this.saveChannelResume();
      this.movieEnded = true;
      this.showOSD();
      return;
    }
    const session = this.catchupSession;
    if (this.catchupInfo && this.currentChannel && session?.capped) {
      const gap = CONFIG.PLAYER.START_OVER_LIVE_GAP;
      const position = this.playbackPosition();
      // Its URL ended where the program had aired to when it was asked for.
      const behind = this.catchupAired() - position;
      // An archive behind live grows only while a part reloads, so a part
      // that moved on less than the gap would be asked for again and again.
      // A remainder seek that never landed left the part at its offset.
      const played = this.videoEl?.currentTime || 0;
      const advanced = played - (this.pendingResumeSecs > 0 ? 0 : session.partFrom - session.offset);
      if (position < this.catchupDuration() - CONFIG.PLAYER.SEEK_END_PAD) {
        // Within the live stream's DVR window it carries on there, not in another part.
        if (this.catchupOnAir() && this.liveDvrHolds(behind)) {
          log.info('Catch-up of the program on air reached the DVR window; playing live',
            'event=catchup.onair.live', 'reason=dvr', `behind=${Math.round(behind)}`);
          this.returnToLive(false);
          this.pendingLiveBehind = { behind, at: Date.now() };
          return;
        }
        if (advanced >= gap && behind > gap) {
          this.restartCatchupAt(position);
          return;
        }
        // Once the program has aired, the archive ending is its end, as for
        // any catch-up.
        if (this.catchupOnAir()) {
          const reason = advanced < 1 ? 'empty' : behind <= gap ? 'caught_up' : 'short';
          log.info('Catch-up of the program on air ended; playing live', 'event=catchup.onair.live',
            `reason=${reason}`, `behind=${Math.round(behind)}`);
          if (!session.played) showToast(t('epg.catchupUnavailable'));
          this.returnToLive(reason !== 'caught_up');
          return;
        }
      }
    }
    if (this.catchupInfo && this.currentChannel) {
      log.info('catch-up ended — resuming live');
      this.saveCatchupProgress({ completed: true });
      const idx = this.currentIndex;
      const channel = this.currentChannel;
      this.catchupInfo = null; // clear before play() so it doesn't re-save with pos=0
      this.recreateVideoEl();
      this.playResolved(channel, idx);
    }
  }

  // The info bar shows now/next, which a guide restored after it opened adds.
  refreshOsd(): void {
    if (this.osd.isVisible() && !this.osd.showsMessage()) this.osd.render();
  }

  stop(): void {
    // Before the live-preview flag clears, which decides whether it may save.
    this.saveChannelResume();
    this.aspect.stop();
    if (this.liveSessionActive) this.rememberLiveAudio();
    this.liveSessionActive = false;
    this.livePreviewMode = false;
    this.previewCatchup = false;
    this.liveAudio.restore(this.videoEl);
    this.playbackActive = false;
    this.wasPlayingBeforeHide = false;
    this.userPaused = false;
    this.lunaResume = null;
    this.lunaRestore = null;
    this.startPlaybackGeneration();
    this.upNext.clear();
    this.episodeSkip.clear();
    if (this.vod) this.saveVodResume();
    this.saveCatchupProgress(); // save before the video element is torn down
    this.movieFile = false;
    this.movieFileCandidate = false;
    this.promotedTs = false;
    this.demotedTs = false;
    this.releaseStream();
    this.emptyVideoEl();
    this.hideOSD();
    hide(this.container);
    this.preview.stop();
    this.previewUrl = null;
    this.vod = null;
    this.liveFailure = null;
    this.pendingResumeSecs = 0;
    this.reopenResume = false;
    this.pendingSeekTarget = null;
    this.catchupCheckpointAt = 0;
    this.catchupSuspendPos = -1;
    this.catchupSession = null;
    this.pendingLiveBehind = null;
    this.onPlaybackStateChanged();
  }

  private emptyVideoEl(): void {
    const v = this.videoEl;
    if (!v) return;
    v.pause();
    v.removeAttribute('src');
    v.innerHTML = '';
    v.load();
    v.classList.remove('active');
  }

  private releaseStream(): void {
    this.vodTracksLatePending = false;
    this.stallWatchdog.stop();
    this.startupPending = false;
    this.startupWatchdog.stop();
    this.tracks.stop();
    this.playbackRate.reset();
    this.pipeline.destroy();
  }

  private startNextItem(next: VodPlayback, finished: VodPlayback, countdown: boolean): void {
    this.recreateVideoEl();
    this.vod = next;
    const authorized = finished.kind === 'episode' && sameParentalItem(finished, next);
    if (!countdown) {
      this.startQueuedPlayback(next, authorized);
      return;
    }
    this.startUpNextCountdown(authorized);
  }

  private startUpNextCountdown(authorized: boolean): void {
    this.upNext.start(
      authorized,
      () => this.osd.render(),
      () => this.playNextItem(),
    );
    this.osd.show();
    show(this.container);
  }

  // Locks changed: a title offered next may be concealed now.
  refreshUpNext(): void {
    if (!this.upNext.isRunning()) {
      this.updateUpNextPrompt();
      return;
    }
    if (!this.vod || !queuedItemConcealed(this.vod)) return;
    const next = upNextPlayback(this.vod);
    if (!next) {
      this.cancelNextItem();
      return;
    }
    this.upNext.clear();
    this.vod = next;
    this.startUpNextCountdown(false);
  }

  private playNextItem(): void {
    if (this.upNextPromptVisible()) {
      this.onEnded();
      return;
    }
    const next = this.vod;
    if (!next || !this.upNext.isRunning()) return;
    // The session can end before its timer says so; the PIN prompt would name
    // the title.
    if (queuedItemConcealed(next)) {
      this.refreshUpNext();
      return;
    }
    this.startQueuedPlayback(next, this.upNext.authorized);
  }

  private startQueuedPlayback(next: VodPlayback, authorized: boolean): void {
    log.debug('Up next starting', 'event=parental.upnext', `kind=${next.kind}`,
      `sameItem=${String(authorized)}`);
    this.upNext.clear();
    if (authorized) {
      this.playVodResolved(next);
      return;
    }
    // A locked next item waits for the PIN off the player, as a live resume
    // does, so cancelling the prompt can't strand a blank up-next screen.
    if (!this.authorizeVod(next, () => this.playVodResolved(next))) this.cancelNextItem();
  }

  // CH+/CH- (and the OSD skip buttons) step through a series as they step
  // through channels. The episode left keeps its point; the series' place
  // follows to the one started, which resumes from its own point.
  skipEpisode(step: 1 | -1): boolean {
    const v = this.vod;
    if (!v || v.kind !== 'episode') return false;
    // Counting down to the next episode, or prompting for it in the credits:
    // forward starts it now.
    if (this.upNext.isRunning() || (step > 0 && this.upNextPromptVisible())) {
      if (step < 0) return false;
      this.playNextItem();
      return true;
    }
    const next = skippedEpisode(v, step);
    if (!next) return false;
    this.osd.setUpNextPrompt(0);
    // The first press leaves the episode at once; later ones only move the
    // target, so a run of presses opens one stream.
    if (!this.episodeSkip.isSettling()) {
      this.vodLimit = undefined;
      this.vodProxy = undefined;
      this.vodRestartPaused = false;
      this.saveVodResume({ advance: step > 0 });
      this.releaseStream();
      this.pendingResumeSecs = 0;
      this.pendingSeekTarget = null;
      this.vodInfo = null;
      this.vodRetry.reset();
      this.recreateVideoEl();
      this.episodeSkip.origin = v;
    }
    this.vod = next;
    this.showOSD();
    this.episodeSkip.settle(() => this.startSkippedEpisode());
    return true;
  }

  private startSkippedEpisode(): void {
    const next = this.vod;
    const origin = this.episodeSkip.origin;
    this.episodeSkip.clear();
    if (!next || !origin) return;
    if (sameParentalItem(origin, next)) {
      this.playVodResolved(next);
      return;
    }
    this.vod = null;
    if (!this.authorizeVod(next, () => this.playVodResolved(next))) {
      this.stop();
      next.onBack();
    }
  }

  private cancelNextItem(): void {
    if (this.upNextPromptVisible()) {
      this.upNextTiming = 'off';
      this.osd.setUpNextPrompt(0);
      return;
    }
    if (!this.upNext.isRunning() && this.playbackActive) return;
    const back = this.vod?.onBack;
    this.stop();
    back?.();
  }

  private loadStream(url: string, extras: Record<string, string> | null, opts?: PipelineLoadOptions): void {
    this.movieFileLoadStarted = false;
    this.tsLiveReported = false;
    this.tsSeekLanded = null;
    this.tsSeekFrom = null;
    this.tsSeekMissed = false;
    if (!this.vod && !this.catchupInfo && !this.movieFile) this.liveSession += 1;
    this.aspect.beginLoad(this.livePreviewMode);
    if (!opts?.reload) {
      this.aspect.loadPreference();
      this.proxyReopened = false;
      this.channelPlayed = false;
      this.reopenResume = false;
    }
    this.loadPlayed = false;
    this.tracks.resetForLoad(opts?.reload === true);
    this.vodTracksLatePending = false;
    this.manifestVariants = [];
    this.qualityTiers = this.keptQualityTiers ?? [];
    this.keptQualityTiers = null;
    this.userPaused = false;
    this.startupPending = true;
    this.liveStartPending = true;
    this.startupWatchdog.stop();
    this.streamUrl = url;
    this.preview.stop();
    this.previewUrl = null;
    const playlistIds = opts?.direct
      ? this.vod ? [this.vod.accountId] : []
      : this.currentChannel?.playlistIds ?? [];
    const limit = connectionLimit(playlistIds);
    if (opts?.direct && this.vodProxy) opts = { ...opts, vodProxy: this.vodProxy, proxyLimit: limit };
    else if (connectionPolicy(limit).singleConnection) opts = { ...opts, singleConnection: true };
    this.pipeline.load(url, extras, opts);
    // Only the live preview reports a rect; every other entry is full screen,
    // and a rect left from an earlier preview would shrink the Luna picture.
    // After load, so the outgoing pipeline is already gone.
    if (!this.livePreviewMode) this.pipeline.setLunaDisplay('full');
  }

  /**
   * A stream that never produced a frame. `unsupported` means the element
   * rejected every source it was offered — a reload would re-offer the same one,
   * so surface it. A `timeout` on live/catch-up belongs to the stall watchdog,
   * whose in-place reload can still recover a transient failure; record it and
   * leave that recovery alone.
   */
  private onStartupFailure(
    failure: StartupFailure,
    probe: StartupProbe,
    elapsedMs: number,
  ): void {
    const v = this.videoEl;
    const source = v?.querySelector('source');
    const declaredType = source?.getAttribute('type') ?? '';
    // A source rejected on its declared type never becomes currentSrc.
    const url = this.pipeline.lunaStreamUrl() || elementSrc(v) || source?.getAttribute('src') ||
      this.vod?.url || this.currentChannel?.url || '';
    const deferred = failure === 'timeout' && !this.vod;
    const detail = [
      `reason=${failure}`,
      `handled=${deferred ? 'deferred' : 'error'}`,
      `elapsedMs=${String(elapsedMs)}`,
      `ready=${String(probe.readyState)}`,
      `network=${String(probe.networkState)}`,
      `type=${declaredType || '(none)'}`,
      `extension=${extFromUrl(url) || '(none)'}`,
      `canPlayType=${declaredType && v ? v.canPlayType(declaredType) || '(rejected)' : 'n/a'}`,
      `url=${diagnosticStreamUrl(url)}`,
    ];
    if (deferred) {
      log.warn('Stream produced no frame', 'event=playback.startup.failed',
        this.playbackLabel(), ...detail);
      this.escalateStartup();
      return;
    }
    // On webOS a VOD reconnect reload the server still refuses ends here, not
    // in an error event; the reconnect's own events report that attempt.
    if (!this.vod || !this.vodRetry.reloading) {
      log.error('Stream never started', 'event=playback.startup.failed',
        this.playbackLabel(), ...detail);
    }
    if (this.escalateStartup()) return;
    this.startupPending = false;
    // A live source that already played on this channel failed its reload:
    // the server is away, not the format, so the reconnect budget applies.
    const reconnect = this.channelPlayed && this.liveSessionActive && !this.catchupInfo && !this.vod;
    this.onError(reconnect ? undefined : 'unsupported');
  }

  private applyPipelineManifest(manifest: PipelineManifest): void {
    this.manifestVariants = manifest.variants;
    // The menu shows the Video Quality row once a stream names its variants.
    const tiersChanged = manifest.qualityTiers.length !== this.qualityTiers.length;
    this.qualityTiers = manifest.qualityTiers;
    this.tracks.applyManifest(manifest);
    this.refreshOsd();
    if (tiersChanged) this.onPlaybackStateChanged();
  }

  // A channel with HTTP headers that never started moves to the next step
  // the setting allows: the element, Media service, then the local proxy.
  // With no step left, a URI-transport TS replays over PLEX.
  private escalateStartup(): boolean {
    if (!this.startupPending) return false;
    if (!this.pipeline.escalate() && !(this.playingTs() && this.pipeline.retryTsOnPlex())) return false;
    this.startupWatchdog.start();
    if (this.liveSessionActive && !this.catchupInfo && isWebOS()) this.stallWatchdog.resume();
    return true;
  }

  // A live TS that lost its connection on URI soon after it started reloads
  // over PLEX at once, not through the reconnect budget. Only a live stream's
  // early end is a lost connection; a finite one may end. A promoted `.ts`
  // counted as live until its length read, which is what opens the extra
  // connection, so it keeps the reload unless it played to its end.
  private reloadLiveTsOverPlex(): boolean {
    if (!this.playbackActive || this.hidden || this.wasPlayingBeforeHide || this.liveFailure
        || !this.playingTs() || this.atMovieEnd() || !this.pipeline.noteTsFailure()) return false;
    this.reloadCurrentStream();
    return true;
  }

  // A live channel, or a `.ts` channel that turned out to be a movie file:
  // both may lose a connection the TV's length read took.
  private playingTs(): boolean {
    return this.playingLive() || (this.promotedTs && this.liveSessionActive);
  }

  private atMovieEnd(): boolean {
    const v = this.videoEl;
    return this.promotedTs && !!v && Number.isFinite(v.duration) && v.currentTime >= v.duration - 1;
  }

  // A live channel, which a lost connection may drop; catch-up, VOD, and movie
  // files keep their own retries.
  private playingLive(): boolean {
    return this.liveSessionActive && !this.catchupInfo && !this.vod && !this.isMovieFile();
  }

  private notePlayed(): void {
    if (this.catchupSession?.heldClock && !this.liveFailure && !this.pipeline.isSourcePending()) {
      this.catchupSession.heldClock = null;
    }
    const recovered = !this.loadPlayed && this.playingLive() && this.stallWatchdog.currentReloadCount() > 0;
    this.loadPlayed = true;
    this.channelPlayed = true;
    if (recovered) this.refreshOsd();
    if (this.videoEl) this.logMovieFileMiss(this.videoEl);
  }

  // A header channel that no step started since the user's load.
  private chainUnstarted(): boolean {
    return !this.channelPlayed && this.pipeline.isHeaderChain();
  }

  // A proxy session the service expired, or lost, fails a stream that had
  // played: one fresh session resumes it where it was. Xtream VOD plays
  // direct, never through the proxy.
  private reopenProxy(): boolean {
    if (this.startupPending || !this.loadPlayed || this.proxyReopened || this.vod || !this.currentChannel
        || !this.pipeline.isProxied()) return false;
    this.proxyReopened = true;
    const v = this.videoEl;
    const position = this.pendingSeekTarget ?? v?.currentTime ?? 0;
    if (position > 0 && (this.catchupInfo || (v && Number.isFinite(v.duration)))) {
      this.pendingResumeSecs = Math.max(this.pendingResumeSecs, position);
      this.reopenResume = true;
    }
    log.warn('Reopening the local proxy session', 'event=playback.proxy.reopen', this.playbackLabel());
    this.reloadCurrentStream();
    return true;
  }

  private recoverVodProxy(): void {
    const route = this.vodProxy;
    if (!this.vod || !route || route.direct || this.vodSuspended || this.vodRetry.pending) return;
    if (!this.loadPlayed || route.reopened) route.direct = true;
    else route.reopened = true;
    this.vodRestartPaused = this.userPaused || this.vodRestartPaused;
    this.reloadVod(this.vod, true);
  }

  private onError(reason?: 'unsupported', checked = false): void {
    if (!this.playbackActive || this.wasPlayingBeforeHide || this.vodSuspended || this.liveFailure) return;
    if (this.hidden && !this.vod) {
      // A paused live/catch-up stream kept alive while hidden errored; tear it
      // down now and re-tune once visible, preserving progress and pause state.
      this.suspendCurrentChannel();
      return;
    }
    if (this.errorAdvanceTimer !== null || this.vodRetry.pending) return;
    if (this.vod && this.vodProxy && !checked && this.pipeline.isProxied() && !this.vodSuspended) {
      const load = this.pipeline.currentLoadToken();
      if (this.vodProxyCheck === load) return;
      this.vodProxyCheck = load;
      void this.pipeline.checkVodProxy().then(status => {
        if (load !== this.pipeline.currentLoadToken()) return;
        this.vodProxyCheck = -1;
        if (!status?.alive || (!this.loadPlayed && !status.lastStatus)) this.recoverVodProxy();
        else this.onError(reason, true);
      });
      return;
    }
    if (this.escalateStartup()) return;
    if (this.reopenProxy()) return;
    if (this.liveSessionActive) {
      this.livePlaybackStatus = 'error';
      this.onPlaybackStateChanged();
    }
    this.cancelLiveHistoryTimer();
    if (this.vod) {
      if (this.retryVod(this.vod)) return;
      const v = this.vod;
      this.vod = null;            // so stop() won't overwrite/wipe the resume point on error
      log.warn('VOD playback error', 'event=playback.vod.error',
        this.playbackLabel(), v.title);
      this.stop();
      showToast(t('player.unableToPlay'));
      v.onBack();
      return;
    }
    const session = this.catchupSession;
    if (this.catchupInfo && session && this.currentChannel?.catchup === 'xtream' &&
        !session.variantConfirmed) {
      const sources = this.xtreamCatchupSources(this.currentChannel);
      const nextIndex = session.sourceIndex + 1;
      if (nextIndex < sources.length) {
        this.pendingResumeSecs = Math.max(0, this.catchupResumePosition() - session.offset);
        session.sourceIndex = nextIndex;
        session.variantConfirmed = false;
        log.warn('Xtream catch-up failed; trying the next endpoint',
          'event=xtream.catchup.variant.attempted',
          `variant=${sources[nextIndex].kind}`,
          `attempt=${nextIndex + 1}`,
          `total=${sources.length}`,
          this.playbackLabel());
        this.osd.updateMessage(t('player.retryingCatchup'));
        const reload = this.recoveringCatchup();
        this.recreateVideoEl();
        this.videoEl?.classList.add('active');
        this.loadStream(
          this.resolveStreamUrl(this.currentChannel, this.catchupInfo),
          this.currentChannel.extras,
          { headers: channelHttpHeaders(this.currentChannel), reload },
        );
        return;
      }
      const current = sources[session.sourceIndex];
      log.warn(
        'Xtream catch-up endpoint variants exhausted',
        'event=xtream.catchup.variant.failed',
        `variant=${current?.kind || 'unknown'}`,
        `attempt=${session.sourceIndex + 1}`,
        `total=${sources.length}`,
        this.playbackLabel(),
      );
    }
    const v = this.videoEl;
    log.error('Video playback error', 'event=playback.video.error',
      this.playbackLabel(),
      v ? this.mediaState(v) : 'no video element',
      v?.error ? { code: v.error.code, message: v.error.message } : 'no error info',
      '| channel:', this.currentChannel?.name,
      '| url:', diagnosticStreamUrl(this.pipeline.lunaStreamUrl() || elementSrc(v)
        || this.currentChannel?.url || ''));
    // webOS can report a transient manifest failure as an unsupported format
    // even on a watchdog reload of a catch-up that already decoded frames.
    const retryCatchup = this.recoveringCatchup() && !this.userPaused;
    if (retryCatchup || (this.liveSessionActive && !this.catchupInfo && reason !== 'unsupported')) {
      this.reconnectLive();
      return;
    }
    this.failLive('playback_error');
  }

  // A live stream has no end, so its ended is a lost connection, handled
  // like onError's. The stall watchdog never sees it: an ended element
  // reports paused.
  private onLiveEnded(): void {
    if (this.wasPlayingBeforeHide || this.liveFailure) return;
    if (this.hidden) {
      this.suspendCurrentChannel();
      return;
    }
    if (this.errorAdvanceTimer !== null) return;
    if (this.escalateStartup() || this.reopenProxy()) return;
    log.warn('Live stream ended', 'event=playback.live.ended', this.playbackLabel());
    this.cancelLiveHistoryTimer();
    this.reconnectLive();
  }

  private reconnectLive(): void {
    this.cancelResync();
    this.stallWatchdog.pause();
    this.errorRetryPending = true;
    this.livePlaybackStatus = 'buffering';
    this.onPlaybackStateChanged();
    this.osd.updateMessage(t('player.reconnecting'));
    const delayMs = this.liveReconnectDelayMs();
    const load = this.pipeline.currentLoadToken();
    const retry = () => {
      if (this.catchupSession && this.scrub) {
        this.errorAdvanceTimer = setTimeout(retry, CONFIG.PLAYER.SEEK_COMMIT_DELAY);
        return;
      }
      this.cancelErrorAdvance();
      if (this.pipeline.currentLoadToken() !== load) {
        if (isWebOS()) this.stallWatchdog.resume();
        return;
      }
      if (this.stallWatchdog.recoverFromError() && isWebOS()) {
        this.stallWatchdog.resume();
      }
    };
    this.errorAdvanceTimer = setTimeout(retry, delayMs);
  }

  // Another channel is not what the user picked, and a server that refused
  // this one, as over a connection limit, refuses the next one too. A
  // catch-up program stays the same way, and a retry resumes where it failed.
  private failLive(reason: string): void {
    // The channel plays live, whatever its archive does with the program on air.
    const session = this.catchupSession;
    if (this.catchupInfo && session?.fromOffset && this.catchupOnAir()) {
      // Paused, it waits where it was rather than playing live.
      if (this.userPaused && session.played && !session.pausedRetry) {
        log.warn('Paused catch-up of the program on air failed; asking again', 'event=catchup.onair.retry',
          `reason=${reason}`);
        session.pausedRetry = true;
        this.restartCatchupAt(this.catchupResumePosition());
        return;
      }
      log.warn('Catch-up of the program on air failed; playing live', 'event=catchup.onair.live',
        `reason=${reason}`, `played=${String(session.played)}`);
      if (!session.played) showToast(t('epg.catchupUnavailable'));
      this.returnToLive();
      return;
    }
    this.markLiveUnavailable(reason);
    this.cancelErrorAdvance();
    this.cancelResync();
    this.liveFailure = this.pipeline.headersTurnedOff() ? 'player.streamErrorHeadersOff' : 'player.streamError';
    // Before the element empties: a retry or the next tune resumes here.
    this.saveChannelResume();
    if (this.catchupInfo) {
      this.saveCatchupProgress();
      const position = this.catchupResumePosition();
      if (this.catchupSession) this.catchupSession.heldClock = { position, duration: this.previewDuration() };
      this.catchupInfo = { ...this.catchupInfo, resumeSecs: position };
    }
    this.releaseStream();
    this.emptyVideoEl();
    this.manifestVariants = [];
    this.qualityTiers = [];
    this.livePlaybackStatus = 'error';
    this.onPlaybackStateChanged();
    this.showOSD();
  }

  // A retry is a fresh tune of the same channel: new generation, budgets, and
  // health. Backgrounding relocks parental controls, so it asks again.
  private retryLive(): void {
    const channel = this.currentChannel;
    if (!channel) return;
    const index = this.currentIndex;
    const catchup = this.catchupInfo ?? undefined;
    this.authorizeLive(channel, () => {
      if (this.currentChannel === channel && this.liveFailure) this.playResolved(channel, index, catchup);
    }, this.livePreviewMode, true);
  }

  private markLiveUnavailable(reason: string): void {
    if (!this.currentChannel || this.catchupInfo || this.vod) return;
    void ChannelHealthService.recordPlaybackFailure(this.currentChannel, reason)
      .then(() => this.onChannelHealthChanged())
      .catch(err => log.error(
        'Channel health playback update failed',
        'event=channel.health.playback.write.failed',
        err,
      ));
  }

  private markTrackedLiveHealthy(): void {
    if (!this.currentChannel || this.catchupInfo || this.vod
        || this.healthSuccessGeneration === this.playbackGeneration) return;
    this.healthSuccessGeneration = this.playbackGeneration;
    const latencyMs = Math.max(0, Date.now() - this.healthStartedAt);
    void ChannelHealthService.recordPlaybackSuccess(this.currentChannel, latencyMs)
      .then(changed => {
        if (changed) this.onChannelHealthChanged();
      })
      .catch(err => log.error(
        'Channel health playback update failed',
        'event=channel.health.playback.write.failed',
        err,
      ));
  }

  showOSD(): void {
    if (this.livePreviewMode) return;
    this.osd.show();
  }

  resetOsdTimer(): void {
    if (this.playbackOsdVisible()) this.osd.resetTimer();
  }

  onPanelDismissedByKey(): void {
    // The next OK must not seek to a position behind the dismissed panel.
    this.osd.clearPointer();
    this.resetOsdTimer();
  }

  private selectPlayback(): void {
    if (this.commitScrub()) return;
    const pointer = this.osd.pointerPosition();
    if (this.osd.seekAtPointer(pointer.x, pointer.y)) return;
    if (this.vod && this.vodRetry.waitsForPlay && !this.osd.isVisible()) {
      this.showOSD();
      return;
    }
    if (this.vod && this.holdVodReconnect()) return;
    if (this.movieEnded || this.playbackOsdVisible()) this.pauseToggle();
    else this.showOSD();
  }

  private stepPlayback(action: 'left' | 'right'): void {
    if (!this.playbackOsdVisible()) return;
    if (this.seekable() || this.liveSeek()) this.scrubBy(action === 'left' ? -1 : 1);
    else this.osd.resetTimer();
  }

  // Live goes to an end of its window, and a program on air forward to live,
  // unless that key corrects a pending step back. The rest steps like Left and
  // Right, also with the OSD hidden, but not under an open panel.
  private seekByKey(action: 'rewind' | 'fast_forward'): void {
    const back = action === 'rewind';
    if (this.vod || this.isMovieFile() || (this.catchupInfo && (back || this.scrub || !this.catchupOnAir()))) {
      if (this.canAutoRevealOsd() && !this.osd.showsMessage()) this.scrubBy(back ? -1 : 1);
    } else if (back) {
      this.goToOldest();
    } else {
      this.goToLive();
    }
  }

  handleOsdKey(action: Action): boolean {
    if (this.osd.handlePromptKey(action)) return true;
    // Let the player's Back path cancel the target before leaving the controls.
    if (action === 'back' && this.scrub) return false;
    // Live keeps Up/Down for channel changes. VOD has no channels.
    return this.osd.handleControlKey(action, this.isVod());
  }

  getVideoElement(): HTMLVideoElement | null { return this.videoEl; }

  isInLivePreview(): boolean { return this.livePreviewMode; }

  enterLivePreview(): void {
    if (this.livePreviewMode) return;
    if (this.liveSessionActive) this.rememberLiveAudio();
    this.liveAudio.enterPreview();
    this.livePreviewMode = true;
    this.dropScrub();
    this.hideOSD();
    hide(this.container);
    const win = this.liveDvrWindow();
    if (win && !dvrState(
      win, this.videoEl?.currentTime ?? win.end, CONFIG.PLAYER.DVR_LIVE_EDGE,
    ).atLiveEdge) {
      this.seekTo(win.end, false);
    }
  }

  /** Where the picture belongs: a preview slot rect, or null for full screen. */
  setVideoDisplay(rect: Rectangle | null): void {
    if (!rect) {
      this.pipeline.setLunaDisplay('full');
      this.aspect.place('full');
      return;
    }
    // setDisplayWindow takes the 1920x1080 app space.
    const scale = window.innerWidth > 0
      ? CONFIG.PLAYER.LUNA_MEDIA_DISPLAY_WIDTH / window.innerWidth : 1;
    const display = {
      x: rect.left * scale,
      y: rect.top * scale,
      width: rect.width * scale,
      height: rect.height * scale,
    };
    this.pipeline.setLunaDisplay(display);
    this.aspect.place({
      x: Math.round(display.x), y: Math.round(display.y),
      width: Math.round(display.width), height: Math.round(display.height),
    });
  }

  exitLivePreview(): void {
    if (!this.livePreviewMode) return;
    this.livePreviewMode = false;
    this.liveAudio.restore(this.videoEl);
    if (this.liveFailure) this.showOSD();
  }

  onPreviewProgressChange(listener: (position: number, duration: number) => void): void {
    this.onPreviewProgress = listener;
  }

  private previewDuration(): number {
    if (this.catchupSession?.heldClock) return this.catchupSession.heldClock.duration;
    const duration = this.playbackDuration();
    return Number.isFinite(duration) && duration > 0 ? duration : this.catchupDuration();
  }

  getLivePlaybackSnapshot(): LivePlaybackSnapshot | null {
    if ((!this.liveSessionActive && !this.previewCatchup) || !this.currentChannel || !this.videoEl || this.vod) return null;
    return {
      channel: this.currentChannel,
      ...(this.catchupInfo ? { catchup: {
        info: this.catchupInfo, position: this.catchupResumePosition(), duration: this.previewDuration(),
      } } : {}),
      muted: this.liveAudio.isMuted(this.videoEl),
      status: this.livePlaybackStatus,
      failure: this.liveFailure ? t(this.liveFailure) : null,
    };
  }

  togglePreviewMute(): void {
    if (!this.livePreviewMode || (!this.liveSessionActive && !this.previewCatchup) || !this.videoEl) return;
    this.liveAudio.togglePreview(this.videoEl);
    this.onPlaybackStateChanged();
  }

  private rememberLiveAudio(): void {
    if (this.videoEl) this.liveAudio.remember(this.videoEl, this.livePreviewMode);
  }

  /** The live DVR window (seekable timeshift) when playing live with a usable
   *  retained window; null for catch-up VOD or a non-DVR live stream. */
  private liveDvrWindow(): DvrWindow | null {
    const v = this.videoEl;
    if (!v || this.catchupInfo) return null;
    return this.liveDvr.window(v);
  }

  isLiveDvr(): boolean {
    return !!this.liveDvrWindow();
  }

  /** Where a live seek may go: the DVR window, reaching back to the start of
   *  the program on air when its archive can play it from there, which a
   *  seek before the DVR window then does. Without a DVR window, the
   *  program's seconds stand in for media times, and now is the live edge. */
  private liveSeek(): LiveSeek | null {
    const dvr = this.liveDvrWindow();
    const channel = this.currentChannel;
    const programme = channel && this.liveSessionActive && !this.catchupInfo && !this.vod
      && !this.isMovieFile() ? startOverProgramme(channel) : null;
    // Anchor the archive to the same segment edge as the preview, not the time of the click.
    const edgeAt = dvr ? this.liveDvr.edgeAt(dvr.end, !!this.videoEl && !this.videoEl.paused) : Date.now();
    if (!programme) return dvr ? { win: dvr, dvr, edgeAt, programme: null, aired: 0 } : null;
    const aired = (edgeAt - programme.start.getTime()) / 1000;
    if (dvr) {
      // A live edge lags now, so a window about as long as the program aired holds its start.
      const holds = aired <= dvr.length + CONFIG.PLAYER.START_OVER_LIVE_GAP;
      const win = holds ? dvr : { start: dvr.end - aired, end: dvr.end, length: aired };
      return { win, dvr, edgeAt, programme, aired };
    }
    // A part must end at least the gap behind now, as an archive lags live.
    if (aired <= CONFIG.PLAYER.START_OVER_LIVE_GAP) return null;
    return { win: { start: 0, end: aired, length: aired }, dvr: null, edgeAt, programme, aired };
  }

  // An Xtream account's archive decides what can start over. It loads when a
  // seek may need it, not on every tune, and again once its cache expires.
  private warmArchive(): void {
    const channel = this.currentChannel;
    if (!channel || this.catchupInfo || this.vod || !channel.catchupAccountId || !channel.catchupStreamId
        || !catchupStartsOver(channel) || XtreamArchiveService.getCached(channel) !== undefined) return;
    // A listing that failed is not cached; ask again only after a while.
    const key = channelKey(channel);
    const now = Date.now();
    if (now - (this.archiveAskedAt.get(key) ?? -Infinity) < CONFIG.PLAYER.START_OVER_ARCHIVE_RETRY) return;
    this.archiveAskedAt.forEach((at, asked) => {
      if (now - at >= CONFIG.PLAYER.START_OVER_ARCHIVE_RETRY) this.archiveAskedAt.delete(asked);
    });
    this.archiveAskedAt.set(key, now);
    XtreamArchiveService.load(channel, 'player').catch(() => {});
  }

  // The live position in its seek window: the edge, without a DVR window.
  private seekPosition(seek: LiveSeek | null): number {
    return seek && !seek.dvr ? Math.max(0, seek.win.end - this.liveDvr.lag() / 1000) : this.playbackPosition();
  }

  // Live without a DVR window, which can pause but not seek: it falls behind
  // by the time it stays paused.
  private plainLive(): boolean {
    return this.liveSessionActive && !this.movieFile && !this.demotedTs && !this.vod && !this.catchupInfo
      && !this.liveDvrWindow();
  }

  // Plays the program on air from its archive, `offset` seconds in.
  private startOverAt(programme: Programme, offset: number): void {
    const channel = this.currentChannel;
    if (!channel) return;
    const catchup = startOverCatchup(channel, programme, Math.floor(Math.max(0, offset)));
    // From the live preview it plays full screen, as any catch-up does.
    if (this.livePreviewMode) this.play(this.currentIndex, catchup, undefined, false);
    else this.playResolved(channel, this.currentIndex, catchup);
  }

  /** Seekable while the OSD (the seek UI) shows: catch-up VOD, or live DVR. */
  canSeek(): boolean {
    return this.osd.isVisible() && this.seekable();
  }

  // An archive can back the program bar even without a DVR window.
  private canPointerSeek(): boolean {
    return this.canSeek() || (this.osd.isVisible() && !!this.liveSeek());
  }

  /** Where a seek from the phone may land: the position now, the earliest
   *  point, the latest, whether the latest is the live edge, and whether it
   *  plays there, as the OSD's LIVE says. Null when what plays can't be
   *  sought; 'loading' while a movie, an episode, or a catch-up has no
   *  length yet. One whose length never ends, or that failed, can't be. */
  seekState(): { position: number; start: number; end: number; live: boolean; atLive: boolean } | 'loading' | null {
    if (!this.playbackActive || this.upNext.isRunning()) return null;
    this.warmArchive();
    const v = this.videoEl;
    const seek = this.liveSeek();
    if (!this.seekable() && !seek) {
      const pending = (this.vod || this.catchupInfo || this.movieFile) && !this.liveFailure && !!v
        && (Number.isNaN(v.duration) || v.readyState < HTMLMediaElement.HAVE_METADATA);
      return pending ? 'loading' : null;
    }
    const range = this.seekRange();
    if (!range) return null;
    // A seek still pending counts where it goes, as the OSD's LIVE badge reads it.
    const position = this.seekPosition(seek);
    return {
      position, start: range.min, end: range.max, live: !!seek,
      atLive: !!seek && dvrState(seek.win, position, CONFIG.PLAYER.DVR_LIVE_EDGE).atLiveEdge,
    };
  }

  /** A seek from the phone: the OSD shows it full screen, not over a preview. */
  seekFromPhone(position: number): boolean {
    const state = this.seekState();
    if (!state || state === 'loading') return false;
    return this.seekTo(position, !this.livePreviewMode) !== null;
  }

  private seekable(): boolean {
    const v = this.videoEl;
    if (!v) return false;
    if (this.vod) return Number.isFinite(v.duration) && v.duration > 0;
    if (this.catchupInfo && this.catchupSession?.fromOffset) return this.catchupDuration() > 0;
    if (this.catchupInfo) return Number.isFinite(v.duration) && v.duration > 0;
    return this.isMovieFile() || this.isLiveDvr();
  }

  // A playlist channel playing one movie file seeks like VOD once its length
  // is known; a live stream is never named as one, and the length cap keeps
  // out one that reports a placeholder duration anyway.
  private isMovieFile(): boolean {
    const v = this.videoEl;
    // A file URL that serves HLS or DASH plays through an MSE library, whose
    // live streams can report a growing finite duration.
    return this.movieFile && !this.catchupInfo && !!v && this.hasMovieLength(v);
  }

  private hasMovieLength(v: HTMLVideoElement): boolean {
    return !this.pipeline.isMseActive()
      && Number.isFinite(v.duration) && v.duration > 0
      && v.duration <= CONFIG.PLAYER.MOVIE_FILE_MAX_DURATION;
  }

  // Its ended is the file's end, even when the TV never reported a length
  // (Luna without one in sourceInfo); a placeholder length is a live stream.
  // hls.js and Shaka end a stream only at its real end, but mpegts.js also
  // ends a live one whose server closed the connection. A `.ts` that turned
  // live because it could not seek still plays a file.
  private endsAsFile(): boolean {
    const v = this.videoEl;
    if (this.demotedTs) return true;
    if (!this.movieFile || this.catchupInfo || !v) return false;
    if (this.pipeline.isMseActive()) return true;
    return this.isMovieFile() || (!Number.isFinite(v.duration) && !this.pipeline.isMpegtsActive());
  }

  // Promotes a `.ts` candidate whose file the TV can seek end to end, and
  // turns one back if a reload reports a live length. True on a change.
  private reconcileMovieFile(v: HTMLVideoElement): boolean {
    if (this.catchupInfo) return false;
    // A channel that could not seek this session plays live, but its file
    // still ends like one.
    const ch = this.currentChannel;
    if (!this.demotedTs && !this.movieFile && !this.movieFileCandidate && ch
        && this.unseekableTsKeys.has(channelKey(ch)) && this.isTsMovieLength(v)) {
      this.demotedTs = true;
    }
    if (this.movieFileCandidate && this.movieFileLoadStarted && v.readyState >= HTMLMediaElement.HAVE_METADATA
        && this.reportsLive(v)) {
      this.tsLiveReported = true;
    }
    if (this.movieFileCandidate && this.movieFileLoadStarted && this.isTsMovieLength(v) && !this.liveEndLength(v)) {
      this.movieFileCandidate = false;
      this.movieFile = true;
      this.promotedTs = true;
      // A pause taken while it still counted as live leaves no live lag.
      this.liveDvr.joinLive();
      this.stopDvrPauseTick();
      log.info('ts channel is a movie file', 'event=playback.movie_file.ts outcome=file',
        'duration=' + Math.round(v.duration));
      return true;
    }
    if (this.promotedTs && v.readyState >= HTMLMediaElement.HAVE_METADATA
        && (this.reportsLive(v) || (Number.isFinite(v.duration) && !this.isTsMovieLength(v)))) {
      this.promotedTs = false;
      this.movieFile = false;
      this.movieFileCandidate = true;
      this.pendingResumeSecs = 0;
      this.liveSession += 1;
      log.info('ts channel turned live', 'event=playback.movie_file.ts outcome=live reason=reload');
      return true;
    }
    return false;
  }

  // The length a live `.ts` that played reports when its server ends it
  // cleanly: about as far as it played, unlike a file's length settling late.
  private liveEndLength(v: HTMLVideoElement): boolean {
    return this.tsLiveReported && this.loadPlayed
      && v.duration - v.currentTime <= CONFIG.PLAYER.TS_LIVE_END_SLACK_SECS;
  }

  // A finite length a movie has, which the TV can seek through end to end.
  private isTsMovieLength(v: HTMLVideoElement): boolean {
    return this.hasMovieLength(v) && v.duration >= CONFIG.PLAYER.TS_MOVIE_FILE_MIN_DURATION && this.seeksWholeFile(v);
  }

  // A `.ts` that turned live because it could not seek still plays a file,
  // whose end sits frozen until its data runs out; ended comes then.
  private atDemotedTsEnd(): boolean {
    const v = this.videoEl;
    return this.demotedTs && !!v && Number.isFinite(v.duration) && v.currentTime >= v.duration - 1;
  }

  // Luna reports Infinity until its source info arrives, so there Infinity
  // is live only after it; webOS 4's 0 with nothing seekable is live too.
  private reportsLive(v: HTMLVideoElement): boolean {
    if (v.duration === Infinity) return !this.pipeline.isLunaActive() || this.pipeline.lunaHasSourceInfo();
    return v.duration === 0 && (!v.seekable || v.seekable.length === 0);
  }

  // A `.ts` with a length that still plays live is what a "can't seek this
  // movie" report needs; a live length (Infinity or 0) is routine.
  private logMovieFileMiss(v: HTMLVideoElement): void {
    // The desktop preview plays `.ts` through mpegts.js, which stays live.
    // A live `.ts` that ended reports a length too, which is routine.
    if (!this.movieFileCandidate || !this.loadPlayed || this.liveEndLength(v) || this.movieFileMissLogged
      || this.pipeline.isMseActive()
      || !Number.isFinite(v.duration) || v.duration <= 0) return;
    this.movieFileMissLogged = true;
    const s = v.seekable;
    const seekableEnd = s && s.length > 0 ? s.end(s.length - 1) : 0;
    const reason = v.duration > CONFIG.PLAYER.MOVIE_FILE_MAX_DURATION ? 'too_long'
      : v.duration < CONFIG.PLAYER.TS_MOVIE_FILE_MIN_DURATION ? 'too_short' : 'unseekable';
    log.info('ts channel stays live', `event=playback.movie_file.ts outcome=live reason=${reason}`,
      'duration=' + Math.round(v.duration), 'seekableEnd=' + Math.round(seekableEnd));
  }

  private seeksWholeFile(v: HTMLVideoElement): boolean {
    const s = v.seekable;
    return !!s && s.length > 0 && s.end(s.length - 1) >= v.duration * 0.9;
  }

  // A seek bar on a `.ts` whose server ignores Range (or a Luna seek that
  // never lands) moves nothing, so a promoted `.ts` whose seek snaps back,
  // or misses twice in a row, turns live for this play and drops its
  // resume point.
  private tsSeekFailed(el: HTMLVideoElement): boolean {
    if (!this.promotedTs || el !== this.videoEl) return false;
    if (this.pipeline.lunaSeekFailures() >= 2) return true;
    const target = this.pendingSeekTarget;
    if (target === null || Math.abs(el.currentTime - target) <= 1) {
      this.tsSeekMissed = false;
      return false;
    }
    if (this.tsSeekMissed) return true;
    this.tsSeekMissed = true;
    return false;
  }

  // A seek that lands and then, with no new seek, jumps more than playback
  // explains back to where it was never moved the file.
  private tsSeekSnappedBack(el: HTMLVideoElement): boolean {
    const landed = this.tsSeekLanded;
    if (!landed || !this.promotedTs || el !== this.videoEl || el.seeking) return false;
    const elapsed = landed.at === 0 ? 0 : (Date.now() - landed.at) / 1000;
    if (elapsed > CONFIG.PLAYER.TS_SEEK_CHECK_SECS) {
      this.tsSeekLanded = null;
      return false;
    }
    // Back where it started, give or take what it has played since: a pause
    // or a keyframe short of the target lands elsewhere.
    const t = el.currentTime;
    return Math.abs(t - landed.time) > 2
      && t >= landed.from - 2 && t <= landed.from + elapsed * (el.playbackRate || 1) + 2;
  }

  private demoteUnseekableTs(): void {
    this.promotedTs = false;
    this.demotedTs = true;
    this.movieFile = false;
    this.movieFileCandidate = false;
    this.tsSeekMissed = false;
    this.tsSeekLanded = null;
    this.tsSeekFrom = null;
    this.pendingSeekTarget = null;
    this.dropScrub();
    this.liveSession += 1;
    const ch = this.currentChannel;
    if (ch) {
      this.unseekableTsKeys.add(channelKey(ch));
      StorageService.setChannelResume({ channelKey: channelKey(ch), position: 0, duration: 0, updatedAt: Date.now() });
    }
    log.info('ts channel cannot seek', 'event=playback.movie_file.ts outcome=live reason=seek_failed');
    showToast(t('player.cannotSeek'));
    this.onPlaybackStateChanged();
    if (this.osd.isVisible()) this.osd.render();
  }

  private applyPendingResume(el: HTMLVideoElement): void {
    if ((this.vod || this.catchupInfo || this.movieFile || this.lunaRestore || this.reopenResume) && this.pendingResumeSecs > 0 && Number.isFinite(el.duration) && el.duration > 0) {
      const target = Math.min(this.pendingResumeSecs, el.duration - 1);
      log.info('resume seek', this.videoLabel(el), '| requested:', this.pendingResumeSecs,
        '| target:', target, '| duration:', el.duration);
      if (this.catchupSession) {
        // The new element owns the resume; the old seek can no longer land.
        this.pendingSeekTarget = null;
        this.catchupSession.resumeTarget = this.catchupSession.offset + target;
        this.stallWatchdog.noteSeek();
      }
      // A promoted `.ts` checks that its resume lands, as it does a key seek.
      if (this.promotedTs) {
        this.pendingSeekTarget = target;
        this.tsSeekMissed = false;
        this.tsSeekFrom = el.currentTime;
      }
      el.currentTime = target;
      this.pendingResumeSecs = 0;
      this.reopenResume = false;
    }
  }

  /** The [min, max] media time a seek may land on: the DVR window's playable
   *  span, or the whole VOD/catch-up duration. */
  private seekRange(seek = this.liveSeek()): { min: number; max: number } | null {
    const v = this.videoEl;
    if (!v) return null;
    if (seek && !seek.dvr) return { min: 0, max: seek.win.end };
    if (seek?.dvr) return { min: this.liveSeekMin(seek), max: seek.dvr.end - CONFIG.PLAYER.DVR_GO_LIVE_PAD };
    if (this.catchupSession?.fromOffset) {
      // A program on air plays up to now, and a seek there goes live.
      const max = this.catchupOnAir()
        ? this.catchupAired()
        : this.catchupDuration() - CONFIG.PLAYER.SEEK_END_PAD;
      return { min: 0, max: Math.max(0, max) };
    }
    if (Number.isFinite(v.duration) && v.duration > 0) {
      return { min: 0, max: Math.max(0, v.duration - CONFIG.PLAYER.SEEK_END_PAD) };
    }
    return null;
  }

  // A DVR window can appear or disappear between presses. Its media clock
  // and the archive's program-relative seconds refer to different origins.
  private scrubTarget(seek: LiveSeek | null): number | null {
    const target = this.scrub?.target;
    if (typeof target === 'number') return target;
    if (!target || !seek) return null;
    if (target === 'live') return seek.win.end;
    // Manifest updates move the window in segment-sized jumps, not in wall-clock time.
    if (seek.dvr && target.dvrTime !== undefined) {
      const edge = seek.dvr.end - CONFIG.PLAYER.DVR_GO_LIVE_PAD;
      return Math.max(oldestDvrTarget(seek.dvr), Math.min(edge, target.dvrTime));
    }
    const behind = (seek.edgeAt - target.clockMs) / 1000;
    const time = seek.win.end - behind;
    if (time < this.liveSeekMin(seek) || behind < 0) return null;
    if (!seek.dvr && behind < CONFIG.PLAYER.START_OVER_LIVE_GAP) return null;
    return time;
  }

  /** One Left/Right press: move the pending scrub target by a step that grows
   *  while the direction is held, and (re)arm the commit timer. Reversing
   *  direction restarts the acceleration so the user can fine-tune an overshoot. */
  private scrubBy(dir: 1 | -1): void {
    this.warmArchive();
    const seek = this.liveSeek();
    const range = this.seekRange(seek);
    if (!range) return;
    const prev = this.scrub;
    const from = this.scrubTarget(seek) ?? this.seekPosition(seek);
    // Already at (or past) the bound: a clamp would move the target the
    // opposite way, e.g. Right a few seconds behind the live edge.
    if (dir > 0 ? from >= range.max : from <= range.min) {
      if (this.osd.isVisible()) this.osd.resetTimer();
      return;
    }
    const now = Date.now();
    const since = prev && prev.dir === dir ? prev.since : now;
    const step = scrubStep(now - since, range.max - range.min);
    let target: number | 'live' = Math.max(range.min, Math.min(range.max, from + dir * step));
    // With only an archive, there is no playable point between its end and live.
    if (seek && !seek.dvr && target > range.max - CONFIG.PLAYER.START_OVER_LIVE_GAP) {
      target = dir < 0 ? range.max - CONFIG.PLAYER.START_OVER_LIVE_GAP : 'live';
    }
    this.scrub = {
      target: seek && target !== 'live' ? {
        clockMs: this.liveClockAt(seek, target),
        dvrTime: seek.dvr && target >= oldestDvrTarget(seek.dvr) ? target : undefined,
      } : target,
      dir, since,
    };
    this.stallWatchdog.noteSeek();
    if (this.scrubTimer) clearTimeout(this.scrubTimer);
    // A panel opened meanwhile keeps the OSD down.
    this.scrubTimer = setTimeout(() => this.commitScrub(this.osd.isVisible(), 'timer'), CONFIG.PLAYER.SEEK_COMMIT_DELAY);
    if (this.osd.isVisible()) this.osd.resetTimer(); else this.showOSD();
    this.refreshProgress();
  }

  /** Apply a pending scrub now; returns whether there was one. */
  commitScrub(showControls = true, via: 'ok' | 'timer' = 'ok'): boolean {
    const scrub = this.scrub;
    if (!scrub) return false;
    const seek = this.liveSeek();
    const before = this.seekLogContext(seek);
    const target = this.scrubTarget(seek);
    this.dropScrub();
    if (scrub.target === 'live') {
      this.goToLive();
      this.refreshProgress();
      this.logSeek('commit', via, before, scrub.target);
      return true;
    }
    if (target === null) {
      this.refreshProgress();
      return true;
    }
    const landed = this.seekTo(target, showControls);
    if (landed !== null) this.logSeek('commit', via, before, landed);
    else if (this.vod && (this.vodRetry.pending || this.vodRetry.waitsForPlay)) {
      // The failed element lost its duration. Keep the target for its replacement.
      this.pendingSeekTarget = target;
    }
    return true;
  }

  /** Back while scrubbing: drop the pending target and keep playing where we
   *  were. Returns whether there was a scrub to cancel. */
  cancelScrub(): boolean {
    if (!this.scrub) return false;
    const seek = this.liveSeek();
    const target = this.scrubTarget(seek);
    if (target !== null) this.logSeek('cancel', 'back', this.seekLogContext(seek), target);
    this.dropScrub();
    if (this.osd.isVisible()) this.osd.resetTimer();
    this.refreshProgress();
    return true;
  }

  private dropScrub(): void {
    if (this.scrubTimer) clearTimeout(this.scrubTimer);
    this.scrubTimer = null;
    this.scrub = null;
  }

  /** Seek to a fraction (0..1) of the seekable range (DVR window or VOD duration). */
  private seekToFraction(fraction: number): void {
    const v = this.videoEl;
    if (!v) return;
    const f = Math.max(0, Math.min(1, fraction));
    const seek = this.liveSeek();
    const duration = this.playbackDuration();
    const target = seek ? this.liveSeekTarget(seek, f)
      : Number.isFinite(duration) ? f * duration : null;
    if (target === null) return;
    const before = this.seekLogContext();
    const landed = this.seekTo(target);
    if (landed !== null) this.logSeek('commit', 'pointer', before, landed);
  }

  // The wall-clock time a live media time plays.
  private liveClockAt(seek: LiveSeek, time: number): number {
    return seek.edgeAt - (seek.win.end - time) * 1000;
  }

  // The program on the live bar: the one airing at the playhead, which a
  // timeshift can still hold after the next one has begun.
  private playheadProgramme(seek: LiveSeek | null, epgId: string | null): Programme | null {
    if (!epgId) return seek?.programme ?? null;
    const onAir = EpgService.getNowPlaying(epgId);
    if (!seek) return onAir;
    // A key scrub lays the bar on the program it is headed into.
    const at = this.liveClockAt(seek, this.scrubTarget(seek) ?? this.seekPosition(seek));
    if (onAir && at >= onAir.start.getTime()) return onAir;
    // A gap in the guide there shows the window rather than another program.
    return EpgService.getProgrammeAt(epgId, at);
  }

  private liveEpgId(): string | null {
    const channel = this.currentChannel;
    return channel && !this.catchupInfo ? EpgService.findChannelId(channel, true) : null;
  }

  // The live bar spans the program at the playhead when the guide has it,
  // and the seek window otherwise.
  private liveTimeline(seek: LiveSeek): { origin: number; length: number } | null {
    const programme = this.playheadProgramme(seek, this.liveEpgId());
    if (!programme) return null;
    const length = (programme.stop.getTime() - programme.start.getTime()) / 1000;
    if (length <= 0) return null;
    const aired = (seek.edgeAt - programme.start.getTime()) / 1000;
    return { origin: seek.win.end - aired, length };
  }

  // A point on the program bar before the window's oldest point can't be
  // reached, so it points there, as a click on it lands.
  // The earliest point a live seek lands on.
  private liveSeekMin(seek: LiveSeek): number {
    if (!seek.dvr) return 0;
    return seek.win === seek.dvr ? oldestDvrTarget(seek.dvr) : seek.win.start;
  }

  private liveSeekTarget(seek: LiveSeek, fraction: number, line = this.liveTimeline(seek)): number {
    if (!line) return seek.win.start + fraction * seek.win.length;
    return Math.max(this.liveSeekMin(seek), Math.min(seek.win.end, line.origin + fraction * line.length));
  }

  private liveSeekFraction(seek: LiveSeek, target: number, line = this.liveTimeline(seek)): number {
    if (!line) return dvrState(seek.win, target, CONFIG.PLAYER.DVR_LIVE_EDGE).fraction;
    return Math.max(0, Math.min(1, (target - line.origin) / line.length));
  }

  private seekLogContext(seek = this.liveSeek()): { kind: string; from: number; win: DvrWindow | null } {
    const kind = seek ? (seek.dvr ? 'dvr' : 'program') : this.vod ? 'vod' : this.catchupInfo ? 'catchup'
      : this.isMovieFile() ? 'file' : 'live';
    const from = this.catchupSession?.fromOffset || seek ? this.seekPosition(seek) : this.videoEl?.currentTime ?? 0;
    return { kind, from, win: seek?.win ?? null };
  }

  // A DVR window's media times are opaque, so its seeks also say how far
  // behind live they land.
  private logSeek(
    what: 'commit' | 'cancel',
    via: string,
    { kind, from, win }: { kind: string; from: number; win: DvrWindow | null },
    target: number | 'live',
  ): void {
    const to = target === 'live' ? win?.end ?? from : target;
    log.info(what === 'commit' ? 'Seek' : 'Seek canceled', `event=seek.${what}`, `via=${via}`, `kind=${kind}`,
      `from=${Math.round(from)}`, `to=${Math.round(to)}`,
      ...(win ? [`behind=${Math.round(Math.max(0, win.end - to))}`] : []));
  }

  /** Seek the element; returns the media time it was sent to, or null when
   *  the element has no seekable range yet. */
  private seekTo(time: number, showControls = true): number | null {
    const v = this.videoEl;
    if (!v) return null;
    this.dropScrub();
    this.liveStartPending = false;
    if (this.movieEnded) {
      const target = Math.max(0, Math.min(v.duration - CONFIG.PLAYER.SEEK_END_PAD, time));
      this.restartMovieFile(target);
      return target;
    }
    const seek = this.liveSeek();
    if (seek?.programme) {
      // Before the DVR window, the archive plays the program from there.
      // A DVR window that holds the whole program keeps its own seeks.
      const edge = seek.win.end;
      const oldest = seek.dvr ? oldestDvrTarget(seek.dvr) : edge - 1;
      if (time < oldest && seek.win !== seek.dvr) {
        // An archive lags live: a part that ends at now plays at least the gap.
        const offset = Math.min(seek.aired - (edge - time), seek.aired - CONFIG.PLAYER.START_OVER_LIVE_GAP);
        this.startOverAt(seek.programme, offset);
        return edge - (seek.aired - Math.max(0, offset));
      }
      if (!seek.dvr) {
        // Without a DVR window, a seek forward from behind can only go live.
        if (time > this.seekPosition(seek) && this.liveDvr.lag() > 0) this.goToLive();
        return edge;
      }
    }
    const win = this.liveDvrWindow();
    if (win) {
      // Live DVR: seeking near the end snaps to the live edge (a small pad back
      // so playback does not stall at the tip), while rewinding stays inside
      // the oldest edge of the sliding manifest.
      const liveEdge = win.end - CONFIG.PLAYER.DVR_GO_LIVE_PAD;
      const oldest = oldestDvrTarget(win);
      this.pendingSeekTarget = time >= liveEdge ? liveEdge : Math.max(oldest, time);
    } else if (this.catchupSession?.fromOffset) {
      // An archive lags live: closer to now than the gap, live plays it,
      // from its DVR window when that holds the point.
      const behind = this.catchupAired() - time;
      if (this.catchupOnAir() && behind <= CONFIG.PLAYER.START_OVER_LIVE_GAP) {
        if (behind > CONFIG.PLAYER.DVR_LIVE_EDGE && this.liveDvrHolds(behind)) {
          this.returnToLive(false);
          this.pendingLiveBehind = { behind, at: Date.now() };
        } else {
          this.returnToLive();
        }
        return time;
      }
      const target = Math.max(0, Math.min(this.catchupDuration(), time));
      this.restartCatchupAt(target);
      if (showControls) {
        if (this.osd.isVisible()) this.osd.resetTimer(); else this.showOSD();
      }
      this.refreshProgress();
      return target;
    } else if (Number.isFinite(v.duration) && v.duration > 0) {
      this.pendingSeekTarget = Math.max(0, Math.min(v.duration, time));
    } else {
      return null;
    }
    const target = this.pendingSeekTarget;
    this.tsSeekMissed = false;
    // A seek after one not yet verified starts where that one did: the
    // position it reports may be a target that never played.
    if (this.promotedTs) this.tsSeekFrom = this.tsSeekLanded?.from ?? this.tsSeekFrom ?? v.currentTime;
    if (this.catchupSession) {
      this.pendingResumeSecs = 0;
      this.catchupSession.resumeTarget = null;
      this.catchupSession.seekRetry = null;
    }
    this.stallWatchdog.noteSeek();
    v.currentTime = target;
    if (showControls) {
      if (this.osd.isVisible()) this.osd.resetTimer(); else this.showOSD();
    }
    this.refreshProgress();
    return target;
  }

  private reconcilePendingSeek(el: HTMLVideoElement, retry = false): void {
    if (el !== this.videoEl || (this.catchupInfo && el.seeking)) return;
    const session = this.catchupSession;
    if (session && session.resumeTarget !== null
        && session.offset + el.currentTime >= session.resumeTarget - 1) {
      session.resumeTarget = null;
    }
    if (this.pendingSeekTarget === null) return;
    const movedOn = !retry && !el.paused && typeof session?.seekRetry === 'number'
      && el.currentTime > session.seekRetry + 1;
    if (Math.abs(el.currentTime - this.pendingSeekTarget) <= 1 || movedOn) {
      if (this.vod && (this.vodRetry.pending || this.vodRetry.waitsForPlay)) {
        this.vodRetry.target = this.pendingSeekTarget;
      }
      this.pendingSeekTarget = null;
    } else if (retry && session?.seekRetry === 'pending') {
      session.seekRetry = el.currentTime;
    } else if (retry && (!session || session.seekRetry === null)) {
      // webOS may discard currentTime assignments made while an earlier seek is
      // active. Re-submit the accumulated target once that seek completes.
      if (session) session.seekRetry = 'pending';
      el.currentTime = this.pendingSeekTarget;
    }
  }

  private reconcileLiveDvrPosition(el: HTMLVideoElement): void {
    if (el !== this.videoEl || el.paused || el.seeking) return;
    const win = this.liveDvrWindow();
    if (!win) return;
    if (this.currentChannel) this.liveDvr.rememberWindow(channelKey(this.currentChannel), win.length);
    const pending = this.pendingLiveBehind;
    if (pending) {
      // A start over that came within the window carries on where the
      // program was, not at the live edge. Live moved on while it loaded.
      this.pendingLiveBehind = null;
      this.liveStartPending = false;
      const behind = pending.behind + (Date.now() - pending.at) / 1000;
      const target = Math.max(oldestDvrTarget(win), win.end - behind);
      this.pendingSeekTarget = target;
      el.currentTime = target;
      return;
    }
    if (el.currentTime >= win.start) {
      this.liveStartPending = false;
      return;
    }
    if (this.liveStartPending) {
      // No pending target: an MSE library's own start seek to the edge must
      // not be pulled back by the seeked retry.
      this.liveStartPending = false;
      this.pendingSeekTarget = null;
      el.currentTime = liveStartTarget(win);
      log.info('Live DVR started at the live edge', 'event=playback.dvr.start',
        this.playbackLabel(), `windowS=${Math.round(win.length)}`);
      return;
    }
    const target = oldestDvrTarget(win);
    this.pendingSeekTarget = target;
    el.currentTime = target;
  }

  private goToLive(): void {
    if (this.catchupOnAir()) {
      this.returnToLive();
      return;
    }
    const win = this.liveDvrWindow();
    if (win) {
      this.seekTo(win.end);
      return;
    }
    const v = this.videoEl;
    if (!v || !this.plainLive()) return;
    if (this.scrub) {
      this.dropScrub();
      this.refreshProgress();
    }
    if (this.liveDvr.lag() <= 0) return;
    // A live buffer joins live again at its newest point; a stream without
    // one only by loading again. So does a TS channel on webOS 26, whose
    // buffer ends at Infinity, where no seek can go.
    const last = v.seekable ? v.seekable.length - 1 : -1;
    if (last < 0 || !Number.isFinite(v.seekable.end(last))) {
      this.liveDvr.joinLive();
      this.userPaused = false;
      this.reloadCurrentStream(false);
    } else {
      if (v.paused) this.pauseToggle();
      const edge = v.seekable.end(last) - CONFIG.PLAYER.DVR_GO_LIVE_PAD;
      if (v.currentTime < edge) v.currentTime = edge;
      this.liveDvr.joinLive();
    }
    if (this.osd.isVisible()) {
      this.osd.render();
      this.osd.resetTimer();
    } else {
      this.showOSD();
    }
  }

  private goToOldest(): void {
    this.warmArchive();
    const seek = this.liveSeek();
    if (seek?.programme && seek.win !== seek.dvr) {
      this.startOverAt(seek.programme, 0);
      return;
    }
    if (seek?.programme && seek.dvr) {
      // Already at or before the program's start, Rewind goes on to the oldest point.
      const oldest = oldestDvrTarget(seek.dvr);
      const start = seek.dvr.end - seek.aired;
      this.seekTo(this.seekPosition(seek) <= start + 1 ? oldest : Math.max(oldest, start));
      return;
    }
    const win = this.liveDvrWindow();
    if (win) this.seekTo(oldestDvrTarget(win));
  }

  canResyncLive(): boolean {
    // An unseekable TS file uses live controls, but reloading restarts the file.
    if (!this.playingLive() || this.liveFailure || this.demotedTs || this.movieFile) return false;
    if (this.errorRetryPending || (!this.loadPlayed && this.stallWatchdog.currentReloadCount() > 0)) return false;
    return !this.userPaused || (!!this.videoEl && this.liveResyncTarget(this.videoEl) !== null);
  }

  // Even a short live buffer can flush the decoder. Stay in the playhead's
  // range so a discontinuity doesn't send a timeshifted viewer back to live.
  private liveResyncTarget(v: HTMLVideoElement): number | null {
    const ranges = v.seekable;
    const pos = v.currentTime;
    for (let i = ranges ? ranges.length - 1 : -1; i >= 0; i--) {
      const start = ranges.start(i);
      const end = ranges.end(i);
      if (pos >= start && pos <= end && end > start) {
        return pos > start ? Math.max(start, pos - CONFIG.PLAYER.RESYNC_SEEK_BACK)
          : Math.min(end, pos + CONFIG.PLAYER.RESYNC_SEEK_BACK);
      }
    }
    return null;
  }

  resyncAV(): void {
    const v = this.videoEl;
    if (!v || this.resyncing || v.seeking) return;
    const live = this.canResyncLive();
    if (!live && (!(this.vod || this.catchupInfo || this.isMovieFile())
      || !Number.isFinite(v.duration) || v.duration <= 0)) return;
    const target = live ? this.liveResyncTarget(v) : Math.max(0, v.currentTime - CONFIG.PLAYER.RESYNC_SEEK_BACK);
    this.dropScrub();
    this.resyncing = true;
    this.osd.updateMessage(t('player.resyncing'));
    this.resyncTimer = setTimeout(() => this.endResync(), CONFIG.PLAYER.RESYNC_TIMEOUT);
    if (target === null) {
      this.reloadCurrentStream(false);
    } else {
      log.info('A/V resync — seek', v.currentTime.toFixed(2), '→', target.toFixed(2));
      v.currentTime = target;
    }
  }

  private cancelResync(): void {
    this.resyncing = false;
    if (this.resyncTimer) { clearTimeout(this.resyncTimer); this.resyncTimer = null; }
  }

  private endResync(): void {
    if (!this.resyncing) return;
    this.cancelResync();
    if (this.osd.isVisible()) {
      this.osd.render();
      this.osd.resetTimer();
    }
  }

  /** Pause/resume. On live DVR, if the retained window rolled past the paused
   *  point, resume from the oldest available point rather than a dropped segment. */
  private pauseToggle(): void {
    const v = this.videoEl;
    if (!v) return;
    if (this.movieEnded) {
      this.restartMovieFile(0);
      return;
    }
    if (v.paused) {
      const win = this.liveDvrWindow();
      if (win && v.currentTime < win.start) {
        // Paused before the tune-in seek ran: the element never played here.
        v.currentTime = this.liveStartPending
          ? liveStartTarget(win) : oldestDvrTarget(win);
      }
      if (win) this.liveStartPending = false;
      this.liveDvr.resume();
      if (!win) this.rejoinLiveBuffer(v);
      this.userPaused = false;
      v.play?.().catch(() => {});
      this.stopDvrPauseTick();
    } else {
      this.userPaused = true;
      v.pause?.();
      if (this.plainLive()) this.liveDvr.pause();
      if (this.catchupInfo) this.saveCatchupProgress();
      this.saveChannelResume();
      if (this.isLiveDvr() || this.plainLive()) this.startDvrPauseTick();
    }
    if (this.osd.isVisible()) {
      this.osd.render();
      this.osd.resetTimer();
    } else {
      this.showOSD();
    }
  }

  // A live buffer too short to timeshift in rolls past a long pause, which
  // then resumes at the live edge instead of a dropped segment.
  private rejoinLiveBuffer(v: HTMLVideoElement): void {
    if (this.catchupInfo || this.vod || v.duration !== Infinity || !v.seekable || v.seekable.length === 0) return;
    const last = v.seekable.length - 1;
    if (v.currentTime >= v.seekable.start(last) || !Number.isFinite(v.seekable.end(last))) return;
    v.currentTime = Math.max(v.seekable.start(last), v.seekable.end(last) - CONFIG.PLAYER.DVR_GO_LIVE_PAD);
    this.liveDvr.joinLive();
  }

  // While paused on live DVR the window keeps rolling forward, so tick the OSD
  // to keep "behind live" and the cursor accurate (timeupdate is silent paused).
  private startDvrPauseTick(): void {
    this.stopDvrPauseTick();
    this.dvrPauseTick = setInterval(() => {
      if (!this.videoEl?.paused || !(this.isLiveDvr() || this.plainLive())) this.stopDvrPauseTick();
      else if (this.osd.isVisible()) this.refreshProgress();
    }, 1000);
  }

  private stopDvrPauseTick(): void {
    if (this.dvrPauseTick) { clearInterval(this.dvrPauseTick); this.dvrPauseTick = null; }
  }

  upNextPromptVisible(): boolean {
    return this.osd.upNextPromptVisible() && !this.tracks.isSubtitleSearchOpen();
  }

  private updateUpNextPrompt(): void {
    const el = this.videoEl;
    if (!el || !this.vod || this.upNextTiming === 'after' || this.upNextTiming === 'off') return;
    const remaining = Math.ceil(el.duration - el.currentTime);
    this.osd.setUpNextPrompt(!this.episodeSkip.isSettling() && !this.vodRetry.inOutage
      && remaining > 0 && remaining <= Number(this.upNextTiming) ? remaining : 0, nextQueuedItem(this.vod));
  }

  /** Live-update the bar + labels in place (on timeupdate / after a seek). */
  private refreshProgress(): void {
    this.updateUpNextPrompt();
    const v = this.videoEl;
    if (!v) return;
    if (this.livePreviewMode && this.previewCatchup) {
      this.onPreviewProgress?.(this.catchupResumePosition(), this.previewDuration());
    }
    // Throttled periodic catch-up checkpoint — runs regardless of OSD visibility
    // so progress is saved even when the OSD has auto-hidden.
    if (this.catchupInfo || this.movieFile) {
      const now = Date.now();
      if (now - this.catchupCheckpointAt >= CONFIG.CATCHUP.CHECKPOINT_INTERVAL) {
        this.catchupCheckpointAt = now;
        this.saveCatchupProgress();
        this.saveChannelResume();
      }
    } else if (this.vod) {
      const now = Date.now();
      // A point not yet landed waits, rather than waiting a whole interval.
      if (now - this.catchupCheckpointAt >= CONFIG.CATCHUP.CHECKPOINT_INTERVAL && this.checkpointVod()) {
        this.catchupCheckpointAt = now;
      }
    }
    this.osd.refreshProgress();
  }

  hideOSD(): void {
    this.osd.hide();
    this.stopDvrPauseTick();
  }

  // Resolution comes from the video element; other fields use the active MSE
  // rendition, native manifest metadata or the VOD container probe.
  private streamInfo(): PlayerOsdStreamInfo | null {
    const v = this.videoEl;
    const lvl = this.pipeline.streamInfo();
    const info = this.vod ? this.vodInfo : null; // container-header readout for VOD; null on the Live path
    const badge = v?.videoHeight ? resolutionBadge(v.videoWidth, v.videoHeight)
      : info ? resolutionBadge(info.width, info.height) : null;
    const variant = !this.pipeline.isMseActive() && v
      ? pickVariant(this.manifestVariants, v.videoWidth, v.videoHeight)
      : null;
    const vCodec = codecName(lvl?.videoCodec ?? variant?.videoCodec ?? info?.videoCodec ?? '');
    const ums = this.pipeline.umsAudioTrack();
    // Atmos (JOC): native path from the manifest variant's audio group; hls.js from
    // the active audio track's channel layout — loadLevelObj carries no channels.
    const hlsChannels = lvl?.audioChannels ?? '';
    const luna = this.pipeline.isLunaActive();
    const atmos = luna ? this.tracks.lunaAtmos()
      : variant ? nativeAtmos(this.manifestVariants, variant, v?.audioTracks)
      : lvl?.audioAtmos ?? /\bJOC\b/i.test(hlsChannels);
    const aCodec = luna && atmos && !ums?.codec ? 'Atmos'
      : codecName(ums?.codec ?? '', atmos)
        || codecName(lvl?.audioCodec ?? variant?.audioCodec ?? info?.audioCodec ?? '', atmos);
    const audioCodec = [aCodec, surroundLabel(ums?.channels ?? hlsChannels)].filter(Boolean).join(' ');
    const hdr = hdrLabel(lvl?.videoRange ?? variant?.videoRange ?? info?.hdr ?? '');
    const fps = frameRateLabel(lvl?.frameRate ?? variant?.frameRate ?? info?.fps ?? 0);
    const drm = this.pipeline.drmLabel();
    const audio = audioSummary(this.tracks.getAudioTracks());
    const subtitle = subtitleSummary(this.tracks.getSubtitleTracks());
    if (!(badge || hdr || drm || fps || vCodec || audioCodec || audio || subtitle)) return null;
    return {
      resolution: badge,
      hdr,
      drm,
      fps,
      videoCodec: vCodec,
      audioCodec,
      audio,
      subtitle,
    };
  }

  private osdSnapshot(): PlayerOsdSnapshot {
    const channel = this.currentChannel;
    const epgId = this.liveEpgId();
    const seek = this.liveSeek();
    const video = this.videoEl;
    const position = this.seekPosition(seek);
    const programme = this.playheadProgramme(seek, epgId);
    // A catch-up of the program on air shows what follows it, as live does.
    const onAir = this.catchupClock ? this.catchupInfo : null;
    const guideId = epgId ?? (onAir && channel ? EpgService.findChannelId(channel, true) : null);
    // In a guide gap NEXT follows the DVR playhead, which can be hours behind live.
    const after = programme ? programme.start.getTime() : onAir ? onAir.start * 1000
      : seek?.dvr ? this.liveClockAt(seek, this.scrubTarget(seek) ?? position) : Date.now();
    const upcoming = guideId ? EpgService.getUpcoming(guideId, 1, after) : [];
    return {
      playback: video ? {
        position,
        duration: this.playbackDuration(),
        paused: video.paused,
      } : null,
      channel,
      channelNumber: this.currentIndexAnchor + 1,
      failure: this.liveFailure ? t(this.liveFailure) : null,
      // A decoded frame releases the transport keys, but only playing ends the notice.
      reconnecting: !!this.vod && (this.vodRetry.pending || this.vodRetry.reloading),
      liveResyncing: this.resyncing && this.playingLive(),
      catchup: this.catchupInfo,
      movieFile: this.isMovieFile(),
      canResyncLive: this.canResyncLive(),
      vodTitle: this.vod ? vodHeading(this.vod).title : null,
      vodDetail: this.vod ? vodHeading(this.vod).detail : '',
      upNextSeconds: this.upNext.seconds,
      upNext: this.vod && this.upNext.seconds > 0 ? upNextCard(this.vod) : null,
      episodeNav: this.vod?.kind === 'episode' ? {
        previous: (this.vod.previousEpisodes?.length ?? 0) > 0,
        next: (this.vod.episodeQueue?.length ?? 0) > 0,
      } : null,
      dvr: seek?.dvr && video
        ? dvrState(seek.win, position, CONFIG.PLAYER.DVR_LIVE_EDGE)
        : null,
      liveEdgeAt: seek?.dvr ? seek.edgeAt : undefined,
      startOver: !!seek && !seek.dvr,
      liveLag: this.plainLive() ? this.liveDvr.behindShown() : 0,
      catchupClock: !!this.catchupInfo && this.catchupClock,
      catchupOnAir: this.catchupOnAir(),
      nowPlaying: epgId ? programme : null,
      upcoming: upcoming[0] ?? null,
      streamInfo: this.streamInfo(),
      scrub: this.scrubSnapshot(position, seek),
      stepRange: this.vod || this.catchupInfo || this.isMovieFile() || seek ? this.seekRange(seek) : null,
    };
  }

  private onHoverFraction(fraction: number | null): void {
    if (fraction === this.hoverFraction) return;
    if (fraction !== null) this.warmArchive();
    this.hoverFraction = fraction;
    if (this.scrub) return;
    // A hidden OSD skips its refresh, so drop the frame here, or it would
    // flash back stale on the next scrub.
    if (fraction === null) this.preview.thumbnailAt(null);
    this.osd.refreshProgress();
  }

  // The pending key target wins over the pointer hover.
  private scrubSnapshot(position: number, seek: LiveSeek | null): PlayerOsdScrub | null {
    const v = this.videoEl;
    const duration = this.playbackDuration();
    const hover = this.hoverFraction;
    let target = this.scrubTarget(seek);
    // Laid on the program at the target, so worked out once that is known.
    let line = seek && target === null && hover !== null ? this.liveTimeline(seek) : null;
    if (target === null && hover !== null && v) {
      if (seek) target = this.liveSeekTarget(seek, hover, line);
      // A live stream between DVR windows (mid-reload) has nothing to preview.
      else if ((this.vod || this.catchupInfo || this.isMovieFile()) && Number.isFinite(duration) && duration > 0) {
        target = hover * duration;
      }
    }
    if (target === null || !v) {
      this.preview.thumbnailAt(null);
      return null;
    }
    const dvr = seek ? dvrState(seek.win, target, CONFIG.PLAYER.DVR_LIVE_EDGE) : null;
    const onAir = this.catchupClock ? this.catchupInfo : null;
    if (seek && this.scrub) line = this.liveTimeline(seek);
    const clock = seek && line ? new Date(this.liveClockAt(seek, target))
      : onAir ? new Date((onAir.start + target) * 1000) : null;
    const behindLive = seek && !seek.dvr ? (target >= seek.win.end - 1 ? 0 : null)
      : dvr ? (dvr.atLiveEdge ? 0 : dvr.behindLive) : null;
    const fraction = seek ? this.liveSeekFraction(seek, target, line)
      : Number.isFinite(duration) && duration > 0 ? target / duration : 0;
    this.ensurePreview(seek?.dvr ?? null);
    return {
      fraction,
      target,
      delta: this.scrub ? target - position : null,
      behindLive,
      clock,
      thumbnail: this.preview.thumbnailAt(Math.round(target)),
    };
  }

  // The preview source is built on the first scrub of each stream, once the
  // element knows whether it is a live window.
  private ensurePreview(win: DvrWindow | null): void {
    const proxied = this.vod && this.vodProxy ? this.pipeline.vodPreviewSource() : undefined;
    if (this.vod && this.vodProxy && !proxied) return;
    const streamUrl = proxied?.streamUrl ?? this.streamUrl;
    if (this.previewUrl === streamUrl || !streamUrl) return;
    // A live stream whose DVR window has not filled in yet (e.g. right after a
    // reload) must not pin a source built without one.
    if (!this.vod && !this.catchupInfo && !win && !this.isMovieFile()) return;
    this.previewUrl = streamUrl;
    const catchup = this.catchupInfo;
    this.preview.start({
      streamUrl,
      mime: proxied?.mime ?? streamUrlMime(streamUrl),
      template: this.vod ? '' : this.currentChannel?.seekPreview ?? '',
      catchupType: this.vod ? '' : this.currentChannel?.catchup ?? '',
      utcAt: this.vod ? null : catchup ? t => catchup.start + t : win ? t => {
        const live = this.liveDvrWindow();
        return Date.now() / 1000 - (live ? live.end - t : 0);
      } : null,
      live: !!win,
    });
  }

  channelUp(): void {
    if (this.shouldUseScope()) { this.scopedChannelStep(1); return; }
    this.globalChannelStep(1);
  }

  channelDown(): void {
    if (this.shouldUseScope()) { this.scopedChannelStep(-1); return; }
    this.globalChannelStep(-1);
  }

  // The settings.channelCycleMode gate: scoping only applies when the user
  // opted into 'active' — 'global' (the default) preserves the pre-scoping
  // full-list behavior even though currentScope is still tracked.
  private shouldUseScope(): boolean {
    return !!this.currentScope && StorageService.getChannelCycleMode() === 'active';
  }

  private globalChannelStep(delta: 1 | -1): void {
    const channels = PlaylistService.channels;
    const len = channels.length;
    if (!len) return;
    let next = this.currentIndex >= 0
      ? ((this.currentIndex + delta) % len + len) % len
      : delta > 0
        ? Math.min(this.currentIndexAnchor, len - 1)
        : Math.max(0, Math.min(this.currentIndexAnchor - 1, len - 1));
    next = this.firstUnlocked(channels, next, delta);
    this.play(next);
  }

  // Surfing passes over parental-locked channels instead of stopping on a PIN
  // prompt; they stay reachable from the list. If every other channel is locked,
  // the next one prompts as usual.
  private firstUnlocked(list: Channel[], start: number, delta: 1 | -1): number {
    const len = list.length;
    if (!ParentalControlService.enabled) return start;
    for (let step = 0, i = start; step < len; step++, i = ((i + delta) % len + len) % len) {
      if (list[i] === this.currentChannel) break;
      if (ParentalControlService.decision(liveParentalRequest(list[i], 'play')).allowed) return i;
    }
    return start;
  }

  // channel_up/channel_down while the current channel was launched from a
  // specific view (Favorites, a group, a folder, All) and the user has
  // opted into scoped cycling: step within that view's list — recomputed
  // live on every call, so a customization change mid-playback (unfavoriting,
  // hiding, reordering) is reflected immediately — instead of the full,
  // unfiltered channel list.
  private scopedChannelStep(delta: 1 | -1): void {
    const scope = this.currentScope;
    if (!scope) return;
    const list = PlaylistService.getByGroup(scope.group, scope.playlist);
    const pos = this.currentChannel ? list.indexOf(this.currentChannel) : -1;
    if (pos < 0) {
      // The view is empty, gone, or the playing channel dropped out of it —
      // resume plain global stepping instead of a remembered position in a
      // scope that's no longer valid.
      this.currentScope = null;
      this.globalChannelStep(delta);
      return;
    }
    const len = list.length;
    const next = this.firstUnlocked(list, ((pos + delta) % len + len) % len, delta);
    const globalIndex = PlaylistService.indexOf(list[next]);
    if (globalIndex < 0) return;
    this.play(globalIndex);
  }

  getCurrentIndex(): number {
    return this.currentIndex;
  }

  getCurrentCatchupStart(): number | null {
    return this.catchupInfo ? this.catchupInfo.start * 1000 : null;
  }

  getCurrentCatchupProgramme(): CatchupProgramme | null {
    return this.catchupInfo ? replayProgramme(this.catchupInfo) : null;
  }

  getCurrentChannel(): Channel | null {
    return this.currentChannel;
  }

  syncCurrentIndex(mode: 'refresh' | 'resume' | 'upload' = 'refresh'): void {
    const deferRetune = mode === 'upload';
    const current = this.currentChannel;
    if (!current) return;
    const resolved = PlaylistService.resolveChannelKey(
      channelKey(current),
      channelStreamIdentity(current),
      channel => channel.group === current.group,
      channelExactStreamIdentity(current),
    );
    const streamChanged = resolved && this.liveSessionActive && !this.catchupInfo
      && (current.url !== resolved.channel.url
        || channelStreamIdentity(current) !== channelStreamIdentity(resolved.channel));
    // An upload must not switch playback to a differently guarded stand-in.
    if (!resolved || (deferRetune && streamChanged && !sameParentalScope(current, resolved.channel)
        && !ParentalControlService.decision(liveParentalRequest(resolved.channel)).allowed)) {
      this.currentIndex = -1;
      this.onTvPlaybackChanged(-1, this.getCurrentCatchupProgramme());
      this.onPlaybackStateChanged();
      return;
    }
    // For uploads, adopt the refreshed address for the next recovery only.
    if (!deferRetune && streamChanged) {
      const { channel, channelIndex } = resolved;
      if (this.wasPlayingBeforeHide) {
        // Suspended: resume() plays and re-authorizes the rebound channel.
        if (this.lunaResume) this.lunaResume = { ...this.lunaResume, channel };
        this.rebinds++;
        this.currentChannel = channel;
        this.currentIndex = channelIndex;
        this.currentIndexAnchor = channelIndex;
        this.onTvPlaybackChanged(channelIndex, null);
        this.onPlaybackStateChanged();
        return;
      }
      if (this.hidden) {
        // Hidden with the page's player kept: reload once visible, never here.
        this.syncOnResume = true;
        return;
      }
      const preview = this.livePreviewMode;
      // The reload keeps the user's pause and position, even when it lands
      // after resume() already restarted the stream.
      const point = this.videoEl ? this.captureResumePoint(this.videoEl, channel) : null;
      const rebinds = this.rebinds;
      const play = () => {
        const latest = this.latestRebind(channel, channelIndex, rebinds);
        if (point && (point.paused || point.position > 0)) {
          this.lunaResume = { channel: latest.channel, position: point.position, paused: point.paused };
        }
        this.playResolved(latest.channel, latest.channelIndex);
      };
      if (mode === 'resume') {
        // Backgrounding relocked parental controls, as resume() honors.
        if (!this.authorizeLive(channel, play, preview, !preview)) {
          log.info('Rebound channel waits for the parental PIN', 'event=parental.playback.relocked',
            'kind=live', `preview=${String(preview)}`, 'catchup=false', 'reason=resume');
          this.stop();
          if (!preview) this.onBack();
        }
        return;
      }
      // Already authorized: a refreshed stream must not ask for the PIN. A
      // stand-in under other parental groups that locks it must.
      if (sameParentalScope(current, channel)
          || ParentalControlService.decision(liveParentalRequest(channel)).allowed) {
        play();
        return;
      }
      if (!this.authorizeLive(channel, play, preview, !preview)) {
        log.info('Rebound channel waits for the parental PIN', 'event=parental.playback.relocked',
          'kind=live', `preview=${String(preview)}`, 'catchup=false', 'reason=rebind');
        this.stop();
        if (!preview) this.onBack();
      }
      return;
    }
    this.rebinds++;
    this.currentChannel = resolved.channel;
    this.currentIndex = resolved.channelIndex;
    this.currentIndexAnchor = resolved.channelIndex;
    // The saved index follows its channel when the list reorders, since it
    // picks among copies that differ only by a token.
    const saved = StorageService.getLastChannel();
    if (saved && saved.index !== resolved.channelIndex
        && saved.exact === channelExactStreamKey(resolved.channel)) {
      StorageService.setLastChannel({ ...saved, index: resolved.channelIndex });
    }
    this.onTvPlaybackChanged(resolved.channelIndex, this.getCurrentCatchupProgramme());
    this.onPlaybackStateChanged();
  }

  // A play deferred behind the PIN: a refresh meanwhile may have rebound the
  // stream to a fresh copy, whose token the stale one no longer carries.
  private latestRebind(
    channel: Channel,
    channelIndex: number,
    rebinds: number,
  ): { channel: Channel; channelIndex: number } {
    const current = this.currentChannel;
    if (rebinds === this.rebinds || !current
        || channelStreamIdentity(current) !== channelStreamIdentity(channel)
        || !sameParentalScope(current, channel)) {
      return { channel, channelIndex };
    }
    return { channel: current, channelIndex: this.currentIndex };
  }

  getAudioTracks(): AudioTrackOption[] {
    return this.tracks.getAudioTracks();
  }

  selectAudioTrack(index: number): void {
    this.tracks.selectAudioTrack(index);
  }

  getSubtitleTracks(): SubtitleTrackOption[] {
    return this.tracks.getSubtitleTracks();
  }

  selectSubtitleTrack(index: number): void {
    this.tracks.selectSubtitleTrack(index);
    // The OSD stays up beside the menu; its subtitle line names the pick.
    this.refreshOsd();
  }

  getPlaybackRateState(): PlaybackRateState {
    return {
      // webOS's native HLS/DASH pipeline accepts setPlayRate but keeps 1x.
      // The Up Next countdown sets the queued vod before its media loads.
      available: this.playbackActive && this.vod !== null &&
        !STREAMING_MIMES.has(streamUrlMime(this.vod.url)) &&
        // The rate would reach the placeholder clip, not the Luna stream.
        !this.pipeline.isLunaActive() &&
        !this.playbackRate.isRejected(),
      rate: this.playbackRate.currentRate(),
    };
  }

  // Why a rate change failed or was dropped, so a diag report can tell a
  // missing mediaId, a Luna error, and a pipeline that ignores the rate apart.
  private playbackRateFields(rate?: PlaybackRate): string[] {
    const fields = [
      this.playbackLabel(),
      `engine=${this.playbackRate.usesNativeRate() ? 'native' : 'html'}`,
    ];
    if (rate !== undefined) fields.push(`rate=${String(rate)}`);
    const observed = this.playbackRate.lastObservedRate();
    if (observed !== null) fields.push(`observed=${String(observed)}`);
    const failure = this.playbackRate.lastFailure();
    if (failure) {
      fields.push(`stage=${failure.stage}`, `attempt=${String(failure.attempt)}`);
      if (failure.errorCode !== null) fields.push(`errorCode=${String(failure.errorCode)}`);
      if (failure.errorText) fields.push(`errorText=${JSON.stringify(failure.errorText)}`);
    }
    return fields;
  }

  private onPlaybackRateFallback(rate: PlaybackRate): void {
    if (this.playbackRate.isRejected()) {
      log.warn('Playback rate ignored by the pipeline', 'event=playback.rate.ignored',
        ...this.playbackRateFields(rate));
    } else {
      log.warn('Playback rate reapply failed', 'event=playback.rate.lost',
        ...this.playbackRateFields(rate));
    }
    showToast(t('player.playbackSpeedFailed'));
    this.onPlaybackStateChanged();
  }

  getQualityMenu(): QualityMenuState | null {
    const key = aspectPreferenceKey(this.currentChannel, this.vod);
    if (!key) return null;
    const tiers = this.pipeline.engineQualityTiers() ?? this.qualityTiers;
    if (tiers.length < 2) return null;
    const setting = StorageService.getVideoQuality();
    const override = StorageService.getQualityOverride(key);
    // Only a pick pins a row; the Lowest setting stays the Default row.
    const pinned = override && override !== 'auto' ? tierIndex(qualityRule('auto', override), tiers) : -1;
    return { setting, override, tiers, pinned };
  }

  // The TV reads the range only at load, so a new pick reloads in place.
  setQualityOverride(pick: QualityOverride | null): void {
    const key = aspectPreferenceKey(this.currentChannel, this.vod);
    if (!key) return;
    const setting = StorageService.getVideoQuality();
    const before = qualityRule(setting, StorageService.getQualityOverride(key));
    StorageService.setQualityOverride(key, pick);
    if (JSON.stringify(before) === JSON.stringify(qualityRule(setting, pick))) return;
    this.keptQualityTiers = this.pipeline.engineQualityTiers() ?? this.qualityTiers;
    if (this.vod) this.reloadVod(this.vod);
    else if (this.liveFailure) this.retryLive();
    else this.reloadCurrentStream(false);
  }

  private holdVodScrub(): void {
    if (typeof this.scrub?.target !== 'number') return;
    this.pendingSeekTarget = this.scrub.target;
    this.dropScrub();
  }

  private reloadVod(v: VodPlayback, retry = false): void {
    // A quality pick mid-reconnect replaces the pending retry and stays one.
    const reload = retry || this.vodRetry.inOutage || this.vodRetry.waitsForPlay;
    if (reload) this.holdVodScrub();
    this.vodRetry.noteLoad(reload);
    if (reload) this.holdVodPosition();
    else {
      const position = this.pendingSeekTarget ?? this.videoEl?.currentTime ?? 0;
      if (position > 0) this.pendingResumeSecs = Math.max(this.pendingResumeSecs, position);
    }
    this.pendingSeekTarget = null;
    this.recreateVideoEl();
    this.videoEl?.classList.add('active');
    this.loadStream(v.url, null, reload ? { direct: true, reload } : { direct: true });
    this.attachVodTracks(v);
  }

  // A movie that played is a format the TV plays, so a later error, such as
  // a single-connection server's 403/458 kick, is the server away for a
  // while: reload where it was, with backoff, for a bounded window.
  private retryVod(v: VodPlayback): boolean {
    const el = this.videoEl;
    if (!this.channelPlayed || !this.vodRetry.advanced || !el) return false;
    // An aborted fetch or a decode error fails again at the same spot.
    const code = el.error?.code;
    if (code === 1 || code === 3) return false;
    const target = this.scrubTarget(null) ?? this.pendingSeekTarget ?? this.vodRetry.target;
    if (this.userPaused && el.paused) {
      this.holdVodRetry(target);
      this.vodRetry.waitForPlay();
      log.warn('VOD reconnect waits for play', 'event=playback.vod.reconnect', this.playbackLabel(),
        `kind=${v.kind}`, 'paused=1', `atS=${secondsBucket(this.pendingResumeSecs)}`);
      return true;
    }
    const at = target ?? el.currentTime;
    // A server that closes at the end of the file instead of ending it.
    if (Number.isFinite(el.duration) && el.duration > 0
        && at >= el.duration - CONFIG.XTREAM.RESUME_FINISH_PAD) {
      this.onEnded();
      return true;
    }
    if (!this.vodRetry.beginAttempt(Date.now())) {
      log.warn('VOD reconnect window exhausted', 'event=playback.vod.reconnect.exhausted',
        this.playbackLabel(), `attempts=${String(this.vodRetry.attempts)}`);
      return false;
    }
    this.holdVodRetry(target);
    if (this.vodRetry.attempts === 0) {
      log.warn('Reconnecting VOD', 'event=playback.vod.reconnect', this.playbackLabel(),
        `kind=${v.kind}`, `atS=${secondsBucket(this.pendingResumeSecs)}`);
    }
    this.vodRetry.schedule(() => {
      if (this.vod !== v) return;
      if (this.hidden) {
        this.vodRetry.waitsForResume = true;
        return;
      }
      this.reloadVod(v, true);
    });
    // After scheduling, so the OSD sees the retry and stays up.
    this.osd.updateMessage(t('player.reconnecting'));
    return true;
  }

  // The failed load is the retry's to replace: its startup watchdog would
  // only report the source the error already removed.
  private holdVodRetry(target: number | null): void {
    this.startupWatchdog.stop();
    this.holdVodPosition();
    this.saveVodResume({ target });
  }

  // A pending seek wins, then where the element is; one
  // that cannot say keeps the position held so far, or the last one played.
  private holdVodPosition(): void {
    if (this.pendingSeekTarget !== null) this.vodRetry.target = this.pendingSeekTarget;
    const seek = this.vodRetry.target;
    const el = this.videoEl;
    if (seek !== null) this.pendingResumeSecs = seek;
    else if (el && el.currentTime > 0 && Number.isFinite(el.duration) && el.duration > 0) {
      this.pendingResumeSecs = el.currentTime;
    } else if (this.pendingResumeSecs <= 0) {
      this.pendingResumeSecs = this.vodRetry.position;
    }
  }

  // OK, Play, and Pause while a VOD reconnects: a paused one reconnects now;
  // one waiting on its backoff keeps showing that it is reconnecting.
  private holdVodReconnect(play = true): boolean {
    const v = this.vod;
    if (!v) return false;
    if (this.vodRetry.waitsForPlay) {
      if (!play) return true;
      this.osd.updateMessage(t('player.reconnecting'));
      this.reloadVod(v, true);
      return true;
    }
    if (!this.vodReconnecting()) return false;
    this.osd.updateMessage(t('player.reconnecting'));
    return true;
  }

  // Waiting out a backoff, or loading the reload that follows it.
  private vodReconnecting(): boolean {
    return !!this.vod && (this.vodRetry.pending || (this.vodRetry.reloading && this.startupPending));
  }

  getAspectRatio(): AspectRatio {
    return this.aspect.get();
  }

  setAspectRatio(mode: AspectRatio): void {
    this.aspect.set(mode);
  }

  onAspectRatioChange(listener: () => void): void {
    this.aspect.onChange(listener);
  }

  async setPlaybackRate(rate: PlaybackRate): Promise<boolean> {
    if (!this.getPlaybackRateState().available) return false;
    const result = await this.playbackRate.setRate(rate);
    if (result === 'superseded') return false;
    const applied = result === 'applied';
    if (!applied) {
      log.warn('Playback rate change failed', 'event=playback.rate.failed',
        ...this.playbackRateFields(rate));
      showToast(t('player.playbackSpeedFailed'));
    } else {
      log.info('Playback rate changed', 'event=playback.rate.changed',
        ...this.playbackRateFields(rate));
    }
    return applied;
  }

  handleAction(action: Action, event?: NumberEvent): void {
    // Any non-OK button means 5-way/button input, so a tracked cursor position
    // is stale — drop it so OK toggles the OSD rather than seeking.
    if (action !== 'select') this.osd.clearPointer();
    if (this.vod) { this.handleVodAction(action); return; }
    switch (action) {
      case 'back':
      case 'stop':
        this.stop();
        this.onBack();
        break;
      case 'select':
        if (this.liveFailure) { this.retryLive(); break; }
        this.selectPlayback();
        break;
      case 'left':
      case 'right':
        this.stepPlayback(action);
        break;
      case 'up':
      case 'channel_up':
        this.channelUp();
        break;
      case 'down':
      case 'channel_down':
        this.channelDown();
        break;
      case 'green':
        this.osd.toggleTranslation();
        break;
      case 'yellow':
        this.showOSD();
        break;
      case 'play':
        if (this.liveFailure) this.retryLive();
        else if (this.videoEl?.paused) this.pauseToggle();
        break;
      case 'pause':
        if (this.videoEl && !this.videoEl.paused) this.pauseToggle();
        break;
      case 'rewind':
      case 'fast_forward':
        this.seekByKey(action);
        break;
      case 'number':
        if (event) this.playChannelNumber(event.number);
        break;
    }
  }

  // Channel numbers are 1-based, matching the OSD readout (currentIndexAnchor + 1).
  private playChannelNumber(number: number): void {
    const index = number - 1;
    if (index < 0 || index >= PlaylistService.channels.length) {
      log.debug('Channel number out of range', 'event=key.number.rejected',
        `number=${number}`, 'reason=out_of_range');
      this.showOSD();
      return;
    }
    log.debug('Channel number jump', 'event=key.number.accepted',
      `number=${number}`, `index=${index}`);
    // A typed absolute channel number is a deliberate "go anywhere" jump —
    // clear any active view scope so a following channel_up/down resumes
    // plain global stepping, not whatever view was active before this jump.
    this.play(index, undefined, null);
  }
}

// A restored Luna element keeps the placeholder as currentSrc until its next
// resource selection; it is never the stream that failed.
function elementSrc(video: HTMLVideoElement | null): string {
  const src = video?.currentSrc || '';
  return src.indexOf(CONFIG.PLAYER.LUNA_MEDIA_PLACEHOLDER) < 0 ? src : '';
}

// Same channel key and the same groups: what the PIN unlocked still covers it.
function sameParentalScope(a: Channel, b: Channel): boolean {
  const scope = (channel: Channel) => {
    const request = liveParentalRequest(channel);
    return [request.target, ...request.parents].map(parentalTargetKey).sort().join('\n');
  };
  return scope(a) === scope(b);
}
