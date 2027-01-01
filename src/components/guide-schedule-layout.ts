import type { Action, CatchupProgressEntry, Channel, Programme } from '../types';
import { html, inShownView, raw, type Safe } from '../utils/dom';
import { morph } from '../utils/morph';
import { channelKey } from '../utils/channel';
import { PlaylistService } from '../services/playlist-service';
import { EpgService } from '../services/epg-service';
import { StorageService } from '../services/storage-service';
import { catchupProgramme, isSameCatchupProgramme } from '../utils/catchup-progress';
import { XtreamArchiveService } from '../services/xtream-archive';
import {
  formatTime,
  formatDayLabel,
  displayDayKey,
  startOfDisplayDay,
  addDisplayDays,
  formatDuration,
} from '../utils/time';
import { ChannelLogoLoader } from './channel-logo-loader';
import { bellIcon, REPLAY_ICON } from './icons';
import { clickHint, okHint } from './key-hints';
import { liveSource, ProgramTranslation, programDescription, programTitleLabel, programView, translateHint } from './program-translation';
import { channelLockBadge } from './parental-badge';
import { t, tp } from '../i18n';
import { VirtualList } from '../utils/virtual-list';
import { hasCatchup } from '../utils/catchup-url';
import { liveBadge } from './live-badge';
import { rowFocusLayer } from '../navigation/row-focus-band';
import {
  fitUpcoming,
  guidePreviewSlot,
  livePreviewDetails,
  livePreviewHeading,
  livePreviewOverlay,
  previewPrograms,
} from './live-preview-markup';
import { keyIndex, PANE_SETTLE_MS, previewPlays, type GuideFrame, type GuideHost, type GuideLayoutView, type GuideState, type RingProgramme } from './guide-layout';

export const CHANNEL_ROW_SIZE = 72;
const CHANNEL_FOCUS_LAYER = rowFocusLayer('epg-channel-focus-band');
const ROW_SELECTORS: Record<string, string> = {
  channel: '#epg-channels [data-channel-idx="%"]',
  day: '#epg-dates [data-day-index="%"]',
  prog: '#epg-programmes [data-prog-idx="%"]',
};
// Seed sizes only: rows are content-sized (a one-line description is shorter
// than a two-line one), so the real heights are measured after each render.
const PROGRAMME_ROW_ESTIMATE = 80;
const PROGRAMME_WITH_DESCRIPTION_ESTIMATE = 108;
const VIRTUAL_OVERSCAN = 8;
const EPG_VIEWPORT_FALLBACK = 900;

// The Channel schedule: the channels, then the days and programmes of the selected one.
export class ScheduleLayout implements GuideLayoutView {
  private readonly container: HTMLElement;
  private readonly state: GuideState;
  private selectedDay = 0;
  private dayInitialized = false;
  private firstDay: number | null = null;
  private focusProg = 0;
  private mountedChannels = { start: 0, end: 0 };
  private mountedProgrammes = { start: 0, end: 0 };
  private readonly channelVirtualizer = new VirtualList({
    itemSize: CHANNEL_ROW_SIZE,
    overscan: VIRTUAL_OVERSCAN,
    fallbackViewportSize: EPG_VIEWPORT_FALLBACK,
  });
  private readonly programmeVirtualizer = new VirtualList({
    overscan: VIRTUAL_OVERSCAN,
    fallbackViewportSize: EPG_VIEWPORT_FALLBACK,
  });
  private programmeSource: Programme[] | null = null;
  private programmeSizeKey = '';
  private besideWindow = false;
  private programmeCount = 0;
  private measuredProgrammes = new Set<number>();
  private programmeMeasureFrame: number | null = null;
  private programmeMeasureGeneration = 0;
  private dateCount = 0;
  // While the D-pad runs down the channel column, the programme pane keeps
  // the channel it shows until the selection settles.
  private paneChannelIdx = -1;
  private paneTimer: ReturnType<typeof setTimeout> | null = null;
  private programmeTimer: ReturnType<typeof setTimeout> | null = null;
  private programmesCache: {
    index: number;
    epgId: string;
    day: number;
    source: Programme[] | null;
    guide: number;
    mapping: number;
    list: Programme[];
  } | null = null;
  private readonly logos = new ChannelLogoLoader();
  // Whether the OK being handled let go of a held pane.
  private heldPane = false;

  constructor(private readonly host: GuideHost) {
    this.container = host.container;
    this.state = host.state;
  }

  // Its rows are gone or hidden, so their logos and translations are not wanted
  // any more; the Timeline asks for those of its own cells.
  release(): void {
    if (this.programmeTimer !== null) clearTimeout(this.programmeTimer);
    this.programmeTimer = null;
    ProgramTranslation.release(this);
    this.logos.cancel();
  }

  leaveView(): void {
    this.release();
  }

  click(_event: MouseEvent, target: HTMLElement): boolean {
    const channelItem = target.closest<HTMLElement>('#epg-channels [data-channel-idx]');
    if (channelItem) {
      this.state.groupOpen = false;
      const idx = parseInt(channelItem.dataset.channelIdx!, 10);
      if (idx === this.state.selectedChannelIdx && this.state.focusCol === 'channels') {
        this.host.playChannelLive();
      } else {
        this.state.selectedChannelIdx = idx;
        this.state.focusCol = 'channels';
        this.focusProg = 0;
        this.host.render();
      }
      return true;
    }
    const dateItem = target.closest<HTMLElement>('#epg-dates [data-day-index]');
    if (dateItem) {
      this.state.groupOpen = false;
      this.selectedDay = parseInt(dateItem.dataset.dayIndex!, 10);
      this.state.focusCol = 'dates';
      this.focusProg = 0;
      this.host.render();
      return true;
    }
    const progItem = target.closest<HTMLElement>('#epg-programmes [data-prog-idx]');
    if (progItem) {
      this.state.groupOpen = false;
      this.focusProg = parseInt(progItem.dataset.progIdx!, 10);
      this.state.focusCol = 'programmes';
      this.host.render();
      if (this.state.focusCol === 'programmes') void this.host.activateFocusedProgramme();
      return true;
    }
    return false;
  }

