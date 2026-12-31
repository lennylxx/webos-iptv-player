import type { Action, CatchupInfo, Channel, Programme, VodQueueItem } from '../types';
import { Focus, Tier, type FocusScope } from '../navigation/focus-scope';
import { StorageService } from '../services/storage-service';
import { $, hide, html, inShownView, raw, type Safe, show } from '../utils/dom';
import { type DvrState } from '../utils/dvr';
import { morph } from '../utils/morph';
import { formatDuration, formatPosition, formatTime, getProgress } from '../utils/time';
import { t, tp } from '../i18n';
import {
  AI_ICON, AUDIO_ICON, CLOSE_ICON, MORE_ICON, NEXT_EPISODE_ICON, PAUSE_ICON, PLAY_ICON,
  PREVIOUS_EPISODE_ICON, RESYNC_ICON, SEEK_ICON, SUBTITLE_ICON,
} from './icons';
import type { SeekThumbnail } from '../services/seek-preview';
import { CONFIG } from '../config';
import { InputMode } from '../navigation/input-mode';
import type { ProgramText } from '../services/epg-translation';
import {
  liveSource,
  ProgramTranslation,
  programDescription,
  programTitle,
  programTitleLabel,
  programView,
  type ProgramView,
} from './program-translation';

const THUMB_WIDTH = CONFIG.PLAYER.SEEK_PREVIEW_WIDTH;
const THUMB_HEIGHT = Math.round(THUMB_WIDTH * 9 / 16);

export interface PlayerOsdSnapshot {
  playback: {
    position: number;
    duration: number;
    paused: boolean;
  } | null;
  channel: Channel | null;
  channelNumber: number;
  /** A live channel that failed to play, shown until OK retries it. */
  failure: string | null;
  /** A VOD waiting out its reconnect backoff, which keeps the message up. */
  reconnecting?: boolean;
  liveResyncing?: boolean;
  catchup: CatchupInfo | null;
  /** A playlist channel playing a movie file of known length. */
  movieFile: boolean;
  canResyncLive?: boolean;
  vodTitle: string | null;
  /** An episode's "S1 E2 · Title" under its series name in vodTitle. */
  vodDetail: string;
  upNextSeconds: number;
  upNext: PlayerOsdUpNext | null;
  /** Which episode skips are open; null when the VOD isn't an episode. */
  episodeNav: { previous: boolean; next: boolean } | null;
  dvr: DvrState | null;
  /** The wall-clock time of the DVR window's live edge; now when unset. */
  liveEdgeAt?: number;
  /** Live without a DVR window: a seek on the program bar starts the program
   *  on air over from its archive. */
  startOver?: boolean;
  /** Live without a DVR window: how far behind live it plays, in ms, from
   *  the time it spent paused. */
  liveLag?: number;
  /** A catch-up of the program on air when it began, read in clock time. */
  catchupClock?: boolean;
  /** The catch-up is of the program still on air, which LIVE returns to. */
  catchupOnAir?: boolean;
  nowPlaying: Programme | null;
  upcoming: Programme | null;
  streamInfo: PlayerOsdStreamInfo | null;
  scrub: PlayerOsdScrub | null;
  stepRange?: { min: number; max: number } | null;
}

/** A seek target that has not been applied yet: pending Left/Right presses,
 *  or the pointer hovering over the seek bar. */
export interface PlayerOsdScrub {
  fraction: number;
  target: number;
  delta: number | null;     // seconds from the playback position (key scrubbing only)
  behindLive: number | null; // live DVR: the target's offset from the live edge
  clock?: Date | null;       // live on a program bar: the target's wall-clock time
  thumbnail: SeekThumbnail | null;
}

export interface PlayerOsdUpNext {
  title: string;
  detail: string;
  image: string;
  /** A movie's portrait poster rather than an episode still. */
  poster: boolean;
}

// An episode reads as its series over "S1 E2 · Title"; anything saved without
// its series name or number keeps its whole label.
// An item saved before it carried its episode title still has it at the end of
// its label, `Series — S1E2 — Title`.
const LABEL_EPISODE_TITLE = / — S\d+E\d+ — (.+)$/;

export function vodHeading(item: VodQueueItem): { title: string; detail: string } {
  const series = item.watchlistOwner?.name;
  const meta = item.searchMeta;
  if (series && meta?.season !== undefined && meta.episode !== undefined) {
    const code = `S${meta.season} E${meta.episode}`;
    const episodeTitle = item.episodeTitle ?? LABEL_EPISODE_TITLE.exec(item.title)?.[1];
    return { title: series, detail: episodeTitle ? `${code} · ${episodeTitle}` : code };
  }
  return { title: item.title, detail: '' };
}

export function upNextCard(item: VodQueueItem): PlayerOsdUpNext {
  // A movie, or an episode without a still of its own, shows a portrait poster.
  const poster = item.kind === 'vod' || (!!item.watchlistOwner?.poster && item.poster === item.watchlistOwner.poster);
  return { ...vodHeading(item), image: item.poster, poster };
}

export interface PlayerOsdStreamInfo {
  resolution: {
    tier: string;
    label: string;
  } | null;
  hdr: string;
  drm: string;
  fps: string;
  videoCodec: string;
  audioCodec: string;
  audio: string;
  subtitle: string;
}

export interface PlayerOsdOptions {
  getSnapshot: () => PlayerOsdSnapshot;
  canAutoReveal: () => boolean;
  canSeek: () => boolean;
  onSeekFraction: (fraction: number) => void;
  onHoverFraction: (fraction: number | null) => void;
  onPauseToggle: () => void;
  onGoLive: () => void;
  onResync: () => void;
  onPlayNext: () => void;
  onCancelNext: () => void;
  onSkipEpisode: (step: 1 | -1) => void;
  onMenu?: (section: 'main' | 'subtitles' | 'audio') => void;
  hasAudio?: () => boolean;
  hasSubtitles?: () => boolean;
  onStep?: (dir: 1 | -1) => void;
  // The sidebar or menu has Green, for the favorite.
  colorKeysTaken?: () => boolean;
}

// The program the live info shows, as renderOsd picks it: a movie file's seek bar shows none.
function programsShown(state: PlayerOsdSnapshot): { current: ProgramText | null; next: Programme | null } {
  if (state.catchup) return { current: state.catchup, next: state.catchupClock ? state.upcoming : null };
  if ((state.movieFile && state.playback) || (!state.nowPlaying && !state.dvr)) return { current: null, next: null };
  return { current: state.nowPlaying, next: state.upcoming };
}

function controlIcon(icon: string, label: string): Safe {
  return html`${raw(icon)}<span class="osd-tooltip" aria-hidden="true">${label}</span>`;
}

