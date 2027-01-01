import { CONFIG } from '../config';
import { t } from '../i18n';
import { liveParentalRequest, ParentalControlService } from '../services/parental-control';
import { PlaylistService } from '../services/playlist-service';
import { StorageService } from '../services/storage-service';
import type {
  Action,
  CatchupInfo,
  Channel,
  ChannelScope,
  LivePlaybackSnapshot,
  PlaylistEntry,
} from '../types';
import { channelExactStreamIdentity, channelKey } from '../utils/channel';
import { replayProgramme, sameReplay } from '../utils/catchup-progress';
import { html, raw, show, hide } from '../utils/dom';
import { morph } from '../utils/morph';
import { isSourceEnabled } from '../utils/playlist';
import type { ChannelList } from './channel-list';
import type { Guide } from './guide';
import {
  favoriteIcon,
  FULLSCREEN_ICON,
  VOLUME_ICON,
  VOLUME_MUTED_ICON,
} from './icons';
import {
  fitUpcoming,
  livePreviewDetails,
  livePreviewHeading,
  livePreviewOverlay,
  previewPrograms,
  updateReplayProgress,
  shownPrograms,
  type LivePrograms,
} from './live-preview-markup';
import { liveSource, ProgramTranslation } from './program-translation';
import type { Player } from './player';
import { PlayerPresentation } from './player-presentation';
import { showToast } from './toast';

type PreviewHostView = 'channels' | 'player' | string;

export interface LivePreviewOptions {
  channelView: HTMLElement;
  player: Player;
  channelList: ChannelList;
  // The Guide draws its own window for the picture.
  guide: Pick<Guide, 'previewSlot' | 'showPreview' | 'updateReplayProgress'>;
  getCurrentView: () => PreviewHostView;
  showChannels: (preserveFocus: boolean) => void;
  showPlayer: () => void;
  // Shows the Guide again where the player covered it; false when it didn't.
  returnToGuide: () => boolean;
  playFullscreen: (
    index: number,
    catchup?: CatchupInfo,
    scope?: ChannelScope | null,
  ) => void;
  blurTabBar: () => void;
  expansionBlocked: () => boolean;
  isFavorite: (channel: Channel) => boolean;
  toggleFavorite: (channel: Channel) => void;
}

type PreviewControl = 'favorite' | 'mute' | 'fullscreen';

export class LivePreview {
  private state: LivePlaybackSnapshot | null = null;
  private inGuide = false;
  private control: PreviewControl | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly presentation: PlayerPresentation;
  private channelSet: Channel[] | null = null;
  private channelKey = '';
  private channelAvailable = true;
  private retainedUpload: Channel | null = null;
  // What airs now, then next, as of the last render.
  private programs: LivePrograms = { program: null, upcoming: [] };