  // The pointer lights a programme where it rests; the other columns answer it
  // with :hover alone.
  hover(target: HTMLElement): void {
    const item = target.closest<HTMLElement>('#epg-programmes [data-prog-idx]');
    if (!item) return;
    this.lightProgramme(parseInt(item.dataset.progIdx!, 10));
    this.host.paint('pointer');
    this.updateHints();
  }

  /** True for a scroll of one of its lists, which then needs a render. */
  scrolled(list: HTMLElement, offset: number): boolean {
    if (list.classList.contains('epg-channel-list')) this.channelVirtualizer.setScrollOffset(offset);
    else if (list.classList.contains('epg-programmes-pane')) this.programmeVirtualizer.setScrollOffset(offset);
    else return false;
    return true;
  }

  beforeKey(action: Action): void {
    const settling = this.state.focusCol === 'channels'
      && (action === 'up' || action === 'down' || action === 'channel_up' || action === 'channel_down');
    // OK tunes the channel at once; a pane rendered first would only delay it.
    const tuning = this.state.focusCol === 'channels' && action === 'select'
      && !this.state.groupOpen && !this.host.searchInputFocused();
    this.heldPane = tuning && this.releasePane();
    if (!tuning && !settling && this.releasePane()) this.host.render();
  }

  // Moves inside the programme list skip the render; the legend follows the keys.
  afterKey(): void {
    this.updateHints();
  }