function audioTrackText(name: string): string {
  const label = t('player.audioTrack');
  return name === label || name.startsWith(`${label} `) ? name : `${label}: ${name}`;
}

// A DVR window laid on the program's timeline: where the playhead, the
// oldest reachable point, and now fall, plus the playhead's wall clock.
function dvrTimeline(dvr: DvrState, programme: Programme, edgeAt = Date.now()): { pos: number; from: number; now: number; clock: Date } {
  const now = edgeAt;
  const start = programme.start.getTime();
  const length = programme.stop.getTime() - start;
  const at = (t: number) => now - (dvr.end - t) * 1000;
  const f = (t: number) => length > 0 ? Math.max(0, Math.min(1, (at(t) - start) / length)) : 1;
  const from = f(dvr.start);
  return { pos: Math.max(from, f(dvr.position)), from, now: Math.max(from, f(dvr.end)), clock: new Date(at(dvr.position)) };
}

// Live without a DVR window, `lag` ms behind live: the time it plays, how far
// behind (blank at live), and how far into the program.
function plainLiveRow(programme: Programme, lag: number): { clock: Date; offset: string; fraction: number } {
  const at = Date.now() - lag;
  return {
    clock: new Date(at),
    offset: lag >= 1000 ? `-${formatPosition(lag / 1000)}` : '',
    fraction: getProgress(programme.start, programme.stop, at),
  };
}

// How far behind live a timeshift plays, blank at the live edge.
function dvrOffset(dvr: DvrState): string {
  return dvr.atLiveEdge ? '' : `-${formatPosition(dvr.behindLive)}`;
}

// A catch-up of the program on air reads in clock time, as live does, since
// the OSD switches between them: when its program began, in seconds.
function onAirClock(state: PlayerOsdSnapshot): number | null {
  return state.catchup && state.catchupClock ? state.catchup.start : null;
}

function positionLabel(position: number, clockFrom: number | null): string {
  return clockFrom === null ? formatPosition(position) : formatTime(new Date((clockFrom + position) * 1000));
}

// How much of a catch-up's program has aired, 0..1.
function airedFraction(catchup: CatchupInfo): number {
  const length = catchup.end - catchup.start;
  if (length <= 0) return 1;
  return Math.max(0, Math.min(1, (Date.now() / 1000 - catchup.start) / length));
}

export class PlayerOsd {
  private visible = false;
  private promptSeconds = 0;
  private promptNext: VodQueueItem | undefined;
  private upNextPrompt: HTMLElement | null = null;
  private promptScope: FocusScope | null = null;
  // The start of the program the live OSD shows; a timeshift that crosses
  // into another program renders it again.
  private shownProgramme: number | null = null;
  private shownUpcoming: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private message = false;
  private pointerX: number | null = null;
  private pointerY: number | null = null;
  // Programme-icon URLs that failed to load, so a re-render omits them instead of
  // re-requesting a broken image (which would thrash the OSD layout).
  private failedIcons = new Set<string>();
  private hoverFrame = 0;
  private repeatTimer: ReturnType<typeof setInterval> | null = null;
  private repeated = false;
  private pointerFocus = false;
  private wantsTranslation = false;

  constructor(private container: HTMLElement, private callbacks: PlayerOsdOptions) {
    // Activate OSD controls on click by coordinate hit-test (vs e.target) since
    // they sit over the video plane. The persistent container is marked so the
    // global click handler skips this self-activating subtree.
    container.setAttribute('data-self-activate', '');
    // eslint-disable-next-line focus/no-raw-pointer-listener -- OSD auto-hide is an activity signal, not focus
    container.addEventListener('mousemove', (e: MouseEvent) => {
      if (this.promptSeconds && !this.visible) return;
      // A pointer over a panel must not target the hidden seek bar.
      if (!this.visible && !this.callbacks.canAutoReveal()) return;
      this.pointerX = e.clientX;
      this.pointerY = e.clientY;
      // One hit-test and repaint per frame, however fast the pointer moves.
      if (!this.hoverFrame) {
        this.hoverFrame = requestAnimationFrame(() => {
          this.hoverFrame = 0;
          this.callbacks.onHoverFraction(this.seekbarFraction(this.pointerX, this.pointerY));
        });
      }
      // An active cursor reveals the OSD (and its controls) so there's
      // something to aim at; keep it up while the cursor keeps moving.
      if (this.visible) this.resetTimer();
      else this.show();
    });
    container.addEventListener('click', (e: MouseEvent) => {
      if (e.target instanceof Element && this.upNextPrompt?.contains(e.target)) {
        if (e.target.closest('[data-next-play]')) this.callbacks.onPlayNext();
        else if (e.target.closest('[data-next-cancel]')) this.callbacks.onCancelNext();
        return;
      }
      this.onPointerRelease(e.clientX, e.clientY);
    });
    container.addEventListener('mousedown', (e: MouseEvent) => {
      this.stopRepeat();
      this.repeated = false;
      if (e.button !== 0 || !this.visible || !(e.target instanceof Element)) return;
      const button = e.target.closest<HTMLButtonElement>('.osd-controls [data-step]');
      if (!button || button.disabled || e.target.closest('.osd-tooltip')) return;
      const dir = button.dataset.step === '1' ? 1 : -1;
      this.repeatTimer = setInterval(() => {
        if (button.disabled || !container.contains(button) || !this.callbacks.canAutoReveal()) {
          this.stopRepeat();
          return;
        }
        this.repeated = true;
        this.callbacks.onStep?.(dir);
      }, CONFIG.PLAYER.SEEK_STEP_HOLD);
    });
    document.addEventListener('mouseup', () => this.stopRepeat());
    window.addEventListener('blur', () => this.stopRepeat());
    container.addEventListener('nav:hover', e => {
      if (e.target instanceof Element && this.upNextPrompt?.contains(e.target)) {
        const key = e.target.closest<HTMLElement>('button')?.dataset.key;
        if (key && this.promptScope && Focus.owner() === this.promptScope) {
          this.upNextPrompt.classList.remove('navigating');
          this.promptScope.focus(key, 'pointer');
        }
        return;
      }
      const button = e.target instanceof Element
        ? e.target.closest<HTMLButtonElement>('.osd-controls button, .osd-next-episode-actions button') : null;
      const owner = Focus.owner();
      if (button && !button.disabled && owner?.id === 'view.player') {
        this.pointerFocus = true;
        owner.focus(button.dataset.key ?? null, 'pointer');
      }
    });
    container.addEventListener('nav:unhover', e => {
      if (e.target instanceof Element && this.upNextPrompt?.contains(e.target)) this.resetPromptHover();
      if (this.pointerFocus && e.target instanceof Element
          && e.target.closest('.osd-controls, .osd-next-episode-actions')) this.releaseControls();
    });
    InputMode.onPointerGone(() => {
      this.resetPromptHover();
      this.clearPointer();
    });
    // A broken programme icon: record its URL (capture — `error` doesn't bubble)
    // and re-render so morph drops it and never re-requests it.
    container.addEventListener('error', (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (!(target instanceof HTMLImageElement) ||
          !target.classList.contains('osd-programme-icon')) return;
      const src = target.getAttribute('src');
      if (src && !this.failedIcons.has(src)) {
        this.failedIcons.add(src);
        if (this.visible) this.render();
      }
    }, true);
    ProgramTranslation.subscribe(() => {
      if (!this.visible || this.message) return;
      this.render();
      // A translation that lands stays up long enough to read.
      this.resetTimer();
    });
  }