  constructor(
    private readonly container: HTMLElement,
    private readonly options: LivePreviewOptions,
  ) {
    this.presentation = new PlayerPresentation(
      () => options.player.getVideoElement(),
      () => (this.inGuide ? options.guide.previewSlot : this.slot),
      rect => options.player.setVideoDisplay(rect),
      () => options.player.getAspectRatio(),
    );
    options.player.onAspectRatioChange(() => this.presentation.refresh());
    options.player.onPreviewProgressChange((position, duration) => {
      if (this.inGuide) options.guide.updateReplayProgress(position, duration);
      else if (this.state?.catchup) updateReplayProgress(this.container, this.state.catchup, position, duration);
    });
    ProgramTranslation.subscribe(() => {
      if (this.state) this.render();
    });
    container.setAttribute('data-self-activate', '');
    container.addEventListener('nav:hover', event => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const action = target.closest<HTMLElement>('[data-preview-action]')?.dataset.previewAction;
      if (action === 'favorite' || action === 'mute' || action === 'fullscreen') this.focus(action);
    });
    container.addEventListener('nav:unhover', event => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const action = target.closest<HTMLElement>('[data-preview-action]')?.dataset.previewAction;
      if (action !== this.control) return;
      this.blur();
      this.options.channelList.setPreviewFocused(false);
    });
    container.addEventListener('click', event => {
      const target = event.target;
      if (!this.state || !(target instanceof Element)) return;
      const action = target.closest<HTMLElement>('[data-preview-action]')?.dataset.previewAction;
      if (action === 'favorite') {
        this.focus('favorite');
        this.toggleFavorite();
      } else if (action === 'mute') {
        this.focus('mute');
        this.options.player.togglePreviewMute();
      } else if (action === 'fullscreen' || target.closest('.live-preview-slot')) {
        this.expand();
      }
    });
  }

  get isShowing(): boolean { return this.state !== null || this.inGuide; }

  private get focused(): boolean { return this.control !== null; }

  private get slot(): HTMLElement | null {
    return this.container.querySelector('.live-preview-slot');
  }

  hintState(): 'off' | 'ready' | 'active' {
    if (!StorageService.getLivePreview()) return 'off';
    return this.options.player.getLivePlaybackSnapshot() ? 'active' : 'ready';
  }

  beforeViewChange(view: PreviewHostView): void {
    const { player } = this.options;
    if (view !== 'channels' && view !== 'epg' && view !== 'player' && player.isInLivePreview()) player.stop();
    if (view === 'player') player.exitLivePreview();
  }

  selectChannel(
    index: number,
    catchup?: CatchupInfo,
    scope: ChannelScope | null = null,
    mode: 'preview' | 'expand-current' | 'fullscreen' = 'preview',
  ): void {
    if (!StorageService.getLivePreview() || mode === 'fullscreen'
        || (catchup && this.options.getCurrentView() !== 'epg')) {
      this.options.playFullscreen(index, catchup, scope);
      return;
    }
    const channel = PlaylistService.getByIndex(index);
    if (!channel) return;
    this.options.blurTabBar();
    const current = this.options.player.getLivePlaybackSnapshot();
    const isCurrent = !!current
      && sameReplay(current.catchup?.info, catchup)
      && channelExactStreamIdentity(current.channel) === channelExactStreamIdentity(channel);
    if (mode === 'expand-current' && this.isShowing && isCurrent) {
      this.expand();
      return;
    }
    this.options.player.enterLivePreview();
    if (!isCurrent) {
      this.options.player.play(index, catchup, scope);
    }
    if (this.options.getCurrentView() !== 'epg') this.options.channelList.render(false);
    this.refresh();
  }

  /** On the way to the Guide: whether live playback goes on in its window. */
  keepForGuide(): boolean {
    if (!StorageService.getLivePreview()
        || !this.options.player.getLivePlaybackSnapshot()) return false;
    this.options.player.enterLivePreview();
    return true;
  }

  focusControls(): boolean {
    if (this.options.channelList.isEditing) return false;
    return this.focus();
  }

  leaveControls(restoreListFocus: boolean): void {
    this.blur();
    this.options.channelList.setPreviewFocused(false);
    if (restoreListFocus) this.options.channelList.restoreFocus();
  }

  handleAction(action: Action): boolean {
    if (action === 'stop' && this.isShowing) {
      this.close();
      return true;
    }
    if (!this.options.channelList.isEditing && this.handleControlAction(action)) return true;
    return false;
  }

  handleBack(): boolean {
    if (this.handleControlAction('back')) return true;
    if (!this.isShowing) return false;
    this.close();
    return true;
  }

  close(): void {
    if (!this.isShowing && !this.options.player.isInLivePreview()) return;
    this.leaveControls(false);
    this.options.player.stop();
  }

  /** Back from the full screen to the Guide it was opened over. */
  returnToGuide(): boolean {
    if (!StorageService.getLivePreview()
        || !this.options.player.getLivePlaybackSnapshot()) return false;
    return this.options.returnToGuide();
  }

  returnFromFullscreen(restoreListFocus: boolean): boolean {
    if (!StorageService.getLivePreview()) return false;
    const state = this.options.player.getLivePlaybackSnapshot();
    if (!state) return false;
    this.options.player.enterLivePreview();
    this.options.showChannels(restoreListFocus);
    const index = this.options.player.getCurrentIndex();
    if (state.catchup) this.options.channelList.setPlaying(index, replayProgramme(state.catchup.info));
    else this.options.channelList.setPlaying(index);
    this.options.channelList.render(false);
    if (restoreListFocus) {
      requestAnimationFrame(() => {
        if (this.options.getCurrentView() === 'channels'
            && this.options.player.isInLivePreview()) {
          this.options.channelList.highlightEntryPoint();
        }
      });
    }
    return true;
  }

  onSourcesChanged(previous: PlaylistEntry[], next: PlaylistEntry[]): void {
    const channel = this.options.player.getLivePlaybackSnapshot()?.channel;
    if (!channel) return;
    for (const source of previous) {
      if (source.source !== 'upload' || !channel.playlistIds.includes(source.id)) continue;
      const replacement = next.find(entry => entry.id === source.id);
      if (replacement && !isSourceEnabled(replacement)) {
        this.retainedUpload = null;
      } else if (!replacement || replacement.revision !== source.revision) {
        // The file changed, not the active stream. Keep only this session.
        this.retainedUpload = channel;
        this.channelSet = null;
      }
    }
  }

  canResumePlayback(): boolean {
    const { player } = this.options;
    if (!player.isInLivePreview()) return true;
    const state = player.getLivePlaybackSnapshot();
    if (!StorageService.getLivePreview()) return false;
    if (state && !this.isChannelAvailable(state.channel)) {
      showToast(t('preview.sourceUnavailable'));
      return false;
    }
    return true;
  }

  refresh(): void {
    const { channelView, player } = this.options;
    const currentView = this.options.getCurrentView();
    const state = player.getLivePlaybackSnapshot();
    if (state?.channel !== this.retainedUpload) this.retainedUpload = null;
    if (state && player.isInLivePreview() && !StorageService.getLivePreview()) {
      player.stop();
      return;
    }
    const shouldShow = (currentView === 'channels' || currentView === 'epg')
      && StorageService.getLivePreview() && !!state;
    if (shouldShow && state && !this.isChannelAvailable(state.channel)) {
      player.stop();
      showToast(t('preview.sourceUnavailable'));
      return;
    }
    // A relock that hides the channel from every list leaves no window on it.
    if (shouldShow && state && ParentalControlService.isConcealed(liveParentalRequest(state.channel))) {
      player.stop();
      return;
    }
    const wasShowing = this.isShowing;
    const inGuide = shouldShow && currentView === 'epg';
    channelView.classList.toggle('has-live-preview', shouldShow && !inGuide);
    if (inGuide && state) {
      this.showInGuide(state);
      return;
    }
    this.inGuide = false;
    if (currentView === 'epg') this.options.guide.showPreview(null);
    if (shouldShow && state) this.show(state);
    else this.hidePreview(currentView, state, wasShowing);
  }

  refreshLayout(): void {
    this.presentation.refresh();
    if (this.state) {
      this.fitPrograms();
      this.gatherTranslations();
    }
  }

  private applyState(state: LivePlaybackSnapshot | null): void {
    this.state = state;
    if (!state) {
      this.control = null;
      this.programs = { program: null, upcoming: [] };
      this.options.channelList.showPreviewTranslations([]);
      hide(this.container);
      this.stopRefreshTimer();
      return;
    }
    show(this.container);
    this.render();
    this.startRefreshTimer(this.programs);
  }

  private startRefreshTimer({ program, upcoming }: LivePrograms): void {
    this.stopRefreshTimer();
    if (document.hidden) return;
    // The clock and remaining minutes can tick at different seconds.
    const now = Date.now();
    const minute = CONFIG.PLAYER.LIVE_PREVIEW_REFRESH_MS;
    let delay = minute - now % minute;
    const remaining = program ? program.stop.getTime() - now : 0;
    if (remaining > 0) delay = Math.min(delay, remaining % minute || minute);
    const next = upcoming.length ? upcoming[0].start.getTime() - now : 0;
    if (next > 0) delay = Math.min(delay, next);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh();
    }, delay);
  }

  suspend(): void {
    this.presentation.refresh();
    this.stopRefreshTimer();
  }

  private stopRefreshTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private focus(control: PreviewControl = 'mute'): boolean {
    if (!this.state) return false;
    this.control = control;
    this.options.blurTabBar();
    this.options.channelList.setPreviewFocused(true, `preview-${control}`);
    this.render();
    return true;
  }

  private blur(): void {
    if (!this.control) return;
    this.control = null;
    this.render();
  }

  private handleControlAction(action: Action): boolean {
    if (!this.focused) return false;
    if (action === 'back') {
      this.close();
    } else if (action === 'left'
        && (this.control === 'mute' || this.control === 'favorite')) {
      this.leaveControls(true);
    } else if (action === 'left' && this.control === 'fullscreen') {
      this.focus('mute');
    } else if (action === 'right' && this.control === 'mute') {
      this.focus('fullscreen');
    } else if (action === 'up' && this.control !== 'favorite') {
      this.focus('favorite');
    } else if (action === 'down' && this.control === 'favorite') {
      this.focus('fullscreen');
    } else if (action === 'select') {
      if (this.control === 'favorite') this.toggleFavorite();
      else if (this.control === 'mute') this.options.player.togglePreviewMute();
      else this.expand();
    } else if (action === 'green') {
      this.toggleFavorite();
    } else if (action !== 'up' && action !== 'down') {
      return false;
    }
    return true;
  }

  private toggleFavorite(): void {
    if (!this.state) return;
    this.options.toggleFavorite(this.state.channel);
    this.render();
  }

  expand(): void {
    if (!this.isShowing || this.options.channelList.isEditing
        || this.options.expansionBlocked()) return;
    this.options.blurTabBar();
    this.leaveControls(false);
    this.options.showPlayer();
    this.options.player.showOSD();
  }

  private isChannelAvailable(channel: Channel): boolean {
    if (channel === this.retainedUpload) return true;
    const enabledSources = StorageService.getPlaylists()
      .filter(isSourceEnabled).map(source => source.id);
    if (!channel.playlistIds.some(id => enabledSources.includes(id))) return false;
    const key = channelKey(channel);
    if (this.channelSet !== PlaylistService.allChannels || this.channelKey !== key) {
      this.channelSet = PlaylistService.allChannels;
      this.channelKey = key;
      this.channelAvailable = PlaylistService.allChannels
        .some(item => channelKey(item) === key);
    }
    return this.channelAvailable || PlaylistService.hasFailedSource(
      channel.playlistIds.filter(id => enabledSources.includes(id)),
    );
  }

  private show(state: LivePlaybackSnapshot): void {
    this.options.player.enterLivePreview();
    this.applyState(state);
    this.presentation.showPreview();
  }

  private showInGuide(state: LivePlaybackSnapshot): void {
    this.options.player.enterLivePreview();
    if (!this.inGuide) {
      this.options.channelList.setPreviewFocused(false);
      this.applyState(null);
      this.inGuide = true;
    }
    this.options.guide.showPreview(state);
    this.startRefreshTimer(previewPrograms(state));
    // A Guide just opened draws its window only after this; App refreshes again then.
    if (this.options.guide.previewSlot) this.presentation.showPreview();
  }

  private hidePreview(
    currentView: PreviewHostView,
    state: LivePlaybackSnapshot | null,
    wasShowing: boolean,
  ): void {
    const restoreListFocus = this.focused && currentView === 'channels';
    this.options.channelList.setPreviewFocused(false);
    if (wasShowing && currentView === 'player' && state) {
      this.stopRefreshTimer();
      this.presentation.showFullscreen();
    } else if (currentView !== 'player' || !state) {
      this.presentation.showFullscreen();
    }
    this.applyState(null);
    if (wasShowing && !state) {
      this.options.channelList.setPlaying(-1);
      this.options.channelList.render(false);
    }
    if (restoreListFocus) this.options.channelList.restoreFocus();
  }

  private render(): void {
    const state = this.state;
    if (!state) return;
    const now = new Date();
    const programs = previewPrograms(state);
    this.programs = programs;
    const favorite = this.options.isFavorite(state.channel);
    const muteLabel = t(state.muted ? 'preview.unmute' : 'preview.mute');
    morph(this.container, html`
      ${livePreviewHeading(state.channel, now, html`
        <button class="live-preview-favorite ${this.control === 'favorite' ? 'focused' : ''}"
                data-key="preview-favorite" data-focusable data-preview-action="favorite"
                aria-label="${t('player.toggleFavorite')}" aria-pressed="${String(favorite)}">
          ${raw(favoriteIcon(favorite))}
        </button>`)}
      <div class="live-preview-slot" data-key="preview-slot" aria-label="${t('preview.fullScreen')}">
        ${livePreviewOverlay(state)}
        <div class="live-preview-controls" data-key="preview-controls" data-nav-container>
          <button class="live-preview-button ${this.control === 'mute' ? 'focused' : ''}"
                  data-key="preview-mute" data-focusable data-preview-action="mute"
                  aria-label="${muteLabel}" aria-pressed="${String(state.muted)}">
            ${raw(state.muted ? VOLUME_MUTED_ICON : VOLUME_ICON)}
          </button>
          <button class="live-preview-button ${this.control === 'fullscreen' ? 'focused' : ''}"
                  data-key="preview-fullscreen" data-focusable data-preview-action="fullscreen"
                  aria-label="${t('preview.fullScreen')}">
            ${raw(FULLSCREEN_ICON)}
          </button>
        </div>
        ${this.control === 'mute' || this.control === 'fullscreen' ? html`
          <div class="live-preview-legend" data-key="preview-legend">
            <span class="live-preview-hint"><span class="live-preview-key">OK</span>
              <span class="live-preview-hint-label">${
              this.control === 'mute' ? muteLabel : t('preview.fullScreen')
            }</span></span>
          </div>` : ''}
      </div>
      ${livePreviewDetails(state, programs, now)}
    `);
    this.fitPrograms();
    this.gatherTranslations();
  }

  // What airs now and the next programs that fit show translated while
  // translation is on; Live sends them with its rows.
  private gatherTranslations(): void {
    const state = this.state;
    if (!state) return;
    const source = liveSource(state.channel);
    this.options.channelList.showPreviewTranslations(
      shownPrograms(this.container, this.programs).map(text => ({ source, text })));
  }

  private fitPrograms(): void {
    fitUpcoming(this.container);
  }
}