  act(action: Action): void {
    const tabs = PlaylistService.playlistTabs;
    const showTabs = tabs.length > 1;
    const tabIds = ['', ...tabs.map(tab => tab.id)];
    const visibleChannels = this.host.visibleChannels();
    const selectedVisibleIdx = visibleChannels.findIndex(
      item => item.globalIndex === this.state.selectedChannelIdx,
    );
    if (this.state.focusCol === 'programmes' && this.programmesCache) {
      const channel = PlaylistService.channels[this.paneChannel()];
      const id = channel && EpgService.findChannelId(channel, true);
      if (!id || id !== this.programmesCache.epgId || EpgService.getProgrammes(id) !== this.programmesCache.source) {
        this.host.render();
        if (this.state.focusCol !== 'programmes') return;
      }
    }
    const progCount = this.getCurrentProgrammes().length;

    switch (action) {
      case 'up':
        if (this.state.focusCol === 'channels') {
          if (selectedVisibleIdx > 0) {
            this.moveChannel(visibleChannels[selectedVisibleIdx - 1].globalIndex);
          } else {
            this.state.focusCol = 'filters';
            this.state.filterFocus = 'group';
            this.host.render();
          }
        } else if (this.state.focusCol === 'filters' && showTabs) {
          this.state.playlistFocusIdx = Math.max(0, tabIds.indexOf(this.state.selectedPlaylist));
          this.state.focusCol = 'playlists';
          this.host.render();
        } else if (this.state.focusCol === 'filters' || this.state.focusCol === 'playlists') {
          this.host.revealTabBar(); // topmost row: hand focus to the docked tab bar
        } else if (this.state.focusCol === 'legend') {
          this.host.revealTabBar();
        } else if (this.state.focusCol === 'programmes') {
          if (this.focusProg > 0) {
            this.lightProgramme(this.focusProg - 1);
          } else {
            this.state.focusCol = 'dates';
            this.host.render();
          }
        } else if (this.state.focusCol === 'dates') {
          this.host.revealTabBar();
        } else if (this.state.focusCol === 'preview') {
          this.state.focusCol = 'legend';
          this.host.render();
        }
        break;

      case 'down':
        if (this.state.focusCol === 'playlists') {
          this.state.focusCol = 'filters';
          this.state.filterFocus = 'group';
          this.host.render();
        } else if (this.state.focusCol === 'filters') {
          if (visibleChannels.length) this.state.focusCol = 'channels';
          this.host.render();
        } else if (this.state.focusCol === 'channels') {
          if (selectedVisibleIdx >= 0 && selectedVisibleIdx < visibleChannels.length - 1) {
            this.moveChannel(visibleChannels[selectedVisibleIdx + 1].globalIndex);
          }
        } else if (this.state.focusCol === 'legend' && previewPlays(this.state)) {
          this.state.focusCol = 'preview';
          this.host.render();
        } else if ((this.state.focusCol === 'dates' || this.state.focusCol === 'legend') && progCount) {
          this.state.focusCol = 'programmes';
          this.focusProg = 0;
          this.host.render();
        } else if (this.state.focusCol === 'programmes') {
          if (this.focusProg < progCount - 1) {
            this.lightProgramme(this.focusProg + 1);
          }
        }
        break;

      case 'left':
        if (this.state.focusCol === 'playlists') {
          if (this.state.playlistFocusIdx > 0) {
            this.state.playlistFocusIdx--;
            this.host.render();
          }
        } else if (this.state.focusCol === 'filters') {
          if (this.state.filterFocus === 'search') {
            this.state.filterFocus = 'group';
            this.host.render();
          } else {
            this.host.openGroupMenu();
          }
        } else if (this.state.focusCol === 'channels') {
          this.host.openGroupMenu();
        } else if (this.state.focusCol === 'dates') {
          if (this.selectedDay > 0) {
            this.selectedDay--;
            this.focusProg = 0;
            this.host.render();
          }
        } else if (this.state.focusCol === 'legend') {
          this.state.focusCol = 'dates';
          this.host.render();
        } else if (this.state.focusCol === 'programmes') {
          this.state.focusCol = 'channels';
          this.host.render();
        } else if (this.state.focusCol === 'preview') {
          this.state.focusCol = progCount ? 'programmes' : visibleChannels.length ? 'channels' : 'filters';
          if (!visibleChannels.length) this.state.filterFocus = 'search';
          this.focusProg = Math.max(0, Math.min(this.focusProg, progCount - 1));
          this.host.render();
        }
        break;

      case 'right':
        if (this.state.focusCol === 'playlists') {
          if (this.state.playlistFocusIdx < tabIds.length - 1) {
            this.state.playlistFocusIdx++;
            this.host.render();
          }
        } else if (this.state.focusCol === 'filters') {
          if (this.state.filterFocus === 'group') {
            this.state.filterFocus = 'search';
            this.host.render();
          } else if (!visibleChannels.length && previewPlays(this.state)) {
            this.state.focusCol = 'preview';
            this.host.render();
          }
        } else if (this.state.focusCol === 'channels' && progCount) {
          this.state.focusCol = 'programmes';
          this.focusProg = 0;
          this.host.render();
        } else if (this.state.focusCol === 'channels' || this.state.focusCol === 'programmes') {
          if (!previewPlays(this.state)) break;
          this.state.focusCol = 'preview';
          this.host.render();
        } else if (this.state.focusCol === 'dates') {
          const total = this.getDateOptions().length;
          if (this.selectedDay < total - 1) {
            this.selectedDay++;
            this.focusProg = 0;
            this.host.render();
          } else {
            this.state.focusCol = 'legend';
            this.host.render();
          }
        }
        break;

      case 'channel_up':
        if (this.state.focusCol === 'channels') {
          const next = Math.max(0, selectedVisibleIdx - 10);
          if (visibleChannels[next] && next !== selectedVisibleIdx) this.moveChannel(visibleChannels[next].globalIndex);
          break;
        } else if (this.state.focusCol === 'programmes') {
          this.lightProgramme(Math.max(0, this.focusProg - 10));
          break;
        }
        this.host.render();
        break;

      case 'channel_down':
        if (this.state.focusCol === 'channels') {
          const next = Math.min(visibleChannels.length - 1, selectedVisibleIdx + 10);
          if (visibleChannels[next] && next !== selectedVisibleIdx) this.moveChannel(visibleChannels[next].globalIndex);
          break;
        } else if (this.state.focusCol === 'programmes') {
          this.lightProgramme(Math.min(progCount - 1, this.focusProg + 10));
          break;
        }
        this.host.render();
        break;

      case 'select':
        if (this.state.focusCol === 'playlists') {
          this.host.selectPlaylist(tabIds[this.state.playlistFocusIdx] ?? '');
          this.host.render();
        } else if (this.state.focusCol === 'filters') {
          if (this.state.filterFocus === 'group') this.host.openGroupMenu();
          else this.host.openSearchInput();
        } else if (this.state.focusCol === 'channels') {
          if (this.state.selectedChannelIdx < 0) break;
          this.host.playChannelLive();
          // A PIN prompt keeps the Guide up; its pane must not stay on the last channel.
          if (this.heldPane && inShownView(this.container)) this.host.render();
        } else if (this.state.focusCol === 'programmes') {
          void this.host.activateFocusedProgramme();
        } else if (this.state.focusCol === 'dates') {
          if (!progCount) break;
          this.state.focusCol = 'programmes';
          this.focusProg = 0;
          this.host.render();
        } else if (this.state.focusCol === 'legend') {
          this.host.manageReminders();
        } else if (this.state.focusCol === 'preview') {
          this.host.expandPreview();
        }
        break;

      case 'red': {
        const days = this.getDateOptions();
        this.selectedDay = this.findAiringDayIndex(days);
        this.firstDay = days[0]?.getTime() ?? null;
        const programmes = this.readProgrammes();
        const now = Date.now();
        const airing = programmes.findIndex(p => p.stop.getTime() > now);
        this.focusProg = airing < 0 ? Math.max(0, programmes.length - 1) : airing;
        if (programmes.length) this.state.focusCol = 'programmes';
        else if (this.state.focusCol === 'programmes') this.state.focusCol = 'dates';
        this.host.blurSearchInput();
        this.host.render(true);
        break;
      }
    }
  }

  key(): string | null {
    switch (this.state.focusCol) {
      case 'channels':
        return this.state.selectedChannelIdx >= 0 ? `channel:${String(this.state.selectedChannelIdx)}` : null;
      case 'dates': return this.dateCount ? `day:${String(this.selectedDay)}` : null;
      case 'programmes':
        return this.focusProg < this.programmeCount ? `prog:${String(this.focusProg)}` : null;
      default: return null;
    }
  }

  resolve(key: string): HTMLElement | null {
    const colon = key.indexOf(':');
    const row = colon > 0 ? ROW_SELECTORS[key.slice(0, colon)] : undefined;
    return row ? this.container.querySelector<HTMLElement>(row.replace('%', key.slice(colon + 1))) : null;
  }

  // A virtual row scrolled out of the rendered window is still focused.
  hasRow(key: string): boolean {
    const prog = keyIndex(key, 'prog:');
    if (prog >= 0) return prog < this.programmeCount;
    const channel = keyIndex(key, 'channel:');
    return channel >= 0 && this.host.visibleChannels().some(item => item.globalIndex === channel);
  }