  setUpNextPrompt(seconds: number, next?: VodQueueItem): void {
    if (!next) seconds = 0;
    if (seconds === this.promptSeconds && (!seconds || next === this.promptNext)) return;
    this.promptSeconds = seconds;
    this.promptNext = next;
    if (!seconds || !next) {
      if (this.promptScope) Focus.pop(this.promptScope);
      this.upNextPrompt?.remove();
      this.upNextPrompt = null;
      return;
    }
    const opening = !this.upNextPrompt;
    if (!this.upNextPrompt) {
      this.promptScope ??= Focus.register({
        id: 'player.up_next',
        root: () => this.upNextPrompt,
        tier: Tier.panel,
        when: () => !!this.upNextPrompt && !this.visible && inShownView(this.container) && this.callbacks.canAutoReveal(),
        defaultKey: () => 'up-next-play',
      });
      this.upNextPrompt = document.createElement('div');
      this.upNextPrompt.className = 'up-next-prompt';
      this.container.appendChild(this.upNextPrompt);
    }
    const { title, detail } = vodHeading(next);
    const heading = detail && !next.episodeTitle && !LABEL_EPISODE_TITLE.test(next.title)
      ? `${detail} · ${title}` : detail || title;
    const clock = formatPosition(seconds).padStart(5, '0');
    morph(this.upNextPrompt, html`
      <button data-next-play data-key="up-next-play" data-focusable>
        <span class="up-next-action">
          <span class="osd-next-episode-icon">${raw(PLAY_ICON)}</span>
          <span>${next.kind === 'episode' ? t('player.nextEpisode') : t('player.nextMovie')}</span>
          <span class="up-next-time">${clock.split('').map(c => c === ':' ? c : html`<span>${c}</span>`)}</span>
        </span>
        <span class="up-next-title">${heading}</span>
      </button>
      <button data-next-cancel data-key="up-next-cancel" data-focusable
        aria-label="${t('common.cancel')}">${raw(CLOSE_ICON)}</button>
    `);
    if (opening && this.promptScope) {
      this.promptScope.track('up-next-play', true);
      Focus.push(this.promptScope);
    }
  }

  private resetPromptHover(): void {
    if (this.upNextPrompt && !this.upNextPrompt.classList.contains('navigating')
        && this.promptScope?.focusKey === 'up-next-cancel') {
      this.promptScope.track('up-next-play');
    }
  }

  upNextPromptVisible(): boolean {
    return !!this.upNextPrompt && Focus.owner() === this.promptScope;
  }

  handlePromptKey(action: Action): boolean {
    if (!this.promptScope || !this.upNextPromptVisible()) return false;
    if (action === 'left' || action === 'right') {
      this.upNextPrompt?.classList.add('navigating');
      this.promptScope.focus(action === 'left' ? 'up-next-play' : 'up-next-cancel', 'key');
    } else if (action === 'back' || (action === 'select' && this.promptScope.focusKey === 'up-next-cancel')) {
      this.callbacks.onCancelNext();
    } else if (action === 'select') this.callbacks.onPlayNext();
    else return action === 'up' || action === 'down';
    return true;
  }

  isVisible(): boolean {
    return this.visible;
  }

  // A status message (reconnecting, stream error) rather than playback info.
  showsMessage(): boolean {
    return this.visible && this.message;
  }

  pointerPosition(): { x: number | null; y: number | null } {
    return { x: this.pointerX, y: this.pointerY };
  }

  clearPointer(): void {
    this.stopRepeat();
    if (this.pointerFocus) this.releaseControls();
    this.cancelHoverFrame();
    if (this.pointerX !== null) this.callbacks.onHoverFraction(null);
    this.pointerX = null;
    this.pointerY = null;
  }

  clearFailedIcons(): void {
    this.failedIcons.clear();
  }

  show(): void {
    this.visible = true;
    this.render();
    const osd = $('#player-osd', this.container);
    if (osd) show(osd);
    // Rendered while hidden, the bubble measured nothing.
    this.placeBubble();
    this.resetTimer();
  }

  hide(): void {
    this.visible = false;
    this.clearPointer();
    this.releaseControls();
    ProgramTranslation.release(this);
    const osd = $('#player-osd', this.container);
    if (osd) hide(osd);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private renderMessage(osd: HTMLElement, message: string, state: PlayerOsdSnapshot): void {
    this.stopRepeat();
    this.releaseControls();
    const header = state.vodTitle !== null ? this.vodHeader(state)
      : state.channel ? this.channelHeader(state.channel, state.channelNumber) : '';
    morph(osd, html`
      ${header}
      <div class="osd-message"><span>${message}</span></div>
    `);
    this.message = true;
  }

  private cancelHoverFrame(): void {
    if (this.hoverFrame) cancelAnimationFrame(this.hoverFrame);
    this.hoverFrame = 0;
  }

  resetTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // Keep the OSD up while paused (live DVR or catch-up): nothing to fall behind.
    const state = this.callbacks.getSnapshot();
    if (state.upNextSeconds || state.playback?.paused || state.failure || state.reconnecting || state.liveResyncing) return;
    this.timer = setTimeout(() => this.hide(), StorageService.getPlayerOsdTimeoutMs());
  }

  syncPlayback(paused: boolean): void {
    const button = $('[data-playpause]', this.container);
    const label = t(paused ? 'player.play' : 'player.pause');
    if (button && button.getAttribute('aria-label') !== label) {
      button.setAttribute('aria-label', label);
      morph(button, controlIcon(paused ? PLAY_ICON : PAUSE_ICON, label));
    }
    this.resetTimer();
  }

  render(): void {
    this.wantsTranslation = false;
    this.renderOsd();
    this.restoreControlFocus();
    // Info without a program to translate lets the last one go.
    if (!this.wantsTranslation) ProgramTranslation.release(this);
    this.placeBubble();
  }