  reveal(key: string): boolean | null {
    const prog = keyIndex(key, 'prog:');
    if (prog >= 0) {
      return this.host.revealRow(this.container.querySelector<HTMLElement>('.epg-programmes-pane'),
        () => this.resolve(key), this.programmeVirtualizer, prog, (list) => {
          if (!this.programmeVirtualizer.coversViewport(this.mountedProgrammes, this.programmeCount, list.clientHeight)) {
            this.host.render();
          } else if (ProgramTranslation.active) {
            this.showScheduleTranslations(PlaylistService.channels[this.paneChannel()], this.getCurrentProgrammes(), list.clientHeight);
          }
        });
    }
    const channel = keyIndex(key, 'channel:');
    if (channel >= 0) {
      const index = this.host.visibleChannels().findIndex(item => item.globalIndex === channel);
      return this.host.revealRow(this.container.querySelector<HTMLElement>('.epg-channel-list'),
        () => this.resolve(key), this.channelVirtualizer, index, (list) => {
          const count = this.host.visibleChannels().length;
          if (!this.channelVirtualizer.coversViewport(this.mountedChannels, count, list.clientHeight)) this.host.render();
          else this.loadScheduleLogos(list);
        });
    }
    return false;
  }

  focusedProgramme(): Programme | undefined {
    return this.getCurrentProgrammes()[this.focusProg];
  }

  ringProgramme(): RingProgramme | null {
    if (this.state.focusCol !== 'programmes') return null;
    return {
      channel: PlaylistService.channels[this.state.selectedChannelIdx],
      programme: this.getCurrentProgrammes()[this.focusProg] ?? null,
    };
  }

  takesTranslateKey(): boolean {
    return true;
  }

  updateHints(): void {
    const hints = this.container.querySelector<HTMLElement>('.epg-hints');
    if (hints) morph(hints, this.hintsMarkup());
  }

  paintPreview(): void {
    const side = this.container.querySelector<HTMLElement>('.epg-preview-side');
    if (!side) return;
    morph(side, this.previewSideMarkup());
    fitUpcoming(side);
  }

  playingChanged(): void {
    this.updateHints();
  }

  private besidePreview(pane: Safe): Safe {
    if (!this.state.previewShown) return pane;
    return html`
      <div class="epg-preview-row ${this.state.playing ? 'has-picture' : ''}" data-key="epg-preview-row">
        ${pane}
        ${this.state.playing ? html`<div class="epg-preview-side" data-key="epg-preview-side">${this.previewSideMarkup()}</div>` : ''}
      </div>`;
  }

  // As Live shows it beside its channels.
  private previewSideMarkup(): Safe {
    const { playing } = this.state;
    if (!playing) return html``;
    const now = new Date();
    return html`
      ${livePreviewHeading(playing.channel, now)}
      ${guidePreviewSlot(true, livePreviewOverlay(playing))}
      ${livePreviewDetails(playing, previewPrograms(playing), now)}`;
  }

  translationsChanged(): void {
    // A translation or its label may take another line, so rows measure again.
    this.measuredProgrammes.clear();
    this.host.render();
  }

  archiveWindow(): { from: number; to: number } {
    const from = this.getDateOptions()[this.selectedDay]?.getTime() ?? Date.now();
    return { from, to: addDisplayDays(new Date(from), 1).getTime() };
  }

  archiveLoaded(channel: Channel): void {
    if (PlaylistService.channels[this.state.selectedChannelIdx] === channel) this.host.render();
  }

  /** Another channel is selected: its programmes start from the first. */
  resetProgramme(): void {
    this.focusProg = 0;
  }

  // Re-snaps to today: another timezone shifts the day boundaries, so the
  // remembered day *index* may point at the wrong day.
  resetDay(): void {
    this.dayInitialized = false;
    this.selectedDay = 0;
    this.focusProg = 0;
  }

  render(frame: GuideFrame): void {
    let { placeFocus } = frame;
    if (this.state.focusCol === 'timeline') this.state.focusCol = 'channels';
    const visibleChannels = this.host.visibleChannels();
    const channel = PlaylistService.channels[this.paneChannel()];
    const dateOptions = this.getDateOptions();
    this.dateCount = dateOptions.length;
    if (dateOptions.length > 0) {
      if (!this.dayInitialized) {
        this.selectedDay = this.findTodayIndex(dateOptions);
        this.dayInitialized = true;
      } else {
        if (this.firstDay !== null && this.firstDay !== dateOptions[0].getTime()) {
          const day = addDisplayDays(new Date(this.firstDay), this.selectedDay);
          const index = dateOptions.findIndex(option => option.getTime() === day.getTime());
          this.selectedDay = index < 0 ? this.findTodayIndex(dateOptions) : index;
        }
        this.selectedDay = Math.max(0, Math.min(this.selectedDay, dateOptions.length - 1));
      }
      this.firstDay = dateOptions[0].getTime();
    }
    const todayMs = startOfDisplayDay(new Date()).getTime();
    const previous = this.programmesCache;
    const programmes = this.readProgrammes();
    if (this.programmesCache?.list !== programmes) this.programmesCache = null;
    if (this.state.focusCol === 'programmes' && previous && previous.index === this.paneChannel()
        && previous.list !== programmes) {
      const selected = previous.list[this.focusProg];
      if (selected) {
        const start = selected.start.getTime();
        let index = programmes.indexOf(selected);
        if (index < 0) index = programmes.findIndex(p => p.start.getTime() === start && p.title === selected.title);
        if (index !== this.focusProg) {
          this.focusProg = Math.max(0, index);
          if (index < 0) this.state.focusCol = 'channels';
          placeFocus = true;
        }
      }
    }
    if ((!programmes.length && this.state.focusCol === 'programmes')
        || (!this.dateCount && this.state.focusCol === 'dates')) this.state.focusCol = 'channels';
    if (!visibleChannels.length && this.state.focusCol === 'channels'
        && !this.state.channelSearchPending && !this.state.loadingChannels) {
      this.state.focusCol = 'filters';
      this.state.filterFocus = 'group';
    }
    this.programmeCount = programmes.length;
    const epgId = channel ? EpgService.findChannelId(channel, true) : null;
    const programmeSource = epgId ? EpgService.getProgrammes(epgId) : null;
    if (programmeSource !== this.programmeSource) {
      this.programmeSource = programmeSource;
      this.programmeSizeKey = '';
    }
    const programmeSizeKey = [
      this.paneChannel(),
      this.selectedDay,
      programmes.length,
      programmes[0]?.start.getTime() ?? '',
      programmes[programmes.length - 1]?.start.getTime() ?? '',
    ].join(':');
    const besideWindow = previewPlays(this.state);
    if (programmeSizeKey !== this.programmeSizeKey) {
      this.programmeSizeKey = programmeSizeKey;
      this.measuredProgrammes.clear();
      this.programmeVirtualizer.setItemSizes(programmes.map(programme =>
        programme.description
          ? PROGRAMME_WITH_DESCRIPTION_ESTIMATE
          : PROGRAMME_ROW_ESTIMATE));
    } else if (besideWindow !== this.besideWindow) {
      // Keep the old heights as estimates until the narrower or wider rows are measured.
      this.measuredProgrammes.clear();
    }
    this.besideWindow = besideWindow;
    this.host.loadArchiveAvailability(channel);
    const previousChannelList = this.container.querySelector<HTMLElement>('.epg-channel-list');
    const previousProgrammeList = this.container.querySelector<HTMLElement>('.epg-programmes-pane');
    if (previousChannelList) {
      this.channelVirtualizer.setScrollOffset(previousChannelList.scrollTop);
    }
    if (previousProgrammeList) {
      this.programmeVirtualizer.setScrollOffset(previousProgrammeList.scrollTop);
    }
    const channelViewport = previousChannelList?.clientHeight || EPG_VIEWPORT_FALLBACK;
    const programmeViewport = previousProgrammeList?.clientHeight || EPG_VIEWPORT_FALLBACK;
    const selectedVisibleIdx = visibleChannels.findIndex(
      item => item.globalIndex === this.state.selectedChannelIdx,
    );
    if (this.state.focusCol === 'channels' && selectedVisibleIdx >= 0) {
      // Follow a reordered row only if the viewer hadn't scrolled it away.
      const old = previousChannelList?.querySelector<HTMLElement>('.epg-channel-item.selected');
      const position = Number(old?.dataset.channelPos);
      const top = position * CHANNEL_ROW_SIZE - this.channelVirtualizer.scrollOffset;
      if (placeFocus || (position !== selectedVisibleIdx && top >= 0 && top < channelViewport)) {
        this.channelVirtualizer.ensureVisible(selectedVisibleIdx, channelViewport);
      }
    }
    if (placeFocus && this.state.focusCol === 'programmes') {
      this.programmeVirtualizer.ensureVisible(this.focusProg, programmeViewport);
    }
    const channelRange = this.channelVirtualizer.getRange(
      visibleChannels.length,
      channelViewport,
    );
    this.mountedChannels = channelRange;
    const programmeRange = this.programmeVirtualizer.getRange(programmes.length, programmeViewport);
    this.mountedProgrammes = programmeRange;
    this.scheduleProgrammeChange(programmes);
    this.showScheduleTranslations(channel, programmes, programmeViewport);
    // Load catch-up progress once per render for the current channel.
    const channelHasCatchup = !!channel && hasCatchup(channel);
    let progressMap: Map<number, CatchupProgressEntry> | undefined;
    if (channelHasCatchup && channel) {
      const chKey = channelKey(channel);
      const entries = StorageService.getCatchupProgressList(chKey);
      progressMap = new Map(entries.map(e => [e.progStart, e]));
    }
    const progressOf = (p: Programme): CatchupProgressEntry | undefined => {
      const entry = progressMap?.get(p.start.getTime());
      return entry && isSameCatchupProgramme(entry, catchupProgramme(p)) ? entry : undefined;
    };

    morph(this.container, html`
      <div class="epg-view" data-key="epg-schedule">
        <div class="epg-main">
          <div class="epg-channels-pane ${this.state.focusCol === 'channels' || this.state.focusCol === 'playlists' || this.state.focusCol === 'filters' ? 'pane-focused' : ''}">
            ${frame.playlistTabs}
            <div class="epg-filter-bar">
              ${frame.groupControl}
              ${frame.searchBox}
            </div>
            <div class="epg-channel-pane-header">
              <span class="epg-channel-pane-count">${tp('channel.count', visibleChannels.length)}</span>
              <span class="epg-page-info">${channel?.name ?? ''}${programmes.length
                ? html` · ${tp('epg.programCount', programmes.length)}`
                : ''}</span>
            </div>
            <div class="epg-channel-list" id="epg-channels">
            ${visibleChannels.length ? html`
              <div class="epg-virtual-spacer"
                   style="height:${this.channelVirtualizer.getTotalSize(visibleChannels.length)}px">
              ${visibleChannels.slice(channelRange.start, channelRange.end)
                .map(({ channel: ch, globalIndex }, offset) => {
              const itemIndex = channelRange.start + offset;
              const sel = globalIndex === this.state.selectedChannelIdx;
              return html`
                <div class="epg-channel-item ${sel ? 'selected' : ''}"
                     data-key="ch:${String(globalIndex)}"
                     data-channel-idx="${globalIndex}" data-channel-key="${channelKey(ch)}"
                     data-channel-pos="${itemIndex}" data-hover-target
                     style="top:${this.channelVirtualizer.getItemOffset(itemIndex)}px">
                  <span class="epg-ch-num">${globalIndex + 1}</span>
                  ${this.logos.slot(ch.logo || EpgService.getChannelIcon(ch), ch.name)}
                  <span class="epg-ch-name">${raw(channelLockBadge(ch))}${ch.name}</span>
                </div>
              `;
            })}
              ${CHANNEL_FOCUS_LAYER}
              </div>
            ` : html`<div class="epg-no-channels">${
              t(this.state.loadingChannels ? 'app.loadingChannels' : 'channel.empty')
            }</div>`}
            </div>
          </div>
          <div class="epg-right-pane">
            <div class="epg-date-bar">
              <div class="epg-date-list ${this.state.focusCol === 'dates' ? 'pane-focused' : ''}" id="epg-dates" data-edge-scroll>
                ${dateOptions.map((d, i) => {
                  const sel = i === this.selectedDay;
                  const isToday = d.getTime() === todayMs;
                  const dayState = d.getTime() < todayMs ? 'day-past' : d.getTime() > todayMs ? 'day-future' : '';
                  const lbl = formatDayLabel(d);
                  return html`
                    <div class="epg-date-item ${sel ? 'selected' : ''} ${isToday ? 'today' : ''} ${dayState}"
                         data-key="${displayDayKey(d)}"
                         data-day-index="${i}" data-hover-target>
                      <span class="epg-date-weekday">${lbl.weekday}</span>
                      <span class="epg-date-date">${lbl.date}</span>
                    </div>
                  `;
                })}
              </div>
              ${this.host.legend()}
            </div>
            ${this.besidePreview(html`<div class="epg-programmes-pane ${this.state.focusCol === 'programmes' ? 'pane-focused' : ''}" id="epg-programmes">
              ${programmes.length === 0
                ? html`<div class="epg-no-data">${t('epg.noData')}</div>`
                : html`
                  <div class="epg-virtual-spacer"
                       style="height:${this.programmeVirtualizer.getTotalSize(programmes.length)}px">
                  ${programmes.slice(programmeRange.start, programmeRange.end).map((p, offset) => {
                    const i = programmeRange.start + offset;
                    const now = Date.now();
                    const startMs = p.start.getTime();
                    const stopMs = p.stop.getTime();
                    // Three temporal states drive the row's color: aired, live (airing
                    // now), and upcoming. Only replayable aired rows get the replay icon.
                    const state = stopMs <= now ? 'past' : startMs > now ? 'future' : 'live';
                    const current = state === 'live';
                    const catchupAvailable = state === 'past' && channel
                      ? XtreamArchiveService.isAvailable(channel, startMs, now, p.catchupId)
                      : false;
                    const replaying = channel && this.host.isReplaying(channel, p);
                    const progress = !replaying && catchupAvailable && channelHasCatchup ? progressOf(p) : undefined;
                    const view = programView(liveSource(channel), p);
                    return html`
                      <div class="epg-programme-item
                                  state-${state} ${current ? 'current' : ''} ${replaying ? 'is-playing' : ''}"
                           data-key="${String(p.start.getTime())}"
                           data-prog-idx="${i}" data-hover-target
                           style="top:${this.programmeVirtualizer.getItemOffset(i)}px">
                        <div class="epg-prog-time-col">
                          <span class="epg-prog-time">${formatTime(p.start)}</span>
                          <span class="epg-prog-dur">${catchupAvailable
                            ? raw(REPLAY_ICON)
                            : ''}<span>${formatDuration(stopMs - startMs)}</span></span>
                        </div>
                        <div class="epg-prog-body">
                          <div class="epg-prog-title">
                            ${current ? liveBadge() : ''}
                            <span>${view.title}</span>
                            ${programTitleLabel(view)}
                            ${state === 'future' && channel ? raw(bellIcon(this.host.hasReminder(channel, startMs))) : ''}
                            ${progress ? html`<span class="epg-catchup-badge ${progress.completed ? 'watched' : 'resume'}">${t(progress.completed ? 'epg.watched' : 'common.resume')}</span>` : ''}
                          </div>
                          ${progress && !progress.completed && progress.duration > 0 ? html`<div class="epg-catchup-progress"><div class="epg-catchup-progress-fill" style="width: ${Math.min(100, Math.max(0, Math.round(progress.position / progress.duration * 100)))}%"></div></div>` : ''}
                          ${programDescription('epg-prog-desc', view)}
                        </div>
                      </div>
                    `;
                  })}
                  </div>
                `
              }
            </div>`)}
            <div class="edit-hints epg-hints">${this.hintsMarkup()}</div>
          </div>
        </div>
      </div>
    `);

    this.scheduleProgrammeRowMeasurement();
    const side = this.container.querySelector<HTMLElement>('.epg-preview-side');
    if (side) fitUpcoming(side);

    const channelList = this.container.querySelector<HTMLElement>('.epg-channel-list');
    const programmeList = this.container.querySelector<HTMLElement>('.epg-programmes-pane');
    if (previousChannelList && channelList) {
      this.host.scrollGuard.syncOffset(
        channelList,
        'vertical',
        this.channelVirtualizer.scrollOffset,
      );
    }
    if (previousProgrammeList && programmeList) {
      this.host.scrollGuard.syncOffset(
        programmeList,
        'vertical',
        this.programmeVirtualizer.scrollOffset,
      );
    }
    frame.syncGroupList();
    // A fresh list's first pass never writes its scroll offsets; only this one moves it.
    if (placeFocus && !previousChannelList && channelList?.clientHeight) {
      this.host.render(true);
      return;
    }
    if (channelList) this.loadScheduleLogos(channelList);
    this.host.syncFocus();
  }