  private renderOsd(): void {
    const osd = $('#player-osd', this.container);
    if (!osd) return;
    this.message = false;
    const state = this.callbacks.getSnapshot();
    this.shownProgramme = state.nowPlaying?.start.getTime() ?? null;
    this.shownUpcoming = state.upcoming?.start.getTime() ?? null;
    if (state.failure) {
      this.renderMessage(osd, state.failure, state);
      return;
    }
    if (state.liveResyncing) {
      this.renderMessage(osd, t('player.resyncing'), state);
      return;
    }
    if (state.reconnecting) {
      this.renderMessage(osd, t('player.reconnecting'), state);
      return;
    }
    if (state.vodTitle !== null) {
      this.renderVod(osd, state);
      return;
    }
    if (!state.channel) return;

    const { current, next } = programsShown(state);
    const source = liveSource(state.channel);
    if (this.visible) {
      ProgramTranslation.show(this, [{ source, text: current }, { source, text: next }]);
      this.wantsTranslation = true;
    }
    let progress: string | Safe = '';
    const lag = state.liveLag ?? 0;
    const shifted = state.dvr ? !state.dvr.atLiveEdge : !!lag;
    const status = state.catchup && !state.catchupClock ? 'common.catchup'
      : state.catchupClock || shifted ? 'player.timeshift' : 'player.now';
    const programme = state.catchup ?? (state.movieFile ? null : state.nowPlaying);
    const start = state.catchup ? new Date(state.catchup.start * 1000) : state.nowPlaying?.start;
    const end = state.catchup ? new Date(state.catchup.end * 1000) : state.nowPlaying?.stop;
    const view = programme ? programView(source, programme) : null;
    if (state.catchup) {
      // Catch-up playback: show the selected programme's info. The bar tracks the
      // video's playback position (a seekable VOD), not wall-clock time.
      const catchup = state.catchup;
      const playback = state.playback;
      const dur = playback && Number.isFinite(playback.duration) && playback.duration > 0
        ? playback.duration
        : catchup.end - catchup.start;
      progress = this.positionRow(Math.min(playback?.position ?? 0, dur), dur, state.scrub,
        state.catchupOnAir ? airedFraction(catchup) : null, onAirClock(state), end);
    } else if (state.movieFile && state.playback) {
      const { position, duration } = state.playback;
      progress = this.positionRow(Math.min(position, duration), duration, state.scrub);
    } else if (state.dvr) {
      progress = this.dvrProgressRow(state.dvr, state.scrub, state.nowPlaying, state.liveEdgeAt);
    } else if (state.nowPlaying) {
      const plain = plainLiveRow(state.nowPlaying, lag);
      progress = html`
        <div class="osd-progress-row osd-live-row">
          <span class="osd-time-current">${formatTime(plain.clock)}</span>
          <div class="osd-progress" ${raw(state.startOver ? 'data-seekbar' : '')}>
            <div class="osd-progress-bar" style="width: ${plain.fraction * 100}%"></div>
            ${state.startOver ? this.scrubHost(state.scrub) : ''}
          </div>
          <span class="osd-time-end">${formatTime(state.nowPlaying.stop)}</span>
        </div>
      `;
    }

    const remaining = end ? end.getTime() - Date.now() : 0;
    const icon = programme ? this.programmeIcon(programme.icon) : '';
    morph(osd, html`
      ${this.channelHeader(state.channel, state.channelNumber, this.renderStreamInfo(state.streamInfo))}
      ${programme || next ? html`
        <div class="osd-programme" data-key="programme">
          <div class="osd-programme-info">
            <div class="osd-programme-heading${icon ? ' has-art' : ''}">
              ${icon ? html`<div class="osd-programme-art" data-key="art">${icon}</div>` : ''}
              <div class="osd-programme-detail">
                <span class="osd-now-label">${t(status)}</span>
                ${view && start && end ? html`
                  <div class="osd-programme-title">
                    <span class="osd-programme-title-text">${view.title}</span>${programTitleLabel(view)}
                  </div>
                  <div class="osd-programme-time">
                    <span>${formatTime(start)} - ${formatTime(end)}</span>
                    ${remaining > 0 || state.catchup ? html`<span class="osd-remaining">${state.catchup && !state.catchupClock
                      ? formatDuration(end.getTime() - start.getTime())
                      : remaining > 0 ? t('player.remaining', { duration: formatDuration(remaining) }) : ''}</span>` : ''}
                  </div>` : ''}
              </div>
            </div>
            ${view ? programDescription('osd-description', view) : ''}
          </div>
          ${next ? this.nextRow(next, programView(source, next), !ProgramTranslation.translatable(source, current)) : ''}
        </div>` : state.dvr ? html`<div class="osd-now-label">${t(status)}</div>` : ''}
      ${progress}
      ${this.controls(state)}
    `);
  }

  private channelHeader(channel: Channel, number: number, extra: Safe | string = ''): Safe {
    return html`
      <div class="osd-channel">
        <div class="osd-channel-number">${number}</div>
        ${channel.logo ? html`<img class="osd-channel-logo" src="${channel.logo}" alt="">` : ''}
        <div class="osd-channel-name">${channel.name}</div>
        ${extra}
      </div>
    `;
  }

  updateMessage(message: string): void {
    const osd = $('#player-osd', this.container);
    if (!osd) return;
    this.renderMessage(osd, message, this.callbacks.getSnapshot());
    ProgramTranslation.release(this);
    // Keep the OSD visible so metadata can repaint over this once the stream
    // recovers (else "Reconnecting..." sticks) and it auto-hides otherwise.
    this.visible = true;
    show(osd);
    this.resetTimer();
  }