  private scheduleProgrammeChange(programmes: Programme[]): void {
    if (this.programmeTimer !== null) clearTimeout(this.programmeTimer);
    this.programmeTimer = null;
    if (!this.state.previewShown || !inShownView(this.container)) return;
    const now = Date.now();
    let next = Infinity;
    for (let i = this.mountedProgrammes.start; i < this.mountedProgrammes.end; i++) {
      const { start, stop } = programmes[i];
      if (start.getTime() > now) next = Math.min(next, start.getTime());
      if (stop.getTime() > now) next = Math.min(next, stop.getTime());
    }
    // A distant day can exceed the browser's signed 32-bit timer range.
    if (next - now > 0x7fffffff) return;
    this.programmeTimer = setTimeout(() => {
      this.programmeTimer = null;
      if (inShownView(this.container)) this.host.render();
    }, next - now);
  }

  private getDateOptions(): Date[] {
    // Day columns span the earliest..latest program START. Using start (not
    // stop) means a program that merely runs past midnight doesn't add an
    // empty day column for the day it spills into — it belongs to its start day.
    const range = this.host.guideRange();
    if (!range) return [];

    const firstDay = startOfDisplayDay(new Date(range.min));
    const lastDay = startOfDisplayDay(new Date(range.max));

    const opts: Date[] = [];
    let cur = firstDay;
    while (cur.getTime() <= lastDay.getTime()) {
      opts.push(cur);
      cur = addDisplayDays(cur, 1);
    }
    return opts;
  }