  refreshProgress(): void {
    if (!this.visible) return;
    const state = this.callbacks.getSnapshot();
    const playback = state.playback;
    if (!playback) return;
    if (!this.message) this.updateSteps(state);
    if (state.vodTitle !== null) {
      const dur = Number.isFinite(playback.duration) ? playback.duration : 0;
      this.setProgress(dur > 0 ? Math.min(playback.position, dur) / dur : 0);
      const current = $('.osd-time-current', this.container);
      if (current) current.textContent = formatPosition(playback.position);
      this.updateScrub(state.scrub);
      return;
    }
    const hasDvrBar = !!$('.osd-dvr-row', this.container);
    // LIVE leaves a catch-up only while its program is still on air.
    if (state.catchup && !this.message && !!state.catchupOnAir !== !!$('[data-golive]', this.container)) {
      this.render();
      return;
    }
    // DVR availability can flip after the OSD is already open (the seekable
    // window fills in a beat after tune-in). When the current layout no longer
    // matches, do a full render so the DVR bar appears/disappears on its own.
    const guideChanged = (state.nowPlaying?.start.getTime() ?? null) !== this.shownProgramme
      || (state.upcoming?.start.getTime() ?? null) !== this.shownUpcoming;
    if (!this.message && (!!state.dvr !== hasDvrBar || guideChanged)) {
      this.render();
      return;
    }
    // A movie file's length can arrive after the OSD opened; a message such
    // as "Resyncing…" stays up until playback replaces it.
    if (!this.message && !state.catchup && !state.dvr
        && (state.movieFile || !!state.startOver) !== !!$('[data-seekbar]', this.container)) {
      this.render();
      return;
    }
    if (state.startOver) {
      this.updatePlainLive(state);
      this.updateScrub(state.scrub);
      return;
    }
    if (state.dvr && state.nowPlaying) {
      const line = dvrTimeline(state.dvr, state.nowPlaying, state.liveEdgeAt);
      const bar = $('.osd-progress-bar', this.container) as HTMLElement | null;
      if (bar) {
        bar.style.marginLeft = `${line.from * 100}%`;
        bar.style.width = `${(line.pos - line.from) * 100}%`;
      }
      const aired = $('.osd-progress-aired', this.container) as HTMLElement | null;
      if (aired) {
        aired.style.left = `${line.from * 100}%`;
        aired.style.width = `${(line.now - line.from) * 100}%`;
      }
      const behind = $('.osd-dvr-behind', this.container);
      if (behind) behind.textContent = formatTime(line.clock);
      const offset = $('.osd-dvr-offset', this.container);
      if (offset) offset.textContent = dvrOffset(state.dvr);
      this.setLiveEdge(state.dvr.atLiveEdge);
      this.updateScrub(state.scrub);
      return;
    }
    if (state.dvr) {
      this.setProgress(state.dvr.fraction);
      const behind = $('.osd-dvr-behind', this.container);
      if (behind) {
        behind.textContent = state.dvr.atLiveEdge
          ? t('common.live')
          : `-${formatPosition(state.dvr.behindLive)}`;
      }
      this.setLiveEdge(state.dvr.atLiveEdge);
      this.updateScrub(state.scrub);
      return;
    }
    if (!state.catchup && !state.movieFile) {
      this.updatePlainLive(state);
      return;
    }
    this.updateScrub(state.scrub);
    const aired = $('.osd-progress-aired', this.container) as HTMLElement | null;
    if (aired && state.catchup) aired.style.width = `${airedFraction(state.catchup) * 100}%`;
    if (!Number.isFinite(playback.duration) || playback.duration <= 0) return;
    this.setProgress(Math.min(playback.position, playback.duration) / playback.duration);
    const current = $('.osd-time-current', this.container);
    if (current) current.textContent = positionLabel(playback.position, onAirClock(state));
  }

  /** Seek to the bar position under (x, y) when it's over the seek bar; returns
   *  whether it seeked. Used by both pointer clicks and OK over the bar. */
  seekAtPointer(x: number | null, y: number | null): boolean {
    const fraction = this.seekbarFraction(x, y);
    if (fraction === null) return false;
    this.callbacks.onSeekFraction(fraction);
    return true;
  }

  /** The seek-bar fraction under (x, y), or null when off the bar. */
  private seekbarFraction(x: number | null, y: number | null): number | null {
    if (x === null || y === null || !this.visible || !this.callbacks.canSeek()) return null;
    const bar = $('[data-seekbar]', this.container) as HTMLElement | null;
    if (!bar) return null;
    const rect = bar.getBoundingClientRect();
    const hit = rect.width > 0 && x >= rect.left && x <= rect.right &&
      y >= rect.top && y <= rect.bottom;
    // The focused control's hint can cover the bar without being a seek target.
    return hit && !this.hitsControl('.focused .osd-tooltip', x, y) ? (x - rect.left) / rect.width : null;
  }

  private scrubHost(scrub: PlayerOsdScrub | null): Safe {
    return html`<div class="osd-scrub-host" data-scrub-host>${this.scrubMarker(scrub)}</div>`;
  }

  private updateScrub(scrub: PlayerOsdScrub | null): void {
    const host = $('[data-scrub-host]', this.container) as HTMLElement | null;
    if (host) morph(host, this.scrubMarker(scrub));
    this.placeBubble();
  }

  // Center the bubble on the knob, pushed inward only where it would overhang
  // either end of the bar.
  private placeBubble(): void {
    const marker = $('[data-scrub]', this.container) as HTMLElement | null;
    const host = marker?.parentElement;
    const bubble = marker && $('.osd-scrub-bubble', marker) as HTMLElement | null;
    if (!marker || !host || !bubble) return;
    const width = bubble.offsetWidth;
    const knob = marker.offsetLeft;
    const left = Math.max(0, Math.min(host.clientWidth - width, knob - width / 2));
    bubble.style.transform = `translateX(${Math.round(left - knob)}px)`;
  }

  // A ghost knob at the pending target with a bubble above it: the server's
  // preview frame when one is available, the target time, and how far it is
  // from the playback position.
  private scrubMarker(scrub: PlayerOsdScrub | null): Safe {
    if (!scrub) return html``;
    const pct = Math.max(0, Math.min(1, scrub.fraction)) * 100;
    const behind = scrub.behindLive !== null && scrub.behindLive >= 1 ? `-${formatPosition(scrub.behindLive)}` : '';
    const time = scrub.behindLive !== null && !behind ? t('common.live')
      : scrub.clock ? formatTime(scrub.clock)
      : scrub.behindLive === null ? formatPosition(scrub.target) : behind;
    const delta = scrub.delta === null || Math.abs(scrub.delta) < 1 ? ''
      : `${scrub.delta > 0 ? '+' : '-'}${formatPosition(Math.abs(scrub.delta))}`;
    return html`
      <div class="osd-scrub" data-scrub style="left: ${pct}%">
        <div class="osd-scrub-bubble">
          ${this.scrubThumbnail(scrub.thumbnail)}
          <div class="osd-scrub-label">
            <span class="osd-scrub-time">${time}</span>
            ${delta ? html`<span class="osd-scrub-delta">${delta}</span>` : ''}
          </div>
        </div>
      </div>
    `;
  }

  private scrubThumbnail(thumb: SeekThumbnail | null): Safe | string {
    if (!thumb) return '';
    const tile = thumb.tile;
    if (!tile) {
      return html`
        <div class="osd-scrub-thumb" style="width: ${THUMB_WIDTH}px; height: ${THUMB_HEIGHT}px">
          <img class="osd-scrub-image osd-scrub-image--fit" data-key="thumb:${thumb.url}"
            src="${thumb.url}" alt="">
        </div>
      `;
    }
    // A sprite sheet: scale the sheet so one tile fills the frame, and shift it
    // so that tile shows through the frame's clipped window.
    const scale = THUMB_WIDTH / tile.w;
    const height = Math.round(tile.h * scale);
    return html`
      <div class="osd-scrub-thumb" style="width: ${THUMB_WIDTH}px; height: ${height}px">
        <img class="osd-scrub-image" data-key="thumb:${thumb.url}" src="${thumb.url}" alt=""
          style="width: ${Math.round(thumb.width * scale)}px; height: ${Math.round(thumb.height * scale)}px; left: ${-Math.round(tile.x * scale)}px; top: ${-Math.round(tile.y * scale)}px">
      </div>
    `;
  }

  private vodHeader(state: PlayerOsdSnapshot, extra: Safe | string = ''): Safe {
    return html`
      <div class="osd-channel">
        <div class="osd-channel-name">${state.vodTitle ?? ''}</div>
        ${extra}
      </div>
      ${state.vodDetail ? html`<div class="osd-vod-detail">${state.vodDetail}</div>` : ''}
    `;
  }

  // The VOD OSD reuses the Live markup: an `.osd-channel` header (movie/episode
  // title + shared stream-info) over the shared seekable `.osd-progress-row`.
  private renderVod(osd: HTMLElement, state: PlayerOsdSnapshot): void {
    if (state.upNextSeconds > 0 && state.upNext) {
      const next = state.upNext;
      const image = next.image && !this.failedIcons.has(next.image) ? next.image : '';
      morph(osd, html`
        <div class="osd-next-episode">
          ${image ? html`
            <div class="osd-programme-art${next.poster ? ' is-poster' : ''}" data-key="next-thumb:${image}">
              <img class="osd-programme-icon osd-next-episode-thumb" src="${image}" alt="">
            </div>` : ''}
          <div class="osd-next-episode-body">
            <div class="osd-next-episode-label">${t('player.upNext')}</div>
            <div class="osd-channel-name osd-next-episode-title">${next.title}</div>
            ${next.detail ? html`<div class="osd-vod-detail">${next.detail}</div>` : ''}
            <div class="osd-next-episode-time">${tp('player.playingIn', state.upNextSeconds)}</div>
            <div class="osd-next-episode-actions">
              <button data-key="next-play" data-focusable data-next-play><span class="osd-next-episode-icon">${raw(PLAY_ICON)}</span><span>${t('player.playNow')}</span></button>
              <button data-key="next-cancel" data-focusable data-next-cancel><span>${t('common.cancel')}</span></button>
            </div>
          </div>
        </div>
      `);
      return;
    }
    const playback = state.playback;
    const dur = playback && Number.isFinite(playback.duration) ? playback.duration : 0;
    const pos = playback ? Math.min(playback.position, dur || Infinity) : 0;
    morph(osd, html`
      ${this.vodHeader(state, this.renderStreamInfo(state.streamInfo))}
      ${this.positionRow(pos, dur, state.scrub)}
      ${this.controls(state)}
    `);
  }

  /** The programme icon `<img>`, or nothing if it has no URL or that URL already
   *  failed to load. Keyed by URL so morph reuses a loaded icon across re-renders
   *  (no reload/flicker); the delegated error listener drops a broken one. */
  private programmeIcon(url: string): Safe | string {
    if (!url || this.failedIcons.has(url)) return '';
    return html`<img class="osd-programme-icon" data-key="prog-icon:${url}" src="${url}" alt="">`;
  }

  private controls(state: PlayerOsdSnapshot): Safe {
    const live = state.vodTitle === null && !state.catchup && !state.movieFile;
    const atEdge = live && (state.dvr?.atLiveEdge ?? !state.liveLag);
    const offset = state.dvr ? dvrOffset(state.dvr)
      : state.nowPlaying ? plainLiveRow(state.nowPlaying, state.liveLag ?? 0).offset : '';
    const episodes = state.episodeNav;
    const steps = this.stepAvailability(state);
    const translation = ProgramTranslation.active ? t('ai.showOriginal') : t('ai.translateProgramInfo');
    const subtitles = t('player.subtitles');
    const audio = t('player.audioTrack');
    const menu = t('player.menu');
    return html`
      <div class="osd-controls" data-key="controls" data-nav-container data-nav-straight>
        <div class="osd-status">
          ${live && state.nowPlaying ? html`<span class="osd-dvr-offset">${offset}</span>` : ''}
          ${state.catchupOnAir || (live && (state.dvr || state.nowPlaying || state.liveLag)) ? html`
            <button class="osd-dvr-live ${atEdge ? 'is-live' : ''}" data-key="live" data-focusable data-golive
              aria-label="${t('player.goLive')}"><span>${t(atEdge ? 'common.live' : 'player.goLive')}</span></button>`
            : live ? html`<span class="osd-dvr-live is-live"><span>${t('common.live')}</span></span>` : ''}
        </div>
        <div class="osd-transport">
          ${episodes ? this.episodeButton(-1, episodes.previous) : ''}
          ${this.stepButton(-1, steps.back)}
          ${this.playPauseButton(state.playback?.paused ?? false)}
          ${this.stepButton(1, steps.forward)}
          ${episodes ? this.episodeButton(1, episodes.next) : ''}
        </div>
        <div class="osd-tools">
          ${this.canToggleTranslation(state) ? html`
            <button class="osd-translate" data-key="osd-translate" data-focusable data-osd-translate
              aria-pressed="${ProgramTranslation.active ? 'true' : 'false'}" aria-label="${translation}">
              <span class="edit-key key-green"></span>${controlIcon(AI_ICON, translation)}
            </button>` : ''}
          ${!live || state.canResyncLive ? this.resyncButton() : ''}
          <button data-key="subtitles" data-osd-menu="subtitles"
            ${raw(this.callbacks.hasSubtitles?.() ? 'data-focusable' : 'disabled')} aria-label="${subtitles}">${controlIcon(SUBTITLE_ICON, subtitles)}</button>
          <button data-key="audio" data-osd-menu="audio"
            ${raw(this.callbacks.hasAudio?.() ? 'data-focusable' : 'disabled')} aria-label="${audio}">${controlIcon(AUDIO_ICON, audio)}</button>
          <button data-key="menu" data-focusable data-osd-menu="main" aria-label="${menu}">${controlIcon(MORE_ICON, menu)}</button>
        </div>
      </div>
    `;
  }

  private stepAvailability(state: PlayerOsdSnapshot): { back: boolean; forward: boolean } {
    const range = state.stepRange;
    const pending = state.scrub && state.scrub.delta !== null ? state.scrub : null;
    const position = pending?.target ?? state.playback?.position ?? 0;
    return {
      back: !!range && position > range.min,
      forward: !!range && position < range.max && (!state.dvr?.atLiveEdge || !!pending),
    };
  }