  private findTodayIndex(options: Date[]): number {
    if (!options.length) return 0;
    const todayMs = startOfDisplayDay(new Date()).getTime();
    for (let i = 0; i < options.length; i++) {
      if (options[i].getTime() === todayMs) return i;
    }
    return todayMs < options[0].getTime() ? 0 : options.length - 1;
  }

  // The day that lists what the shown channel has on now: the one before today
  // for a program that began ahead of midnight.
  private findAiringDayIndex(options: Date[]): number {
    const channel = PlaylistService.channels[this.paneChannel()];
    const epgId = channel ? EpgService.findChannelId(channel, true) : null;
    const now = Date.now();
    // Where programs overlap, the last to begin.
    const airing = epgId ? EpgService.getProgrammesIntersectingRange(epgId, now, now + 1).pop() : null;
    const started = airing && startOfDisplayDay(airing.start).getTime();
    const day = options.findIndex(option => option.getTime() === started);
    return day < 0 ? this.findTodayIndex(options) : day;
  }

  private getCurrentProgrammes(): Programme[] {
    return this.programmesCache?.list ?? [];
  }

  // Only a render replaces the list whose positions the viewer can activate.
  private readProgrammes(): Programme[] {
    const index = this.paneChannel();
    const channel = PlaylistService.channels[index];
    if (!channel) return [];
    const epgId = EpgService.findChannelId(channel, true);
    if (!epgId) return [];
    const options = this.getDateOptions();
    const dayStart = options[this.selectedDay];
    if (!dayStart) return [];
    const from = dayStart.getTime();
    const source = EpgService.getProgrammes(epgId);
    const cached = this.programmesCache;
    if (cached && cached.index === index && cached.epgId === epgId && cached.day === from
        && cached.source === source && cached.guide === EpgService.guideRevision
        && cached.mapping === EpgService.mappingRevision) {
      return cached.list;
    }
    const dayEnd = addDisplayDays(dayStart, 1).getTime();
    // Bucket each program by the day it STARTS, so one spanning midnight shows
    // on its start day only — not as a stray previous-day entry atop the next day.
    const list = EpgService.getProgrammesStartingInRange(epgId, from, dayEnd);
    this.programmesCache = {
      index, epgId, day: from, source,
      guide: EpgService.guideRevision, mapping: EpgService.mappingRevision, list,
    };
    return list;
  }

  paneChannel(): number {
    return this.paneTimer !== null ? this.paneChannelIdx : this.state.selectedChannelIdx;
  }

  // Moves the channel selection without a render: the row highlight moves
  // now, the programme pane once the selection settles.
  private moveChannel(globalIndex: number): void {
    if (this.paneTimer === null) this.paneChannelIdx = this.state.selectedChannelIdx;
    else clearTimeout(this.paneTimer);
    this.paneTimer = setTimeout(() => {
      this.paneTimer = null;
      // A hidden Guide renders the settled channel when it shows again.
      if (inShownView(this.container)) this.host.render();
    }, PANE_SETTLE_MS);
    const list = this.container.querySelector('#epg-channels');
    list?.querySelector(`[data-channel-idx="${String(this.state.selectedChannelIdx)}"]`)?.classList.remove('selected');
    list?.querySelector(`[data-channel-idx="${String(globalIndex)}"]`)?.classList.add('selected');
    this.state.selectedChannelIdx = globalIndex;
    this.focusProg = 0;
  }

  // A held pane still shows the previous channel; shows the right one first.
  // True when the pointer was on one of the programmes that replaced.
  settlePane(target: HTMLElement): boolean {
    if (!this.releasePane()) return false;
    this.host.render();
    return !!target.closest('#epg-programmes');
  }

  // True when a held pane was let go; the caller renders it.
  releasePane(): boolean {
    if (this.paneTimer === null) return false;
    clearTimeout(this.paneTimer);
    this.paneTimer = null;
    return true;
  }

  private loadScheduleLogos(list: HTMLElement): void {
    if (!inShownView(list)) return;
    const visible = this.channelVirtualizer.getVisibleRange(
      this.host.visibleChannels().length, list.clientHeight || EPG_VIEWPORT_FALLBACK);
    this.logos.update(list, row => {
      const index = Number(row.dataset.channelPos);
      return index >= visible.start && index < visible.end;
    }, (row, failed) => {
      const ch = PlaylistService.channels[Number(row.dataset.channelIdx)];
      return ch ? EpgService.getChannelIcon(ch, failed) : '';
    });
  }

  private scheduleProgrammeRowMeasurement(): void {
    const generation = ++this.programmeMeasureGeneration;
    if (this.programmeMeasureFrame !== null) {
      cancelAnimationFrame(this.programmeMeasureFrame);
    }
    this.programmeMeasureFrame = requestAnimationFrame(() => {
      this.programmeMeasureFrame = requestAnimationFrame(() => {
        this.programmeMeasureFrame = null;
        if (generation !== this.programmeMeasureGeneration) return;
        // The DOM already wraps at the new width, but the offsets still describe the old rows.
        const first = this.programmeVirtualizer.getVisibleRange(this.programmeCount).start;
        if (this.measureProgrammeRows()) this.applyProgrammeRowOffsets(first);
      });
    });
  }

  /** Programme rows are content-sized — a one-line description is shorter than a
   *  two-line one — so the seeded estimates are replaced by real heights once a
   *  row has been painted. Returns true when a size changed. */
  private measureProgrammeRows(): boolean {
    const updates: Array<{ index: number; size: number }> = [];
    this.container.querySelectorAll<HTMLElement>('.epg-programme-item').forEach((row) => {
      const index = parseInt(row.dataset.progIdx || '-1', 10);
      if (index < 0 || this.measuredProgrammes.has(index)) return;
      const size = row.getBoundingClientRect().height;
      if (size <= 0) return;
      this.measuredProgrammes.add(index);
      updates.push({ index, size });
    });
    return this.programmeVirtualizer.updateItemSizes(updates);
  }

  /** Re-place the rendered rows after a measurement instead of rendering again:
   *  the rows themselves are unchanged, only their offsets moved. */
  private applyProgrammeRowOffsets(first: number): void {
    const spacer = this.container.querySelector<HTMLElement>(
      '#epg-programmes .epg-virtual-spacer',
    );
    if (!spacer) return;
    const list = this.container.querySelector<HTMLElement>('.epg-programmes-pane');
    const anchor = this.programmeAnchor(list, first);
    const anchorTop = anchor ? anchor.getBoundingClientRect().top : 0;
    const rows = this.container.querySelectorAll<HTMLElement>('.epg-programme-item');
    spacer.style.height = `${this.programmeVirtualizer.getTotalSize(this.programmeCount)}px`;
    rows.forEach((row) => {
      const index = parseInt(row.dataset.progIdx || '-1', 10);
      if (index < 0) return;
      row.style.top = `${this.programmeVirtualizer.getItemOffset(index)}px`;
    });
    if (!anchor || !list) return;
    // Follow the anchor when rows above it change height.
    const delta = Math.round(anchor.getBoundingClientRect().top - anchorTop);
    if (!delta) return;
    this.host.scrollGuard.syncOffset(list, 'vertical', list.scrollTop + delta);
    this.programmeVirtualizer.setScrollOffset(list.scrollTop);
    this.host.render();
  }

  // Without a focused programme, preserve the top row as the preview comes and goes.
  private programmeAnchor(list: HTMLElement | null, first: number): HTMLElement | null {
    if (!list) return null;
    if (this.state.focusCol !== 'programmes') {
      if (!this.state.previewShown || !list.scrollTop) return null;
      return list.querySelector<HTMLElement>(`[data-prog-idx="${String(first)}"]`);
    }
    const row = this.container.querySelector<HTMLElement>(
      `#epg-programmes [data-prog-idx="${String(this.focusProg)}"]`,
    );
    if (!row) return null;
    const r = row.getBoundingClientRect();
    const l = list.getBoundingClientRect();
    return r.bottom > l.top && r.top < l.bottom ? row : null;
  }

  // Hover and the D-pad move within the column without a render: only the
  // pane highlight and the ring change. The scope paints the ring, and its
  // reveal renders a row outside the virtual window.
  private lightProgramme(idx: number): void {
    this.focusProg = idx;
    if (this.state.focusCol === 'programmes') return;
    this.state.focusCol = 'programmes';
    this.container.querySelectorAll('.pane-focused').forEach(el => el.classList.remove('pane-focused'));
    this.container.querySelector('.epg-programmes-pane')?.classList.add('pane-focused');
  }

  // The legend under the Channel schedule: what OK does where the keys rest,
  // then the color keys. It follows the ring, hover included.
  private hintsMarkup(): Safe {
    const ok = this.okHintLabel();
    return html`
      ${ok ? okHint(ok) : ''}
      ${clickHint('red', t('epg.backToNow'), 'epg-hint-now', { 'data-epg-now': '' })}
      ${this.host.canToggleTranslation() ? translateHint('epg-hint-translate', { 'data-epg-translate': '' }) : ''}
      <span class="edit-hint"><span class="edit-key key-yellow"></span><span>${t('common.search')}</span></span>`;
  }

  // The schedule's rows on screen are what it translates, whichever column has the keys.
  private showScheduleTranslations(channel: Channel | undefined, programmes: Programme[], viewport: number): void {
    if (!inShownView(this.container)) {
      ProgramTranslation.release(this);
      return;
    }
    const source = liveSource(channel);
    const range = this.programmeVirtualizer.getVisibleRange(programmes.length, viewport);
    ProgramTranslation.show(this, programmes.slice(range.start, range.end).map(text => ({ source, text })));
  }

  private okHintLabel(): string | null {
    if (this.host.searchInputFocused()) return null;
    if (this.state.focusCol === 'preview') return t('preview.fullScreen');
    if (this.state.focusCol === 'channels') {
      if (this.state.selectedChannelIdx < 0) return null;
      return t(this.host.isPlaying(PlaylistService.channels[this.state.selectedChannelIdx]) ? 'preview.fullScreen' : 'reminder.watchNow');
    }
    if (this.state.focusCol !== 'programmes') return null;
    const prog = this.getCurrentProgrammes()[this.focusProg];
    const channel = PlaylistService.channels[this.state.selectedChannelIdx];
    return prog && channel ? this.host.programmeOkLabel(channel, prog) : null;
  }
}