  private updateSteps(state: PlayerOsdSnapshot): void {
    const steps = this.stepAvailability(state);
    this.setStepEnabled(-1, steps.back);
    this.setStepEnabled(1, steps.forward);
    this.restoreControlFocus();
  }

  private setStepEnabled(dir: 1 | -1, enabled: boolean): void {
    const button = this.container.querySelector<HTMLButtonElement>(`[data-step="${dir}"]`);
    if (!button || button.disabled !== enabled) return;
    button.disabled = !enabled;
    if (enabled) button.setAttribute('data-focusable', '');
    else button.removeAttribute('data-focusable');
  }

  // The card that counts down to the next item takes the place of the controls.
  private cardShown(): boolean {
    return this.visible && !!$('.osd-next-episode', this.container);
  }

  private restoreControlFocus(): void {
    const owner = Focus.owner();
    if (owner?.id !== 'view.player') return;
    const onCard = owner.focusKey === 'next-play' || owner.focusKey === 'next-cancel';
    if (this.cardShown() !== onCard) {
      if (onCard) owner.track(null);
      else owner.track('next-play', true);
      return;
    }
    if (onCard || !owner.focusKey) return;
    if (this.container.querySelector(`.osd-controls button[data-key="${owner.focusKey}"]:enabled`)) return;
    if (!this.container.querySelector('.osd-controls [data-playpause]')) return;
    if (this.pointerFocus) this.releaseControls();
    else owner.track('playpause');
  }

  private stepButton(dir: 1 | -1, enabled: boolean): Safe {
    const label = t(dir < 0 ? 'player.rewind' : 'player.fastForward');
    return html`<button data-key="step:${dir}" data-step="${dir}" ${raw(enabled ? 'data-focusable' : 'disabled')}
      aria-label="${label}">${controlIcon(SEEK_ICON, label)}</button>`;
  }

  private playPauseButton(paused: boolean): Safe {
    const label = t(paused ? 'player.play' : 'player.pause');
    return html`
      <button class="osd-dvr-btn" data-key="playpause" data-focusable data-playpause
        aria-label="${label}">
        ${controlIcon(paused ? PLAY_ICON : PAUSE_ICON, label)}
      </button>
    `;
  }

  // Kept, disabled, at either end of the season list so play/pause never moves.
  private episodeButton(step: 1 | -1, enabled: boolean): Safe {
    const label = t(step > 0 ? 'player.nextEpisode' : 'player.previousEpisode');
    return html`
      <button class="osd-episode-btn" data-key="episode:${step}" data-skip-episode="${step}" ${raw(enabled ? 'data-focusable' : 'disabled')}
        aria-label="${label}">
        ${controlIcon(step > 0 ? NEXT_EPISODE_ICON : PREVIOUS_EPISODE_ICON, label)}
      </button>
    `;
  }

  private resyncButton(): Safe {
    const label = t('player.resync');
    return html`
      <button class="osd-resync-btn" data-key="resync" data-focusable data-resync aria-label="${label}">
        ${controlIcon(RESYNC_ICON, label)}
      </button>
    `;
  }

  // A catch-up seek bar: position, the bar, and the duration. While the
  // program is still on air, the bar marks how much of it has aired, and
  // LIVE follows.
  private positionRow(
    pos: number, dur: number, scrub: PlayerOsdScrub | null,
    aired: number | null = null, clockFrom: number | null = null, clockEnd: Date | null = null,
  ): Safe {
    return html`
      <div class="osd-progress-row">
        <span class="osd-time-current">${positionLabel(pos, clockFrom)}</span>
        <div class="osd-progress" data-seekbar>
          ${aired !== null ? html`<div class="osd-progress-aired" style="width: ${aired * 100}%"></div>` : ''}
          <div class="osd-progress-bar" style="width: ${dur > 0 ? pos / dur * 100 : 0}%"></div>
          ${this.scrubHost(scrub)}
        </div>
        <span class="osd-time-end">${clockFrom === null ? (dur > 0 ? formatPosition(dur) : '') : formatTime(clockEnd ?? new Date((clockFrom + dur) * 1000))}</span>
      </div>
    `;
  }

  private dvrProgressRow(
    state: DvrState, scrub: PlayerOsdScrub | null,
    programme: Programme | null = null, edgeAt?: number,
  ): Safe {
    if (programme) {
      const line = dvrTimeline(state, programme, edgeAt);
      return html`
        <div class="osd-progress-row osd-dvr-row">
          <span class="osd-time-current osd-dvr-behind">${formatTime(line.clock)}</span>
          <div class="osd-progress" data-seekbar>
            <div class="osd-progress-aired"
              style="left: ${line.from * 100}%; width: ${(line.now - line.from) * 100}%"></div>
            <div class="osd-progress-bar"
              style="margin-left: ${line.from * 100}%; width: ${(line.pos - line.from) * 100}%"></div>
            ${this.scrubHost(scrub)}
          </div>
          <span class="osd-time-end">${formatTime(programme.stop)}</span>
        </div>
      `;
    }
    return html`
      <div class="osd-progress-row osd-dvr-row">
        <span class="osd-time-current osd-dvr-behind">${state.atLiveEdge
          ? t('common.live')
          : `-${formatPosition(state.behindLive)}`}</span>
        <div class="osd-progress" data-seekbar>
          <div class="osd-progress-bar" style="width: ${state.fraction * 100}%"></div>
          ${this.scrubHost(scrub)}
        </div>
        <span class="osd-time-end">${t('common.live')}</span>
      </div>
    `;
  }

  // What follows the program shown; a catch-up of the program on air keeps it
  // as live does, so starting over doesn't change the OSD's height.
  private nextRow(upcoming: Programme, view: ProgramView, onlyTarget: boolean): Safe {
    return html`
      <div class="osd-next">
        <span class="osd-next-label">${t('player.next')}</span>
        <span class="osd-next-time">${formatTime(upcoming.start)}</span>
        <span class="osd-next-title">${programTitle(view, upcoming.title)}
        </span>
        ${onlyTarget && !view.ai && view.label ? html`<span class="program-translation-label is-title">${view.label}</span>` : ''}
      </div>
    `;
  }

  // The stream-info badges (resolution / HDR / DRM / fps / codecs / audio / subtitle),
  // shared by the Live and VOD OSD.
  private renderStreamInfo(info: PlayerOsdStreamInfo | null): Safe | string {
    if (!info) return '';
    return html`
      <div class="osd-stream-info">
        ${info.resolution
          ? html`<span class="si-badge si-badge--${info.resolution.tier}">${
              info.resolution.label
            }</span>`
          : ''}
        ${info.hdr ? html`<span class="si-badge si-badge--hdr">${info.hdr}</span>` : ''}
        ${info.drm ? html`<span class="si-pill">${info.drm}</span>` : ''}
        ${info.fps ? html`<span class="si-pill">${info.fps}fps</span>` : ''}
        ${info.videoCodec ? html`<span class="si-pill">${info.videoCodec}</span>` : ''}
        ${info.audioCodec ? html`<span class="si-pill si-audio-codec">${info.audioCodec}</span>` : ''}
        ${info.audio || info.subtitle ? html`<div class="osd-tracks">
          ${info.audio ? html`<span class="si-text">${audioTrackText(info.audio)}</span>` : ''}
          ${info.subtitle ? html`<span class="si-text">${t('player.subtitlesTrack', { name: info.subtitle })}</span>` : ''}
        </div>` : ''}
      </div>
    `;
  }

  // A paused live stream without a DVR window falls behind as it waits.
  private updatePlainLive(state: PlayerOsdSnapshot): void {
    if (state.dvr || this.message) return;
    const lag = state.liveLag ?? 0;
    if (!state.nowPlaying) {
      // Without a guide the LIVE badge becomes a button only once playback falls behind.
      if (!!lag !== !!$('[data-golive]', this.container)) this.render();
      return;
    }
    const row = plainLiveRow(state.nowPlaying, lag);
    this.setProgress(row.fraction);
    const current = $('.osd-time-current', this.container);
    if (current) current.textContent = formatTime(row.clock);
    const offset = $('.osd-dvr-offset', this.container);
    if (offset) offset.textContent = row.offset;
    this.setLiveEdge(!lag);
  }

  private setLiveEdge(atEdge: boolean): void {
    const live = $('.osd-dvr-live', this.container);
    if (live && live.classList.contains('is-live') !== atEdge) {
      live.classList.toggle('is-live', atEdge);
      const label = $('span', live);
      if (label) label.textContent = t(atEdge ? 'common.live' : 'player.goLive');
    }
    const label = $('.osd-now-label', this.container);
    if (label) label.textContent = t(atEdge ? 'player.now' : 'player.timeshift');
  }

  private setProgress(fraction: number): void {
    const bar = $('.osd-progress-bar', this.container) as HTMLElement | null;
    if (bar) bar.style.width = `${fraction * 100}%`;
  }

  private stopRepeat(): void {
    if (this.repeatTimer !== null) clearInterval(this.repeatTimer);
    this.repeatTimer = null;
  }

  private releaseControls(): void {
    this.pointerFocus = false;
    const owner = Focus.owner();
    if (owner?.id === 'view.player' && owner.focusKey) owner.track(this.cardShown() ? 'next-play' : null);
  }

  handleControlKey(action: Action, enter: boolean): boolean {
    const owner = Focus.owner();
    if (!this.visible || this.message || owner?.id !== 'view.player') return false;
    if (this.cardShown()) return this.handleCardKey(action, owner);
    if (this.pointerFocus) this.releaseControls();
    if (!owner.focusKey && !(enter && action === 'down')) return false;
    if (action !== 'select') this.clearPointer();
    const buttons = Array.from(this.container.querySelectorAll<HTMLButtonElement>('.osd-controls button:not(:disabled)'));
    if (!buttons.length) return false;
    const index = buttons.findIndex(b => b.dataset.key === owner.focusKey);
    this.resetTimer();
    if (index < 0) {
      this.releaseControls();
      if (!enter || action !== 'down') return false;
      owner.focus('playpause', 'key');
    } else if (action === 'up' || action === 'back') {
      this.releaseControls();
    } else if (action === 'select') {
      this.activate(buttons[index]);
    } else if (action === 'left' || action === 'right') {
      const next = buttons[index + (action === 'left' ? -1 : 1)];
      if (next) owner.focus(next.dataset.key ?? null, 'key');
    } else if (action !== 'down') {
      return false;
    }
    return true;
  }

  // The other keys keep their meaning: OK on Play now, Back, and CH+/CH-.
  private handleCardKey(action: Action, owner: FocusScope): boolean {
    if (action === 'left' || action === 'right') {
      this.pointerFocus = false;
      owner.focus(action === 'left' ? 'next-play' : 'next-cancel', 'key');
    } else if (action === 'select' && owner.focusKey === 'next-cancel') {
      this.callbacks.onCancelNext();
    } else {
      return false;
    }
    return true;
  }

  private activate(button: HTMLButtonElement): void {
    if (button.disabled) return;
    const data = button.dataset;
    if (data.step) this.callbacks.onStep?.(data.step === '1' ? 1 : -1);
    else if (data.playpause !== undefined) this.callbacks.onPauseToggle();
    else if (data.skipEpisode) this.callbacks.onSkipEpisode(data.skipEpisode === '1' ? 1 : -1);
    else if (data.golive !== undefined) this.callbacks.onGoLive();
    else if (data.resync !== undefined) this.callbacks.onResync();
    else if (data.osdTranslate !== undefined) this.toggleTranslation();
    else if (data.osdMenu === 'main' || data.osdMenu === 'subtitles' || data.osdMenu === 'audio') {
      this.releaseControls();
      this.callbacks.onMenu?.(data.osdMenu);
    }
  }

  private onPointerRelease(x: number, y: number): void {
    if (this.repeated) {
      this.repeated = false;
      return;
    }
    const state = this.callbacks.getSnapshot();
    if (state.upNextSeconds > 0) {
      if (this.hitsControl('[data-next-play]', x, y)) this.callbacks.onPlayNext();
      else if (this.hitsControl('[data-next-cancel]', x, y)) this.callbacks.onCancelNext();
      return;
    }
    if (this.seekAtPointer(x, y)) return;
    for (const button of Array.from(this.container.querySelectorAll<HTMLButtonElement>('.osd-controls button'))) {
      const rect = button.getBoundingClientRect();
      if (rect.width && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        this.activate(button);
        return;
      }
    }
  }

  private canToggleTranslation(state: PlayerOsdSnapshot): boolean {
    if (this.callbacks.colorKeysTaken?.()) return false;
    if (ProgramTranslation.active) return true;
    if (state.vodTitle !== null) return false;
    const { current, next } = programsShown(state);
    const source = liveSource(state.channel);
    return ProgramTranslation.translatable(source, current) || ProgramTranslation.translatable(source, next);
  }

  toggleTranslation(): void {
    if (!this.visible || this.message || !this.canToggleTranslation(this.callbacks.getSnapshot())) return;
    ProgramTranslation.toggle();
    this.resetTimer();
  }

  private hitsControl(selector: string, x: number, y: number): boolean {
    const element = $(selector, this.container) as HTMLElement | null;
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && x >= rect.left && x <= rect.right &&
      y >= rect.top && y <= rect.bottom;
  }
}
