import type {
  Action,
  NumberEvent,
  CatchupInfo,
  CatchupProgressEntry,
  Channel,
  ChannelGroupId,
  ChannelScope,
  GuideLayout,
  PlaylistTab,
  Programme,
} from '../types';
import { html, inShownView, raw, type Safe } from '../utils/dom';
import { morph } from '../utils/morph';
import { channelKey, groupDisplayLabel, reminderChannelKey } from '../utils/channel';
import { playlistTabAfterReload } from '../utils/playlist';
import { PlaylistService } from '../services/playlist-service';
import { EpgService } from '../services/epg-service';
import { StorageService } from '../services/storage-service';
import { catchupProgramme, findCatchupProgress, isSameCatchupProgramme } from '../utils/catchup-progress';
import { themeRevision } from '../services/theme-service';
import { ReminderService } from '../services/reminder-service';
import { XtreamArchiveService } from '../services/xtream-archive';
import { XtreamEpg } from '../services/xtream-epg';
import { coversGuideWindow } from '../utils/epg-supplement';
import { ParentalControlService } from '../services/parental-control';
import { CatchupResumePrompt } from './catchup-resume-prompt';
import { showToast } from './toast';
import {
  formatTime,
  formatDayLabel,
  displayDayKey,
  displayTzRevision,
  startOfDisplayDay,
  addDisplayDays,
  formatDuration,
} from '../utils/time';
import {
  GuideTimeline,
  type MoveResult,
  type PointResult,
  type Rect,
  type TimelineMove,
  type TimelineSource,
} from './epg-timeline';
import { TimelineView } from './epg-timeline-view';
import { ChannelLogoLoader } from './channel-logo-loader';
import { rankByName } from '../utils/channel-search';
import { CONFIG } from '../config';
import { bellIcon, CHEVRON_LEFT_ICON, CHEVRON_RIGHT_ICON, REPLAY_ICON, SEARCH_ICON } from './icons';
import { clickHint, okHint } from './key-hints';
import { liveSource, ProgramTranslation, programDescription, programTitleLabel, programView, translateHint, type TranslationItem } from './program-translation';
import { channelLockBadge, channelLockState } from './parental-badge';
import { getLocale, t, tp, type SupportedLocale } from '../i18n';
import { VirtualList, type VirtualRange } from '../utils/virtual-list';
import { VirtualScrollGuard } from '../utils/virtual-scroll';
import { WorkerListSearch } from '../workers/list-search-client';
import { isIndexRetryPending } from '../workers/index-retry';
import { createLogger } from '../utils/logger';
import { catchupNeedsId, hasCatchup } from '../utils/catchup-url';
import { canStartOver, startOverCatchup } from '../services/start-over';
import { liveBadge } from './live-badge';
import { Focus, Tier, type FocusScope, type Via } from '../navigation/focus-scope';
import { positionRowRing, rowFocusLayer } from '../navigation/row-focus-band';
import { InputMode } from '../navigation/input-mode';
import { recheckEdgeScroll, setEdgeScroller, type EdgeAxis, type EdgeScroller, type EdgeStep } from '../navigation/edge-scroll';

const log = createLogger('EpgGrid');
// One empty list, so a pending search keeps the timeline's rows revision still.
const NO_CHANNELS: VisibleChannel[] = [];

function keyIndex(key: string, prefix: string): number {
  return key.indexOf(prefix) === 0 ? Number(key.slice(prefix.length)) : -1;
}

const KEY_SELECTORS: Record<string, string> = {
  tab: '#epg-playlists [data-playlist-index="%"]',
  channel: '#epg-channels [data-channel-idx="%"]',
  day: '#epg-dates [data-day-index="%"]',
  prog: '#epg-programmes [data-prog-idx="%"]',
  'filter:group': '.epg-group-button',
  'filter:search': '.epg-search-wrap',
  legend: '.epg-reminder-entry',
  tl: '.epg-tl-focus',
};

const RING_MS = 160;

function sameRect(a: Rect | null, b: Rect | null): boolean {
  return a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);
}

// CSS ease-out, cubic-bezier(0, 0, 0.58, 1), at time fraction t.
function easeOut(t: number): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 20; i++) {
    const u = (lo + hi) / 2;
    if (3 * (1 - u) * u * u * 0.58 + u * u * u < t) lo = u;
    else hi = u;
  }
  const u = (lo + hi) / 2;
  return 3 * (1 - u) * u * u + u * u * u;
}

// Only an Xtream account's archive answers "unavailable", as in Search: on
// its channels OK replays an aired programme or says so, never tunes live.
function archiveDecides(channel: Channel, prog: Programme): boolean {
  return !!channel.catchupAccountId && !!channel.catchupStreamId && hasCatchup(channel)
    && (!!prog.catchupId || !catchupNeedsId(channel));
}

type FocusCol = 'playlists' | 'filters' | 'channels' | 'dates' | 'legend' | 'programmes' | 'timeline';
type FilterFocus = 'group' | 'search';
type VisibleChannel = { channel: Channel; globalIndex: number };
type GroupOption = { id: ChannelGroupId; label: string; count: number };

const CHANNEL_ROW_SIZE = 72;
const CHANNEL_FOCUS_LAYER = rowFocusLayer('epg-channel-focus-band');
const GROUP_ROW_SIZE = 44;
// Seed sizes only: rows are content-sized (a one-line description is shorter
// than a two-line one), so the real heights are measured after each render.
const PROGRAMME_ROW_ESTIMATE = 80;
const PROGRAMME_WITH_DESCRIPTION_ESTIMATE = 108;
const VIRTUAL_OVERSCAN = 8;
const EPG_VIEWPORT_FALLBACK = 900;
const TIMELINE_HEIGHT_FALLBACK = 744;
const WHEEL_STEP_MS = 80;
const WHEEL_POINTER_SLOP = 8;
// The programme pane follows a channel once the D-pad rests on it this long.
const PANE_SETTLE_MS = 150;
const TIMELINE_MOVES: Partial<Record<Action, TimelineMove>> = {
  up: 'up',
  down: 'down',
  left: 'left',
  right: 'right',
  channel_up: 'page-up',
  channel_down: 'page-down',
};

export class EpgGrid {
  private container: HTMLElement;
  private onChannelSelect: (index: number, catchup?: CatchupInfo, scope?: ChannelScope) => void;
  private onRevealTabBar?: () => void;
  private onManageReminders?: () => void;
  private selectedChannelIdx = 0;
  private selectedPlaylist = '';
  private playlistFocusIdx = 0;
  private renderedTabs: readonly PlaylistTab[] = [];
  private selectedGroup: ChannelGroupId = 'builtin:all';
  private groupOpen = false;
  // Counts programs activated, so a start over waiting for its archive gives way to a later one.
  private activations = 0;
  private groupFocusIdx = 0;
  private filterFocus: FilterFocus = 'group';
  private searchQuery = '';
  private selectedDay = 0;
  private dayInitialized = false;
  private firstDay: number | null = null;
  private focusCol: FocusCol = 'channels';
  private focusProg = 0;
  private resumePrompt = new CatchupResumePrompt('prompt.epg');
  private archiveLoading = new Set<string>();
  private archiveTimer: ReturnType<typeof setTimeout> | null = null;
  private loadingChannels = false;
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
  private readonly groupVirtualizer = new VirtualList({
    itemSize: GROUP_ROW_SIZE,
    overscan: VIRTUAL_OVERSCAN,
    fallbackViewportSize: 400,
  });
  private groupOptions: GroupOption[] = [];
  private groupOptionsChannels: Channel[] | null = null;
  private groupOptionsPlaylist = '';
  private groupOptionsRevision = -1;
  private groupOptionsLocale: SupportedLocale | null = null;
  private visibleChannelRoot: Channel[] | null = null;
  private visibleChannelGroup: ChannelGroupId = 'builtin:all';
  private visibleChannelPlaylist = '';
  private visibleChannelRevision = -1;
  private visibleChannels: VisibleChannel[] = [];
  private channelSearchResults: VisibleChannel[] | null = null;
  private channelSearchResultSource: VisibleChannel[] | null = null;
  private channelSearchResultQuery = '';
  private channelSearchPending = false;
  private channelSearchGeneration = 0;
  private readonly channelSearch = new WorkerListSearch(
    'epg-grid',
    'names',
    (item: VisibleChannel) => [item.channel.name],
  );
  private programmeSource: Programme[] | null = null;
  private programmeSizeKey = '';
  private programmeCount = 0;
  private measuredProgrammes = new Set<number>();
  private programmeMeasureFrame: number | null = null;
  private programmeMeasureGeneration = 0;
  private scrollFrame: number | null = null;
  private readonly scrollGuard = new VirtualScrollGuard();
  // State keeps the Guide's position; the scopes hold its key and own the
  // ring and its reveal. The group menu is pushed over the grid while open.
  readonly focusScope: FocusScope;
  private readonly groupScope: FocusScope;
  private groupScopePushed = false;
  private dateCount = 0;
  // While the D-pad runs down the channel column, the programme pane keeps
  // the channel it shows until the selection settles.
  private paneChannelIdx = -1;
  private paneTimer: ReturnType<typeof setTimeout> | null = null;
  private programmesCache: {
    index: number;
    epgId: string;
    day: number;
    source: Programme[] | null;
    guide: number;
    mapping: number;
    list: Programme[];
  } | null = null;
  private readonly timeline: GuideTimeline;
  private readonly timelineView: TimelineView;
  private readonly logos = new ChannelLogoLoader();
  private layout: GuideLayout = 'schedule';
  private get timelineLayout(): boolean { return this.layout === 'timeline'; }
  private timelineReady = false;
  private timelineRowsRef: VisibleChannel[] | null = null;
  private timelineRowsRev = 0;
  private timelineMaxNumber: { rows: VisibleChannel[]; max: number } | null = null;
  private timelineMarksRev = 0;
  private timelineHeight = TIMELINE_HEIGHT_FALLBACK;
  private timelineDetailHeight = 0;
  private timelineFrame: number | null = null;
  private timelineDrawnKey = '';
  private timelineDrawnStamp = '';
  private timelineDrawnHost: HTMLElement | null = null;
  private ringRect: Rect | null = null;
  private ringAnimation: Animation | null = null;
  private ringMotion: { from: Rect; to: Rect; scaled: boolean } | null = null;
  // Pixels of edge scroll not yet taken as a step; below zero, a run that
  // takes its first step at once.
  private edgeCarry = -1;
  // The details' height held while an edge scroll runs, so the rows and the
  // edge under the pointer stay put; null otherwise.
  private detailFrozen: number | null = null;
  private readonly edgeScroller: EdgeScroller = {
    edgeAt: (x, y, atEnd) => this.timelineEdgeAt(x, y, atEnd),
    scroll: (axis, direction, _px, ramp, ms) => this.edgeScrollTimeline(axis, direction, ramp, ms),
    start: () => {
      this.edgeCarry = -1;
      this.freezeDetail();
    },
    stop: () => this.releaseDetail(),
  };
  private nowPillBox: { key: string; left: number; width: number } | null = null;
  private timelineStyleKey = '';
  private wheelPointer: { x: number; y: number } | null = null;
  private edgeTzRev = -1;
  private timelineTick: ReturnType<typeof setTimeout> | null = null;
  private reminderKeys: { revision: number; groups: number; keys: Set<string> } | null = null;
  private lastWheelAt = 0;

  constructor(
    container: HTMLElement,
    onChannelSelect: (index: number, catchup?: CatchupInfo, scope?: ChannelScope) => void,
    onRevealTabBar?: () => void,
    onManageReminders?: () => void,
  ) {
    this.container = container;
    this.onChannelSelect = onChannelSelect;
    this.onRevealTabBar = onRevealTabBar;
    this.onManageReminders = onManageReminders;
    this.focusScope = Focus.register({
      id: 'guide.grid',
      mode: () => this.layout,
      root: container,
      leaveFor: { up: 'tabbar' },
      defaultKey: () => this.gridKey(),
      positionRing: row => positionRowRing(row, CHANNEL_ROW_SIZE),
      resolve: (key) => this.resolveGridKey(key),
      has: (key) => this.hasRow(key),
      reveal: (key) => this.revealGridKey(key),
      // A caret left in the search box keeps the arrow keys from whatever owns them.
      onRelease: () => this.blurSearchInput(),
    });
    this.groupScope = Focus.register({
      id: 'guide.groups',
      root: () => this.container.querySelector<HTMLElement>('.epg-group-menu'),
      restrict: 'self-only',
      tier: Tier.overlay,
      when: () => this.groupOpen && inShownView(this.container),
      defaultKey: () => `group:${String(this.groupFocusIdx)}`,
      resolve: (key) => this.groupOption(keyIndex(key, 'group:')),
      has: (key) => {
        const index = keyIndex(key, 'group:');
        return index >= 0 && index < this.getGroupOptions().length;
      },
      reveal: (key) => {
        const index = keyIndex(key, 'group:');
        return this.revealRow(this.container.querySelector<HTMLElement>('.epg-group-options'),
          () => this.groupOption(index), this.groupVirtualizer, index);
      },
    });
    this.timeline = new GuideTimeline(this.timelineSource());
    this.timelineView = new TimelineView(this.timeline, this.container, {
      revision: () => `${this.timeline.rowsKey()}|${EpgService.guideRevision}|${EpgService.mappingRevision}`,
      source: index => this.timelineRows()[index].channel.logo,
      fallback: (index, failed) => EpgService.getChannelIcon(this.timelineRows()[index].channel, failed),
    });
    this.timelineView.setTitles({
      revision: () => ProgramTranslation.revision,
      title: (row, programme) => programView(liveSource(this.timelineRows()[row]?.channel), programme).title,
    });
    // The Reminder Manager or a fired alert may drop a bell the timeline shows.
    ReminderService.onChange(() => this.refreshTimelineMarks());
    // A parental lock or unlock changes the rows' lock badges.
    ParentalControlService.subscribe(() => {
      this.timelineMarksRev++;
      this.refreshTimelineMarks();
    });
    ProgramTranslation.subscribe(() => {
      if (!inShownView(this.container)) return;
      if (this.timelineLayout) {
        this.refreshTimelineDetail();
        // The cells write their titles again for the new revision.
        this.requestTimelineFrame();
      } else {
        // A translation or its label may take another line, so rows measure again.
        this.measuredProgrammes.clear();
        this.render();
      }
    });
    this.bindEvents();
  }
  // While a load has shown nothing yet, the empty guide says so.
  setLoading(loading: boolean): void {
    this.loadingChannels = loading;
  }


  private currentScope(): ChannelScope {
    return { group: this.selectedGroup, playlist: this.selectedPlaylist || undefined };
  }

  /** Re-snap the day selection to "today". Called on a full reload: the display
   *  timezone may have changed, which shifts the day boundaries and makes the
   *  remembered day *index* point at the wrong day. */
  resetDay(): void {
    this.dayInitialized = false;
    this.selectedDay = 0;
    this.focusProg = 0;
    this.timelineReady = false;
    this.clearRing();
  }

  restoreChannelAfterReload(previous: readonly Channel[]): void {
    if (this.visibleChannelRoot !== previous) return;
    // Settle a pending D-pad move on the selected channel, not the old pane.
    this.releasePane();
    const selected = previous[this.selectedChannelIdx];
    if (selected) this.selectedChannelIdx = PlaylistService.indexAfterReload(selected);
  }

  focusChannel(channelIndex: number): void {
    this.releasePane();
    const visible = this.getVisibleChannels();
    this.selectedChannelIdx = visible.some(item => item.globalIndex === channelIndex)
      ? channelIndex
      : visible[0]?.globalIndex ?? -1;
    this.focusCol = 'channels';
    this.focusProg = 0;
    this.groupOpen = false;
    this.timelineReady = false;
    this.clearRing();
    this.syncGroupScope();
  }

  focusReminderEntry(): void {
    this.focusCol = 'legend';
    this.render();
  }

  /** Whether the catch-up resume prompt is currently visible. */
  get isPromptVisible(): boolean {
    return this.resumePrompt.visible;
  }

  get isFilterOpen(): boolean {
    return this.groupOpen || this.searchInputFocused();
  }

  /** Dismiss the catch-up resume prompt if it is open. */
  dismissPrompt(): void {
    if (this.resumePrompt.visible) this.resumePrompt.hide();
  }

  deactivateFilters(): void {
    this.releasePane();
    this.cancelArchiveLoad();
    this.groupOpen = false;
    this.syncGroupScope();
    this.channelSearchGeneration++;
    this.channelSearch.release();
    this.channelSearchPending = false;
    this.container.querySelector<HTMLInputElement>('.epg-search-input')?.blur();
  }

  private guideRange(): { min: number; max: number } | null {
    const range = EpgService.getProgrammeStartRange();
    const channel = PlaylistService.channels[this.paneChannel()];
    if (!channel?.liveStreamId && !channel?.catchupStreamId) return range;
    const id = EpgService.findChannelId(channel, true);
    const rows = id ? EpgService.getProgrammes(id) : null;
    if (!rows?.length) return range;
    const min = rows[0].start.getTime();
    const max = rows[rows.length - 1].start.getTime();
    return range ? { min: Math.min(range.min, min), max: Math.max(range.max, max) } : { min, max };
  }

  private getDateOptions(): Date[] {
    // Day columns span the earliest..latest program START. Using start (not
    // stop) means a program that merely runs past midnight doesn't add an
    // empty day column for the day it spills into — it belongs to its start day.
    const range = this.guideRange();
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

  private paneChannel(): number {
    return this.paneTimer !== null ? this.paneChannelIdx : this.selectedChannelIdx;
  }

  // Moves the channel selection without a render: the row highlight moves
  // now, the programme pane once the selection settles.
  private moveChannel(globalIndex: number): void {
    if (this.paneTimer === null) this.paneChannelIdx = this.selectedChannelIdx;
    else clearTimeout(this.paneTimer);
    this.paneTimer = setTimeout(() => {
      this.paneTimer = null;
      // A hidden Guide renders the settled channel when it shows again.
      if (inShownView(this.container)) this.render();
    }, PANE_SETTLE_MS);
    const list = this.container.querySelector('#epg-channels');
    list?.querySelector(`[data-channel-idx="${String(this.selectedChannelIdx)}"]`)?.classList.remove('selected');
    list?.querySelector(`[data-channel-idx="${String(globalIndex)}"]`)?.classList.add('selected');
    this.selectedChannelIdx = globalIndex;
    this.focusProg = 0;
  }

  // True when a held pane was let go; the caller renders it.
  private releasePane(): boolean {
    if (this.paneTimer === null) return false;
    clearTimeout(this.paneTimer);
    this.paneTimer = null;
    return true;
  }

  // A playlist replaced while the guide is hidden would otherwise stay in
  // memory beside the new one until the guide next renders.
  releaseStaleChannels(): void {
    if (this.groupOptionsChannels !== PlaylistService.channels) this.groupOptionsChannels = null;
    if (this.visibleChannelRoot === null || this.visibleChannelRoot === PlaylistService.channels) return;
    this.visibleChannelRoot = null;
    this.visibleChannels = [];
    this.channelSearchGeneration++;
    this.channelSearchResults = null;
    this.channelSearchResultSource = null;
    this.channelSearchResultQuery = '';
    this.channelSearch.release();
    this.timelineRowsRef = null;
    this.timelineMaxNumber = null;
  }

  private getVisibleChannels(): VisibleChannel[] {
    const scopeChanged = this.visibleChannelRoot !== PlaylistService.channels
      || this.visibleChannelGroup !== this.selectedGroup
      || this.visibleChannelPlaylist !== this.selectedPlaylist
      || this.visibleChannelRevision !== PlaylistService.groupsRevision;
    if (scopeChanged) {
      const source = PlaylistService.getByGroup(
        this.selectedGroup,
        this.selectedPlaylist || undefined,
      );
      this.visibleChannelRoot = PlaylistService.channels;
      this.visibleChannelGroup = this.selectedGroup;
      this.visibleChannelPlaylist = this.selectedPlaylist;
      this.visibleChannelRevision = PlaylistService.groupsRevision;
      this.visibleChannels = source.map(channel => ({
        channel,
        globalIndex: PlaylistService.indexOf(channel),
      }));
      if (this.searchQuery.trim()) {
        const generation = ++this.channelSearchGeneration;
        this.channelSearchResults = null;
        this.channelSearchResultSource = null;
        this.channelSearchResultQuery = '';
        this.channelSearchPending = true;
        void this.updateChannelSearch(generation);
      }
    }
    const query = this.searchQuery.trim();
    if (!query) return this.visibleChannels;
    return this.channelSearchResultSource === this.visibleChannels
        && this.channelSearchResultQuery === query
      ? this.channelSearchResults ?? NO_CHANNELS
      : NO_CHANNELS;
  }

  private async updateChannelSearch(generation: number): Promise<void> {
    const query = this.searchQuery.trim();
    if (!query) return;
    this.getVisibleChannels();
    const source = this.visibleChannels;
    let results: VisibleChannel[];
    try {
      results = await this.channelSearch.query(source, query);
    } catch (error) {
      if (generation !== this.channelSearchGeneration) return;
      if (!isIndexRetryPending(error)) {
        log.error(
          'Worker search failed; using main-thread fallback',
          'event=search.worker.fallback.used',
          'scope=list',
          'owner=epg-grid',
          error,
        );
      }
      const ranked = rankByName(source.map(item => item.channel), query);
      const byChannel = new Map(source.map(item => [item.channel, item]));
      results = ranked.map(channel => byChannel.get(channel)!);
    }
    if (generation !== this.channelSearchGeneration
        || query !== this.searchQuery.trim()) return;
    this.channelSearchResults = results;
    this.channelSearchResultSource = source;
    this.channelSearchResultQuery = query;
    this.channelSearchPending = false;
    // The empty pending list lost its scroll range. Reveal the retained row
    // only if the user is still browsing channels when results arrive.
    this.render(this.focusCol === 'channels');
  }

  private getGroupOptions(): GroupOption[] {
    const playlist = this.selectedPlaylist || undefined;
    if (this.groupOptionsChannels === PlaylistService.channels
        && this.groupOptionsPlaylist === this.selectedPlaylist
        && this.groupOptionsRevision === PlaylistService.groupsRevision
        && this.groupOptionsLocale === getLocale()) {
      return this.groupOptions;
    }
    const groups = PlaylistService.getGroupsForPlaylist(playlist);
    this.groupOptionsChannels = PlaylistService.channels;
    this.groupOptionsPlaylist = this.selectedPlaylist;
    this.groupOptionsRevision = PlaylistService.groupsRevision;
    this.groupOptionsLocale = getLocale();
    this.groupOptions = [
      {
        id: 'builtin:all',
        label: t('common.all'),
        count: PlaylistService.getGroupCount('builtin:all', playlist),
      },
      {
        id: 'builtin:favorites',
        label: t('channel.favorites'),
        count: PlaylistService.getGroupCount('builtin:favorites', playlist),
      },
      ...groups.map(group => ({
        id: `source:${group}` as const,
        label: groupDisplayLabel(group),
        count: PlaylistService.getGroupCount(`source:${group}`, playlist),
      })),
    ];
    return this.groupOptions;
  }

  private selectPlaylist(id: string): void {
    this.releasePane();
    this.selectedPlaylist = id;
    this.selectedGroup = 'builtin:all';
    this.groupOpen = false;
    const visible = this.getVisibleChannels();
    this.selectedChannelIdx = visible[0]?.globalIndex ?? -1;
    this.focusProg = 0;
  }

  private selectGroup(id: ChannelGroupId): void {
    this.releasePane();
    this.selectedGroup = id;
    this.groupOpen = false;
    const visible = this.getVisibleChannels();
    this.selectedChannelIdx = visible[0]?.globalIndex ?? -1;
    this.focusProg = 0;
  }

  private openGroupMenu(): void {
    const groups = this.getGroupOptions();
    const favorites = groups.find(group => group.id === 'builtin:favorites');
    if (favorites) {
      favorites.count = PlaylistService.getGroupCount(
        'builtin:favorites',
        this.selectedPlaylist || undefined,
      );
    }
    this.groupFocusIdx = Math.max(0, groups.findIndex(group => group.id === this.selectedGroup));
    this.groupVirtualizer.centerOn(this.groupFocusIdx, 400);
    this.groupOpen = true;
    this.focusCol = 'filters';
    this.filterFocus = 'group';
    this.render();
  }

  private openSearchInput(): void {
    this.groupOpen = false;
    this.focusCol = 'filters';
    this.filterFocus = 'search';
    this.render();
    const input = this.container.querySelector<HTMLInputElement>('.epg-search-input');
    input?.focus();
    input?.setSelectionRange(input.value.length, input.value.length);
  }

  // Each way out of the search box sets where the ring lands before the caret
  // goes, so the focusout paint never reveals a programme hovered meanwhile.
  private exitSearchToChannels(): void {
    const visible = this.getVisibleChannels();
    this.focusCol = visible.length ? 'channels' : 'filters';
    // The timeline lands on the first match, at the program airing at its anchor.
    if (visible.length && (this.selectedChannelIdx < 0 || this.timelineLayout)) {
      this.selectedChannelIdx = visible[0].globalIndex;
    }
    this.container.querySelector<HTMLInputElement>('.epg-search-input')?.blur();
    this.render();
    this.paint('key');
  }

  private blurSearchInput(): void {
    if (this.searchInputFocused()) {
      this.container.querySelector<HTMLInputElement>('.epg-search-input')!.blur();
    }
  }

  private searchInputFocused(): boolean {
    return this.container.querySelector('.epg-search-input') === document.activeElement;
  }

  // Only opening the Guide places the lists on the focus; after that the
  // scopes reveal it on input, so a background refresh never scrolls.
  render(placeFocus = false): void {
    const tabs = PlaylistService.playlistTabs;
    if (this.selectedPlaylist && !tabs.some(tab => tab.id === this.selectedPlaylist)) {
      this.selectedPlaylist = '';
    }
    const showTabs = tabs.length > 1;
    if (this.focusCol === 'playlists' && tabs !== this.renderedTabs) {
      this.playlistFocusIdx = playlistTabAfterReload(this.renderedTabs, tabs, this.playlistFocusIdx, this.selectedPlaylist);
    }
    this.renderedTabs = tabs;
    const tabIds = ['', ...tabs.map(tab => tab.id)];
    this.playlistFocusIdx = Math.max(0, Math.min(this.playlistFocusIdx, tabIds.length - 1));
    const browsedGroup = this.groupOpen ? this.groupOptions[this.groupFocusIdx]?.id : undefined;
    const groups = this.getGroupOptions();
    if (this.selectedGroup && !groups.some(group => group.id === this.selectedGroup)) {
      this.selectedGroup = 'builtin:all';
    }
    if (browsedGroup) {
      const index = groups.findIndex(group => group.id === browsedGroup);
      this.groupFocusIdx = index >= 0 ? index : groups.findIndex(group => group.id === this.selectedGroup);
    }
    this.groupFocusIdx = Math.max(0, Math.min(this.groupFocusIdx, groups.length - 1));
    this.layout = StorageService.getGuideLayout();
    const visibleChannels = this.getVisibleChannels();
    // A pending search has no rows yet, not necessarily no matching channel.
    if (!this.channelSearchPending && !visibleChannels.some(item => item.globalIndex === this.selectedChannelIdx)) {
      this.releasePane();
      this.selectedChannelIdx = visibleChannels[0]?.globalIndex ?? -1;
      this.focusProg = 0;
    }
    if (!showTabs && this.focusCol === 'playlists') this.focusCol = 'filters';
    if (this.timelineLayout) {
      // The schedule's rows are gone; the timeline asks for its own cells.
      ProgramTranslation.release(this);
      this.logos.cancel();
      this.renderTimeline(tabs, groups, placeFocus);
      return;
    }
    if (this.focusCol === 'timeline') this.focusCol = 'channels';
    this.cancelArchiveLoad();
    this.releaseTimeline();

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
    if (this.focusCol === 'programmes' && previous && previous.index === this.paneChannel()
        && previous.list !== programmes) {
      const selected = previous.list[this.focusProg];
      if (selected) {
        const start = selected.start.getTime();
        let index = programmes.indexOf(selected);
        if (index < 0) index = programmes.findIndex(p => p.start.getTime() === start && p.title === selected.title);
        if (index !== this.focusProg) {
          this.focusProg = Math.max(0, index);
          if (index < 0) this.focusCol = 'channels';
          placeFocus = true;
        }
      }
    }
    if (!programmes.length && this.focusCol === 'programmes') this.focusCol = 'channels';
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
    if (programmeSizeKey !== this.programmeSizeKey) {
      this.programmeSizeKey = programmeSizeKey;
      this.measuredProgrammes.clear();
      this.programmeVirtualizer.setItemSizes(programmes.map(programme =>
        programme.description
          ? PROGRAMME_WITH_DESCRIPTION_ESTIMATE
          : PROGRAMME_ROW_ESTIMATE));
    }
    this.loadArchiveAvailability(channel);
    const previousChannelList = this.container.querySelector<HTMLElement>('.epg-channel-list');
    const previousProgrammeList = this.container.querySelector<HTMLElement>('.epg-programmes-pane');
    const previousGroupList = this.container.querySelector<HTMLElement>('.epg-group-options');
    if (previousChannelList) {
      this.channelVirtualizer.setScrollOffset(previousChannelList.scrollTop);
    }
    if (previousProgrammeList) {
      this.programmeVirtualizer.setScrollOffset(previousProgrammeList.scrollTop);
    }
    if (previousGroupList) {
      this.groupVirtualizer.setScrollOffset(previousGroupList.scrollTop);
    }
    const channelViewport = previousChannelList?.clientHeight || EPG_VIEWPORT_FALLBACK;
    const programmeViewport = previousProgrammeList?.clientHeight || EPG_VIEWPORT_FALLBACK;
    const selectedVisibleIdx = visibleChannels.findIndex(
      item => item.globalIndex === this.selectedChannelIdx,
    );
    if (placeFocus && this.focusCol === 'channels') {
      this.channelVirtualizer.ensureVisible(selectedVisibleIdx, channelViewport);
    }
    if (placeFocus && this.focusCol === 'programmes') {
      this.programmeVirtualizer.ensureVisible(this.focusProg, programmeViewport);
    }
    const channelRange = this.channelVirtualizer.getRange(
      visibleChannels.length,
      channelViewport,
    );
    this.mountedChannels = channelRange;
    const programmeRange = this.programmeVirtualizer.getRange(programmes.length, programmeViewport);
    this.mountedProgrammes = programmeRange;
    this.showScheduleTranslations(channel, programmes, programmeViewport);
    const groupViewport = previousGroupList?.clientHeight || 400;
    if (this.groupOpen && placeFocus) {
      this.groupVirtualizer.ensureVisible(this.groupFocusIdx, groupViewport);
    }
    const groupRange = this.groupVirtualizer.getRange(groups.length, groupViewport);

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
          <div class="epg-channels-pane ${this.focusCol === 'channels' || this.focusCol === 'playlists' || this.focusCol === 'filters' ? 'pane-focused' : ''}">
            ${showTabs ? this.playlistTabsMarkup(tabs) : ''}
            <div class="epg-filter-bar">
              ${this.groupControlMarkup(groups, groupRange)}
              ${this.searchBoxMarkup()}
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
              const sel = globalIndex === this.selectedChannelIdx;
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
              t(this.loadingChannels ? 'app.loadingChannels' : 'channel.empty')
            }</div>`}
            </div>
          </div>
          <div class="epg-right-pane">
            <div class="epg-date-bar">
              <div class="epg-date-list ${this.focusCol === 'dates' ? 'pane-focused' : ''}" id="epg-dates" data-edge-scroll>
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
              ${this.legendMarkup()}
            </div>
            <div class="epg-programmes-pane ${this.focusCol === 'programmes' ? 'pane-focused' : ''}" id="epg-programmes">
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
                    const progress = catchupAvailable && channelHasCatchup ? progressOf(p) : undefined;
                    const view = programView(liveSource(channel), p);
                    return html`
                      <div class="epg-programme-item
                                  state-${state} ${current ? 'current' : ''}"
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
                            ${state === 'future' && channel ? raw(bellIcon(this.hasReminder(channel, startMs))) : ''}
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
            </div>
            <div class="edit-hints epg-hints">${this.hintsMarkup()}</div>
          </div>
        </div>
      </div>
    `);

    this.scheduleProgrammeRowMeasurement();

    const channelList = this.container.querySelector<HTMLElement>('.epg-channel-list');
    const programmeList = this.container.querySelector<HTMLElement>('.epg-programmes-pane');
    if (previousChannelList && channelList) {
      this.scrollGuard.syncOffset(
        channelList,
        'vertical',
        this.channelVirtualizer.scrollOffset,
      );
    }
    if (previousProgrammeList && programmeList) {
      this.scrollGuard.syncOffset(
        programmeList,
        'vertical',
        this.programmeVirtualizer.scrollOffset,
      );
    }
    const groupList = this.container.querySelector<HTMLElement>('.epg-group-options');
    if (previousGroupList && groupList) {
      this.scrollGuard.syncOffset(groupList, 'vertical', this.groupVirtualizer.scrollOffset);
    }
    // A fresh list's first pass never writes its scroll offsets; only this one moves it.
    if (placeFocus && !previousChannelList && channelList?.clientHeight) {
      this.render(true);
      return;
    }
    if (channelList) this.loadScheduleLogos(channelList);
    this.syncFocus();
  }

  private loadScheduleLogos(list: HTMLElement): void {
    if (!inShownView(list)) return;
    const visible = this.channelVirtualizer.getVisibleRange(
      this.getVisibleChannels().length, list.clientHeight || EPG_VIEWPORT_FALLBACK);
    this.logos.update(list, row => {
      const index = Number(row.dataset.channelPos);
      return index >= visible.start && index < visible.end;
    }, (row, failed) => {
      const ch = PlaylistService.channels[Number(row.dataset.channelIdx)];
      return ch ? EpgService.getChannelIcon(ch, failed) : '';
    });
  }

  // ---- timeline layout ----
  // Channels and programmes share one layer so they scroll as one.

  private timelineRows(): VisibleChannel[] {
    return this.getVisibleChannels();
  }

  private noteTimelineRows(): void {
    const rows = this.timelineRows();
    if (rows !== this.timelineRowsRef) {
      this.timelineRowsRef = rows;
      this.timelineRowsRev++;
    }
  }

  private timelineSource(): TimelineSource {
    return {
      rowCount: () => this.timelineRows().length,
      row: (index) => {
        const item = this.timelineRows()[index];
        return { number: item.globalIndex + 1, name: item.channel.name, lock: channelLockState(item.channel) };
      },
      programmes: (index, from, to) => {
        const item = this.timelineRows()[index];
        const epgId = item ? EpgService.findChannelId(item.channel, true) : null;
        return epgId ? EpgService.getProgrammesIntersectingRange(epgId, from, to) : [];
      },
      revision: () => {
        this.noteTimelineRows();
        return `${this.timelineRowsRev}|${this.timelineMarksRev}|${ReminderService.revision}|${EpgService.guideRevision}`
          + `|${EpgService.mappingRevision}|${Math.floor(Date.now() / 60000)}`;
      },
      rowsKey: () => {
        this.noteTimelineRows();
        return String(this.timelineRowsRev);
      },
      maxNumber: () => {
        const rows = this.timelineRows();
        if (this.timelineMaxNumber?.rows !== rows) {
          let max = 0;
          for (const item of rows) max = Math.max(max, item.globalIndex + 1);
          this.timelineMaxNumber = { rows, max };
        }
        return this.timelineMaxNumber.max;
      },
      bounds: () => this.guideRange(),
      marks: (index, programme, now) => {
        const channel = this.timelineRows()[index]?.channel;
        const start = programme.start.getTime();
        if (!channel) return { reminder: false, replay: false };
        return {
          reminder: start > now && this.hasReminder(channel, start),
          replay: programme.stop.getTime() <= now
            && XtreamArchiveService.isAvailable(channel, start, now, programme.catchupId),
        };
      },
    };
  }

  // A page of cells asks about every future programme; one read of the list serves them all.
  private hasReminder(channel: Channel, startMs: number): boolean {
    const revision = ReminderService.revision;
    const groups = PlaylistService.groupsRevision;
    if (this.reminderKeys?.revision !== revision || this.reminderKeys.groups !== groups) {
      const keys = new Set<string>();
      const channels = PlaylistService.channels;
      for (const r of ReminderService.list()) {
        const key = reminderChannelKey(channels, r);
        if (key) keys.add(`${key}|${String(r.startMs)}`);
      }
      this.reminderKeys = { revision, groups, keys };
    }
    return this.reminderKeys.keys.has(`${channelKey(channel)}|${String(startMs)}`);
  }

  private cancelTimelineFrame(): void {
    if (this.timelineFrame !== null) {
      cancelAnimationFrame(this.timelineFrame);
      this.timelineFrame = null;
    }
  }

  // The schedule layout drops the timeline's nodes; holding them would keep them alive.
  private releaseTimeline(): void {
    this.cancelTimelineFrame();
    if (this.timelineTick !== null) {
      clearTimeout(this.timelineTick);
      this.timelineTick = null;
    }
    this.timelineDrawnHost = null;
    this.timelineDrawnStamp = '';
    this.detailFrozen = null;
    this.clearRing();
    this.timelineView.detach();
    ProgramTranslation.release(this.timelineView);
  }

  // Reading the computed style is costly; redo it only when the text size,
  // the locale, or the theme (which may set the font, even under one id) changes.
  private applyTimelineStyle(): void {
    const root = document.documentElement.dataset;
    const key = `${root.textSize ?? ''}|${getLocale()}|${root.theme ?? ''}|${themeRevision()}`;
    if (key === this.timelineStyleKey) return;
    this.timelineStyleKey = key;
    const scale = getComputedStyle(document.documentElement).getPropertyValue('--font-scale').trim();
    this.timeline.setFontScale(parseFloat(scale) || 1);
    this.timelineView.setStyle({
      fontFamily: getComputedStyle(this.container).fontFamily || 'sans-serif',
      emptyLabel: t('epg.noInfo'),
    });
  }

  private renderTimeline(
    tabs: typeof PlaylistService.playlistTabs,
    groups: GroupOption[],
    placeFocus: boolean,
  ): void {
    if (this.focusCol === 'channels' || this.focusCol === 'dates' || this.focusCol === 'programmes') {
      this.focusCol = 'timeline';
    }
    const showTabs = tabs.length > 1;
    const rows = this.timelineRows();
    // An empty timeline has no ring; the group filter keeps the keys unless
    // a running search will fill it.
    if (!rows.length && this.focusCol === 'timeline' && !this.channelSearchPending) {
      this.focusCol = 'filters';
      this.filterFocus = 'group';
    }
    this.applyTimelineStyle();
    this.timeline.setHeight(this.timelineViewHeight());
    const rowIndex = rows.findIndex(item => item.globalIndex === this.selectedChannelIdx);
    if (!this.timelineReady) {
      this.timeline.reset(Date.now());
      this.timeline.setRow(Math.max(0, rowIndex));
      this.timelineReady = true;
    } else if (rowIndex >= 0 && rowIndex !== this.timeline.row) {
      this.timeline.setRow(rowIndex);
    } else {
      this.timeline.sync();
    }
    const focused = rows[this.timeline.row];
    if (focused) this.selectedChannelIdx = focused.globalIndex;
    else if (!this.channelSearchPending) this.selectedChannelIdx = -1;
    this.scheduleArchiveLoad();

    const previousGroupList = this.container.querySelector<HTMLElement>('.epg-group-options');
    if (previousGroupList) this.groupVirtualizer.setScrollOffset(previousGroupList.scrollTop);
    const groupViewport = previousGroupList?.clientHeight || 400;
    if (this.groupOpen && placeFocus) this.groupVirtualizer.ensureVisible(this.groupFocusIdx, groupViewport);
    const groupRange = this.groupVirtualizer.getRange(groups.length, groupViewport);

    morph(this.container, html`
      <div class="epg-view epg-view--timeline" data-key="epg-timeline">
        <div class="epg-tl-toolbar">
          <div class="epg-tl-controls">
            ${showTabs ? this.playlistTabsMarkup(tabs) : ''}
            <div class="epg-filter-bar epg-tl-filters">
              ${this.groupControlMarkup(groups, groupRange)}
              ${this.searchBoxMarkup()}
            </div>
          </div>
          ${this.legendMarkup()}
        </div>
        <div class="epg-tl">
          <div class="epg-tl-surface" data-key="tl-surface" data-hover-target data-edge-scroll data-morph-preserve></div>
          <div class="epg-tl-focus" data-key="tl" style="${this.focusStyle()}"></div>
          <div class="epg-tl-count" data-key="tl-count" style="height:${this.timeline.rulerHeight}px">
            <span class="epg-channel-pane-count">${tp('channel.count', rows.length)}</span>
          </div>
          <div class="epg-tl-now-slot" data-key="tl-now" style="height:${this.timeline.rulerHeight}px">${this.nowPillMarkup()}</div>
          ${rows.length ? '' : html`<div class="epg-no-channels epg-tl-empty">${
            t(this.loadingChannels ? 'app.loadingChannels' : 'channel.empty')
          }</div>`}
        </div>
        <div class="epg-tl-detail" style="${this.detailFrozen === null ? '' : `height: ${this.detailFrozen}px`}">${
          this.detailMarkup()}</div>
      </div>
    `);

    const height = this.container.querySelector<HTMLElement>('.epg-tl')?.clientHeight ?? 0;
    if (height > 0) this.timelineHeight = height;
    this.coverRulerLabels();
    this.fitTimelineToDetail();
    this.applyTimelineStyle();
    const host = this.timelineHost();
    if (host) setEdgeScroller(host, this.edgeScroller);
    // A new display time zone moves the present page, which may open the left edge.
    if (displayTzRevision() !== this.edgeTzRev) {
      this.edgeTzRev = displayTzRevision();
      recheckEdgeScroll();
    }
    if (host && (host !== this.timelineDrawnHost || this.timelineStamp() !== this.timelineDrawnStamp)) {
      this.drawTimeline();
    } else if (this.timelineTick === null) {
      this.scheduleTimelineTick(Date.now());
    }
    const groupList = this.container.querySelector<HTMLElement>('.epg-group-options');
    if (previousGroupList && groupList) {
      this.scrollGuard.syncOffset(groupList, 'vertical', this.groupVirtualizer.scrollOffset);
    }
    this.syncFocus();
  }

  private timelineViewHeight(): number {
    return Math.max(0, this.timelineHeight - this.timelineDetailHeight);
  }

  // The details cover the rows' foot; the rows keep their box.
  private fitTimelineToDetail(): void {
    const detail = this.container.querySelector<HTMLElement>('.epg-tl-detail');
    this.timelineDetailHeight = detail?.offsetHeight ?? 0;
    this.timeline.setHeight(this.timelineViewHeight());
    this.placeTimelineFocus();
  }

  private refreshTimelineDetail(): void {
    const detail = this.container.querySelector<HTMLElement>('.epg-tl-detail');
    if (!detail) return;
    morph(detail, this.detailMarkup());
    const before = this.timeline.paintKey();
    this.fitTimelineToDetail();
    if (this.timeline.paintKey() !== before) this.requestTimelineFrame();
  }

  private timelineHost(): HTMLElement | null {
    return this.container.querySelector<HTMLElement>('.epg-tl-surface');
  }

  private focusStyle(): string {
    const rect = this.roundedFocusRect();
    if (!rect) return 'display: none';
    return `transform: translate(${rect.x}px, ${rect.y}px); width: ${rect.w}px; height: ${rect.h}px`;
  }

  // With full animation the ring slides from where it shows to its new place,
  // as a transform alone: animating width and height would lay out and
  // repaint its glow every frame. It starts at its old size only when that is
  // within half to twice the new one; a larger scale would smear the border
  // and glow, so the size then changes at once.
  private placeTimelineFocus(): void {
    const ring = this.container.querySelector<HTMLElement>('.epg-tl-focus');
    if (!ring) return;
    const to = this.roundedFocusRect();
    if (sameRect(to, this.ringRect)) {
      this.writeRing(ring);
      return;
    }
    const from = this.ringVisualRect();
    this.writeRing(ring);
    this.ringRect = to;
    this.ringAnimation?.cancel();
    this.ringAnimation = null;
    this.ringMotion = null;
    if (!from || !to || !inShownView(this.container) || typeof ring.animate !== 'function'
        || document.documentElement.getAttribute('data-animation') !== 'full') return;
    const sx = from.w / to.w;
    const sy = from.h / to.h;
    const scaled = sx >= 0.5 && sx <= 2 && sy >= 0.5 && sy <= 2;
    this.ringMotion = { from, to, scaled };
    this.ringAnimation = ring.animate([
      { transform: `translate(${from.x}px, ${from.y}px)${scaled ? ` scale(${sx}, ${sy})` : ''}` },
      { transform: `translate(${to.x}px, ${to.y}px)` },
    ], { duration: RING_MS, easing: 'ease-out' });
  }

  private writeRing(ring: HTMLElement): void {
    const style = this.focusStyle();
    if (ring.getAttribute('style') !== style) ring.setAttribute('style', style);
  }

  // Where the ring shows now: on a fast repeat, part way through its slide.
  private ringVisualRect(): Rect | null {
    const motion = this.ringMotion;
    const at = this.ringAnimation?.currentTime;
    if (!motion || typeof at !== 'number' || at >= RING_MS) return this.ringRect;
    const e = easeOut(Math.max(0, at) / RING_MS);
    const mix = (a: number, b: number) => a + (b - a) * e;
    const { from, to } = motion;
    return {
      x: mix(from.x, to.x),
      y: mix(from.y, to.y),
      w: motion.scaled ? mix(from.w, to.w) : to.w,
      h: motion.scaled ? mix(from.h, to.h) : to.h,
    };
  }

  private clearRing(): void {
    this.ringAnimation?.cancel();
    this.ringAnimation = null;
    this.ringMotion = null;
    this.ringRect = null;
  }

  private roundedFocusRect(): Rect | null {
    const rect = this.timeline.focusRect();
    if (!rect) return null;
    return { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) };
  }

  // The focused programme's time over the channel column, its title, OK
  // hint, and description over the cells. A row without one says so on the
  // right and leaves the left empty, as it has no time to show.
  private detailMarkup(): Safe {
    const item = this.timelineRows()[this.timeline.row];
    // While the search box has the caret, OK leaves it rather than acting here.
    const keys = this.focusCol === 'timeline' && !this.searchInputFocused();
    const p = this.timeline.focusedProgramme();
    // The details show the ring's cell, which the cells on screen already translate.
    if (!item) return html``;
    const when = (content: Safe | string) => html`
      <div class="epg-tl-when">${content}</div>`;
    if (!p) {
      return html`
        ${when('')}
        <div class="epg-tl-what">
          <div class="epg-tl-title">
            <span class="epg-tl-title-text epg-tl-no-info">${t('epg.noInfo')}</span>
            ${keys ? html`<span class="epg-tl-hint">${okHint(t('epg.watchLive'))}${
              this.canToggleTranslation() ? translateHint('epg-hint-translate', { 'data-epg-translate': '' }) : ''}</span>` : ''}
          </div>
        </div>`;
    }
    const now = Date.now();
    const start = p.start.getTime();
    const stop = p.stop.getTime();
    const live = start <= now && now < stop;
    const upcoming = start > now;
    const day = formatDayLabel(p.start);
    const reminder = upcoming && this.hasReminder(item.channel, start);
    const replay = stop <= now && XtreamArchiveService.isAvailable(item.channel, start, now, p.catchupId);
    const ok = keys ? this.programmeOkLabel(item.channel, p) : null;
    const view = programView(liveSource(item.channel), p);
    const translate = keys && this.canToggleTranslation()
      ? translateHint('epg-hint-translate', { 'data-epg-translate': '' }) : '';
    return html`
      ${when(html`
        <div class="epg-tl-range">
          <span>${formatTime(p.start)} – ${formatTime(p.stop)}</span>
          ${replay ? raw(REPLAY_ICON) : ''}
        </div>
        <div class="epg-tl-when-sub">${day.weekday} ${day.date} · ${formatDuration(stop - start)}</div>`)}
      <div class="epg-tl-what">
        <div class="epg-tl-title">
          ${live ? liveBadge() : ''}
          <span class="epg-tl-title-text">${view.title}</span>
          ${programTitleLabel(view)}
          ${upcoming ? raw(bellIcon(reminder)) : ''}
          ${ok || translate ? html`<span class="epg-tl-hint">${ok ? okHint(ok) : ''}${translate}</span>` : ''}
        </div>
        ${programDescription('epg-tl-desc', view)}
      </div>`;
  }


  private timelineStamp(): string {
    return `${this.timelineStyleKey}|${this.timeline.paintKey()}`;
  }

  private drawTimeline(): void {
    this.cancelTimelineFrame();
    const host = this.timelineHost();
    if (!host || !inShownView(host)) return;
    this.timelineDrawnKey = `${this.timeline.row}|${this.timeline.windowStartMs}`;
    const now = Date.now();
    const animating = this.timelineView.draw(host, now, performance.now());
    this.timelineDrawnHost = host;
    this.timelineDrawnStamp = this.timelineStamp();
    if (animating) this.requestTimelineFrame();
    else this.showTimelineTranslations();
    this.scheduleTimelineTick(now);
  }

  // The now line and the airing states move once a minute while the timeline shows.
  private scheduleTimelineTick(now: number): void {
    if (this.timelineTick !== null) clearTimeout(this.timelineTick);
    this.timelineTick = setTimeout(() => this.tickTimeline(), 60000 - (now % 60000) + 50);
  }

  private requestTimelineFrame(): void {
    if (this.timelineFrame !== null) return;
    this.timelineFrame = requestAnimationFrame(() => {
      this.timelineFrame = null;
      this.drawTimeline();
    });
  }

  // A key or the pointer moved the timeline's focus: shift the ring and
  // refresh the details and the rows. The rows are written before the
  // details' height is read, so one layout serves both and the frame itself
  // lays nothing out.
  private afterTimelineMove(): void {
    const item = this.timelineRows()[this.timeline.row];
    this.selectedChannelIdx = item ? item.globalIndex : -1;
    // The ring's new box goes in with the rows, so the details' height read
    // below lays out both; its slide starts once that height is settled.
    const ring = this.container.querySelector<HTMLElement>('.epg-tl-focus');
    if (ring) this.writeRing(ring);
    this.placeNowPill();
    const detail = this.container.querySelector<HTMLElement>('.epg-tl-detail');
    if (detail) morph(detail, this.detailMarkup());
    const key = `${this.timeline.row}|${this.timeline.windowStartMs}`;
    if (key !== this.timelineDrawnKey || this.timeline.isAnimating()) this.drawTimeline();
    const before = this.timeline.paintKey();
    this.fitTimelineToDetail();
    if (this.timeline.paintKey() !== before) this.requestTimelineFrame();
    this.scheduleArchiveLoad();
  }

  // A held D-pad must not ask the server about every channel it passes.
  private scheduleArchiveLoad(): void {
    if (this.archiveTimer !== null) clearTimeout(this.archiveTimer);
    this.archiveTimer = setTimeout(() => {
      this.archiveTimer = null;
      if (!this.timelineLayout || !inShownView(this.container)) return;
      this.loadArchiveAvailability(this.timelineRows()[this.timeline.row]?.channel);
    }, PANE_SETTLE_MS);
  }

  private cancelArchiveLoad(): void {
    if (this.archiveTimer === null) return;
    clearTimeout(this.archiveTimer);
    this.archiveTimer = null;
  }

  private refreshTimelineMarks(): void {
    if (!this.timelineLayout || !inShownView(this.container) || !this.timelineHost()) return;
    this.requestTimelineFrame();
    this.placeNowPill();
    this.refreshTimelineDetail();
  }

  // Which way the present lies once the page has left it, else null.
  private nowSide(): 'earlier' | 'later' | null {
    const now = Date.now();
    const start = this.timeline.windowStartMs;
    if (now < start) return 'earlier';
    if (now >= start + this.timeline.spanMs) return 'later';
    return null;
  }

  // Shown on the ruler, at the edge toward the present, while the page is away
  // from it; Red does the same.
  private nowPillMarkup(): Safe {
    const side = this.nowSide();
    return side ? this.nowPill(side) : html``;
  }

  // The way back to the present; its arrow points toward it.
  private nowPill(side: 'earlier' | 'later'): Safe {
    return html`
      <button type="button" class="epg-now-pill is-${side}" data-epg-now data-self-activate>
        ${side === 'earlier' ? html`<span class="epg-now-arrow">${raw(CHEVRON_LEFT_ICON)}</span>` : ''}
        <span class="edit-key key-red"></span>
        <span>${t('epg.backToNow')}</span>
        ${side === 'later' ? html`<span class="epg-now-arrow">${raw(CHEVRON_RIGHT_ICON)}</span>` : ''}
      </button>`;
  }

  private placeNowPill(): void {
    const slot = this.container.querySelector<HTMLElement>('.epg-tl-now-slot');
    if (!slot) return;
    morph(slot, this.nowPillMarkup());
    this.coverRulerLabels();
  }

  // The ruler hides the times under the pill. Its box is read only when its
  // side, the text size, or the language changes.
  private coverRulerLabels(): void {
    const pill = this.container.querySelector<HTMLElement>('.epg-tl-now-slot .epg-now-pill');
    let cover: [number, number] | null = null;
    if (pill) {
      const key = `${pill.className}|${this.timelineStyleKey}`;
      if (this.nowPillBox?.key !== key) this.nowPillBox = { key, left: pill.offsetLeft, width: pill.offsetWidth };
      cover = [this.nowPillBox.left, this.nowPillBox.left + this.nowPillBox.width];
    }
    if (this.timelineView.setCover(cover)) this.requestTimelineFrame();
  }

  // While hidden the tick keeps re-arming, so a Guide shown again without a
  // render (as on leaving Search) still moves its now line.
  private tickTimeline(): void {
    this.timelineTick = null;
    if (!this.timelineLayout) return;
    if (!inShownView(this.container) || !this.timelineHost()) {
      this.scheduleTimelineTick(Date.now());
      return;
    }
    this.timeline.followClock();
    this.scheduleArchiveLoad();
    this.requestTimelineFrame();
    this.placeNowPill();
    this.refreshTimelineDetail();
    // A page left behind by the clock may open its left edge under a resting pointer.
    recheckEdgeScroll();
  }

  private timelinePointerBlocked(): boolean {
    const owner = Focus.owner();
    return this.groupOpen || this.resumePrompt.visible || (!!owner && owner !== this.focusScope && owner.modal);
  }

  private pointTimeline(clientX: number, clientY: number): PointResult {
    if (this.timelinePointerBlocked()) return null;
    const host = this.timelineHost();
    if (!host) return null;
    const r = host.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const result = this.timeline.pointAt(
      (clientX - r.left) * (this.timeline.width / r.width),
      (clientY - r.top) * (this.timelineHeight / r.height),
    );
    if (result === null || (result === 'same' && this.focusCol === 'timeline')) return result;
    this.focusCol = 'timeline';
    this.afterTimelineMove();
    this.paint('pointer');
    return result;
  }

  // The pointer resting by an edge of the rows scrolls them a row at a step;
  // by the cells' left or right edge, it pages a half hour at a step. The
  // ruler and Back to now are no edge.
  private timelineEdgeAt(x: number, y: number, atEnd: boolean): { axis: EdgeAxis; direction: number } | null {
    if (!this.timelineLayout || !inShownView(this.container) || this.timelinePointerBlocked()) return null;
    const host = this.timelineHost();
    const r = host?.getBoundingClientRect();
    if (!r || !r.width || !r.height) return null;
    const tl = this.timeline;
    const px = (x - r.left) * (tl.width / r.width);
    const py = (y - r.top) * (this.timelineHeight / r.height);
    const top = tl.rulerHeight;
    const bottom = tl.viewHeight;
    if (py < top || py >= bottom || px < 0 || px >= tl.cellsRight) return null;
    const zone = CONFIG.NAVIGATION.EDGE_SCROLL_ZONE_PX;
    // Half a row, so most of the first and last rows stay free to point at.
    const rowZone = Math.min(zone, tl.rowHeight / 2);
    let edge: { axis: EdgeAxis; direction: number } | null = null;
    if (px >= tl.cellsRight - zone) edge = { axis: 'x', direction: 1 };
    else if (py < top + rowZone) edge = { axis: 'y', direction: -1 };
    else if (py >= bottom - rowZone) edge = { axis: 'y', direction: 1 };
    else if (px >= tl.cellsLeft && px < tl.cellsLeft + zone) edge = { axis: 'x', direction: -1 };
    if (!edge || atEnd || tl.canEdgeStep(edge.axis, edge.direction)) return edge;
    return null;
  }

  // Steps at the timeline's own rate, eased from its slowest to its fastest
  // with the run, the first step once the dwell is over. A row step focuses
  // the row under the pointer, so the focus never scrolls out of view; the
  // ring then follows the pointer as on a hover.
  private edgeScrollTimeline(axis: EdgeAxis, direction: number, ramp: number, ms: number): EdgeStep {
    const tl = this.timeline;
    if (!tl.canEdgeStep(axis, direction)) return 'end';
    const N = CONFIG.NAVIGATION;
    const rate = N.TIMELINE_EDGE_MIN_STEPS_PER_SECOND
      + (N.TIMELINE_EDGE_MAX_STEPS_PER_SECOND - N.TIMELINE_EDGE_MIN_STEPS_PER_SECOND) * ramp;
    this.edgeCarry = (this.edgeCarry < 0 ? 1 : this.edgeCarry) + rate * ms / 1000;
    if (this.edgeCarry < 1) return 'still';
    while (this.edgeCarry >= 1 && tl.edgeStep(axis, direction)) this.edgeCarry -= 1;
    this.edgeCarry = Math.min(this.edgeCarry, 1);
    this.followPointerAfterScroll(Focus.pointerPosition(), axis === 'y');
    return 'moved';
  }

  // The rows or the page moved under a resting pointer: focus what is now under it.
  private followPointerAfterScroll(point: { x: number; y: number } | null, rows: boolean): void {
    const host = this.timelineHost();
    let rowMoved = false;
    if (rows && point && host) {
      const r = host.getBoundingClientRect();
      if (r.height) rowMoved = this.timeline.focusRowAt((point.y - r.top) * (this.timelineHeight / r.height));
    }
    const hit = point ? this.pointTimeline(point.x, point.y) : null;
    if (hit !== 'changed') {
      if (rowMoved) this.focusCol = 'timeline';
      this.afterTimelineMove();
      if (rowMoved) this.paint('pointer');
    }
    if (this.timelineStamp() !== this.timelineDrawnStamp) this.drawTimeline();
  }

  // Whether the point lies over the rows, below the ruler.
  private overTimelineRows(point: { x: number; y: number }): boolean {
    const r = this.timelineHost()?.getBoundingClientRect();
    if (!r || !r.width || !r.height) return false;
    const tl = this.timeline;
    const px = (point.x - r.left) * (tl.width / r.width);
    const py = (point.y - r.top) * (this.timelineHeight / r.height);
    return px >= 0 && px < tl.cellsRight && py >= tl.rulerHeight && py < tl.viewHeight;
  }

  private freezeDetail(): void {
    const detail = this.container.querySelector<HTMLElement>('.epg-tl-detail');
    if (!detail || this.detailFrozen !== null) return;
    this.detailFrozen = detail.offsetHeight;
    detail.style.height = `${this.detailFrozen}px`;
  }

  // Lets the details fit their program again, scrolling the rows only if
  // they then cover the focused one.
  private releaseDetail(): void {
    if (this.detailFrozen === null) return;
    this.detailFrozen = null;
    const detail = this.container.querySelector<HTMLElement>('.epg-tl-detail');
    if (!detail) return;
    detail.style.height = '';
    const before = this.timeline.paintKey();
    this.fitTimelineToDetail();
    if (this.timeline.paintKey() !== before) this.requestTimelineFrame();
  }

  // A click on the channel column, or on a row with no guide, tunes the channel.
  private clickTimeline(clientX: number, clientY: number): void {
    // A press of the wheel that just moved the ring acts on the ring, not on
    // the row the wheel left under the pointer.
    const from = this.wheelPointer;
    if (from && this.focusCol === 'timeline' && !this.timelinePointerBlocked()
        && Math.abs(clientX - from.x) <= WHEEL_POINTER_SLOP && Math.abs(clientY - from.y) <= WHEEL_POINTER_SLOP) {
      if (this.timeline.focusedProgramme()) void this.activateFocusedProgramme();
      else this.playChannelLive();
      return;
    }
    this.wheelPointer = null;
    if (this.pointTimeline(clientX, clientY) === null) return;
    const r = this.timelineHost()!.getBoundingClientRect();
    const x = (clientX - r.left) * (this.timeline.width / r.width);
    if (x >= this.timeline.cellsLeft && this.timeline.focusedProgramme()) void this.activateFocusedProgramme();
    else this.playChannelLive();
  }

  private playChannelLive(): void {
    if (this.selectedChannelIdx < 0) return;
    this.onChannelSelect(this.selectedChannelIdx, undefined, this.currentScope());
  }

  // After the wheel moved the focus, a resting pointer's jitter must not
  // take it back; only a real move hit-tests again.
  private hoverTimeline(clientX: number, clientY: number): void {
    const from = this.wheelPointer;
    if (from) {
      if (Math.abs(clientX - from.x) <= WHEEL_POINTER_SLOP && Math.abs(clientY - from.y) <= WHEEL_POINTER_SLOP) return;
      this.wheelPointer = null;
    }
    this.pointTimeline(clientX, clientY);
  }

  private actTimeline(action: Action): void {
    // Wherever the keys rest, Red leaves the search box for the present.
    if (action === 'red') {
      this.timeline.move('now', false);
      if (this.timelineRows().length) this.focusCol = 'timeline';
      this.blurSearchInput();
      this.render();
      return;
    }
    if (this.focusCol === 'timeline') {
      if (action === 'select') {
        if (this.timeline.focusedProgramme()) void this.activateFocusedProgramme();
        else this.playChannelLive();
        return;
      }
      const dir = TIMELINE_MOVES[action];
      if (!dir) return;
      const animate = document.documentElement.getAttribute('data-animation') === 'full';
      const result: MoveResult = this.timeline.move(dir, animate);
      if (result === 'none') return;
      if (result === 'leave-up') {
        this.focusCol = 'filters';
        this.filterFocus = 'group';
        this.render();
        return;
      }
      this.afterTimelineMove();
      return;
    }
    const tabs = PlaylistService.playlistTabs;
    const showTabs = tabs.length > 1;
    const tabIds = ['', ...tabs.map(tab => tab.id)];
    // The tabs row sits above the filters, as in the schedule layout.
    switch (action) {
      case 'up':
        if (this.focusCol === 'filters' && showTabs) {
          this.playlistFocusIdx = Math.max(0, tabIds.indexOf(this.selectedPlaylist));
          this.focusCol = 'playlists';
          this.render();
        } else {
          this.onRevealTabBar?.();
        }
        break;
      case 'down':
        if (this.focusCol === 'playlists') {
          this.focusCol = 'filters';
          this.filterFocus = 'group';
          this.render();
        } else if (this.timelineRows().length) {
          this.focusCol = 'timeline';
          this.render();
        }
        break;
      case 'left':
        if (this.focusCol === 'playlists') {
          if (this.playlistFocusIdx > 0) this.playlistFocusIdx--;
        } else if (this.focusCol === 'filters') {
          if (this.filterFocus === 'search') this.filterFocus = 'group';
        } else if (this.focusCol === 'legend') {
          this.focusCol = 'filters';
          this.filterFocus = 'search';
        }
        this.render();
        break;
      case 'right':
        if (this.focusCol === 'playlists') {
          if (this.playlistFocusIdx < tabIds.length - 1) this.playlistFocusIdx++;
        } else if (this.focusCol === 'filters') {
          if (this.filterFocus === 'group') this.filterFocus = 'search';
          else this.focusCol = 'legend';
        }
        this.render();
        break;
      case 'select':
        if (this.focusCol === 'playlists') {
          this.selectPlaylist(tabIds[this.playlistFocusIdx] ?? '');
          this.render();
        } else if (this.focusCol === 'filters') {
          if (this.filterFocus === 'search') this.openSearchInput();
          else this.openGroupMenu();
        } else if (this.focusCol === 'legend') {
          this.onManageReminders?.();
        }
        break;
    }
  }

  private playlistTabsMarkup(tabs: typeof PlaylistService.playlistTabs): Safe {
    return html`
              <div class="playlist-tabs epg-playlist-tabs" id="epg-playlists" data-edge-scroll>
                <div class="playlist-tab ${!this.selectedPlaylist ? 'active' : ''}"
                     data-key="epg-tab:"
                     data-playlist="" data-playlist-index="0" data-hover-target>${t('common.all')}</div>
                ${tabs.map((tab, i) => html`
                  <div class="playlist-tab ${tab.id === this.selectedPlaylist ? 'active' : ''}"
                       data-key="epg-tab:${tab.id}"
                       data-playlist="${tab.id}" data-playlist-index="${i + 1}" data-hover-target>${tab.name}</div>
                `)}
              </div>
            `;
  }

  private groupControlMarkup(groups: GroupOption[], groupRange: VirtualRange): Safe {
    return html`
              <div class="epg-group-control">
                <button type="button"
                        class="epg-filter-control epg-group-button ${this.selectedGroup !== 'builtin:all' ? 'active' : ''}"
                        data-key="epg-group-button" data-epg-group-toggle data-hover-target
                        aria-expanded="${this.groupOpen ? 'true' : 'false'}">
                  <span class="epg-group-button-prefix">${t('common.groups')}:</span>
                  <span class="epg-group-button-label">${
                    groups.find(group => group.id === this.selectedGroup)?.label ?? t('common.all')
                  }</span>
                  <span class="epg-group-button-arrow">${raw(CHEVRON_LEFT_ICON)}</span>
                </button>
                ${this.groupOpen ? html`
                  <div class="epg-group-menu" data-key="epg-group-menu">
                    <div class="epg-group-menu-title">${t('common.groups')}</div>
                    <div class="epg-group-options">
                      <div class="epg-group-options-spacer"
                           style="height:${this.groupVirtualizer.getTotalSize(groups.length)}px">
                      ${groups.slice(groupRange.start, groupRange.end).map((group, offset) => {
                        const i = groupRange.start + offset;
                        return html`
                        <div class="epg-group-option ${group.id === this.selectedGroup ? 'active' : ''}"
                             data-key="epg-group:${group.id}"
                             data-epg-group="${group.id}" data-group-index="${i}" data-hover-target
                             style="top:${this.groupVirtualizer.getItemOffset(i)}px">
                          <span class="epg-group-option-label">${group.label}</span>
                          <span class="epg-group-option-count">${group.count}</span>
                        </div>
                      `;
                      })}
                      </div>
                    </div>
                  </div>
                ` : ''}
              </div>
    `;
  }

  private searchBoxMarkup(): Safe {
    return html`
              <label class="epg-search-wrap">
                <span class="epg-search-icon">${raw(SEARCH_ICON)}</span>
                <input type="text" class="epg-search-input" data-key="epg-search"
                       aria-label="${t('search.ariaChannels')}"
                       data-search-query="${this.channelSearchResultQuery}"
                       data-search-pending="${this.channelSearchPending ? 'true' : 'false'}"
                       placeholder="${t('common.search')}" value="${this.searchQuery}">
              </label>
    `;
  }

  private legendMarkup(): Safe {
    return html`
              <div class="epg-legend">
                <span class="epg-legend-item state-past">
                  <i class="epg-legend-dot"></i><span>${t('epg.aired')}</span>
                </span>
                <span class="epg-legend-item state-future">
                  <i class="epg-legend-dot"></i><span>${t('epg.upcoming')}</span>
                </span>
                <button type="button"
                        class="epg-legend-item epg-reminder-entry"
                        data-epg-reminders aria-label="${t('reminderManager.title')}">
                  ${raw(bellIcon(true))}<span>${t('epg.reminder')}</span>
                </button>
              </div>
    `;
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
        if (this.measureProgrammeRows()) this.applyProgrammeRowOffsets();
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
  private applyProgrammeRowOffsets(): void {
    const spacer = this.container.querySelector<HTMLElement>(
      '#epg-programmes .epg-virtual-spacer',
    );
    if (!spacer) return;
    const list = this.container.querySelector<HTMLElement>('.epg-programmes-pane');
    const anchor = this.programmeAnchor(list);
    const anchorTop = anchor ? anchor.getBoundingClientRect().top : 0;
    const rows = this.container.querySelectorAll<HTMLElement>('.epg-programme-item');
    spacer.style.height = `${this.programmeVirtualizer.getTotalSize(this.programmeCount)}px`;
    rows.forEach((row) => {
      const index = parseInt(row.dataset.progIdx || '-1', 10);
      if (index < 0) return;
      row.style.top = `${this.programmeVirtualizer.getItemOffset(index)}px`;
    });
    if (!anchor || !list) return;
    // Rows above the focused one changed size: scroll with it, so a
    // programme a key just revealed stays where it was shown.
    const delta = Math.round(anchor.getBoundingClientRect().top - anchorTop);
    if (!delta) return;
    this.scrollGuard.syncOffset(list, 'vertical', list.scrollTop + delta);
    this.programmeVirtualizer.setScrollOffset(list.scrollTop);
    this.render();
  }

  // The focused programme, while any of it shows in the list.
  private programmeAnchor(list: HTMLElement | null): HTMLElement | null {
    if (!list || this.focusCol !== 'programmes') return null;
    const row = this.container.querySelector<HTMLElement>(
      `#epg-programmes [data-prog-idx="${String(this.focusProg)}"]`,
    );
    if (!row) return null;
    const r = row.getBoundingClientRect();
    const l = list.getBoundingClientRect();
    return r.bottom > l.top && r.top < l.bottom ? row : null;
  }

  private bindEvents(): void {
    // Delegated handlers attached once to the persistent container. With morph
    // reusing nodes across renders, per-render addEventListener would stack up.
    this.container.addEventListener('click', (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      const translate = target.closest<HTMLElement>('[data-epg-translate]');
      if (translate) {
        this.act('green');
        // Chromium 53 outlines a clicked button beside the app's ring.
        translate.blur();
        return;
      }
      const now = target.closest<HTMLElement>('[data-epg-now]');
      if (now) {
        this.act('red');
        this.paint('pointer');
        // Chromium 53 outlines a clicked button beside the app's ring.
        now.blur();
        return;
      }
      // A held pane still shows the previous channel; show the right one first.
      if (this.releasePane()) {
        this.render();
        if (target.closest('#epg-programmes')) return;
      }
      if (this.timelineLayout && target.classList.contains('epg-tl-surface')) {
        if (this.groupOpen) {
          this.groupOpen = false;
          this.render();
          return;
        }
        this.clickTimeline(e.clientX, e.clientY);
        return;
      }
      if (target.closest('[data-epg-reminders]')) {
        this.groupOpen = false;
        this.syncGroupScope();
        this.focusCol = 'legend';
        this.onManageReminders?.();
        return;
      }
      const groupToggle = target.closest('[data-epg-group-toggle]');
      if (groupToggle) {
        if (this.groupOpen) {
          this.groupOpen = false;
          this.render();
        } else {
          this.openGroupMenu();
        }
        return;
      }
      const groupItem = target.closest<HTMLElement>('[data-epg-group]');
      if (groupItem) {
        this.groupFocusIdx = parseInt(groupItem.dataset.groupIndex!, 10);
        const group = this.getGroupOptions()[this.groupFocusIdx];
        if (!group) return;
        this.selectGroup(group.id);
        this.focusCol = 'filters';
        this.filterFocus = 'group';
        this.render();
        return;
      }
      const playlistItem = target.closest<HTMLElement>('#epg-playlists [data-playlist]');
      if (playlistItem) {
        this.groupOpen = false;
        this.playlistFocusIdx = parseInt(playlistItem.dataset.playlistIndex!, 10);
        this.selectPlaylist(playlistItem.dataset.playlist!);
        this.focusCol = 'playlists';
        this.render();
        return;
      }
      const channelItem = target.closest<HTMLElement>('#epg-channels [data-channel-idx]');
      if (channelItem) {
        this.groupOpen = false;
        const idx = parseInt(channelItem.dataset.channelIdx!, 10);
        if (idx === this.selectedChannelIdx && this.focusCol === 'channels') {
          this.onChannelSelect(idx, undefined, this.currentScope());
        } else {
          this.selectedChannelIdx = idx;
          this.focusCol = 'channels';
          this.focusProg = 0;
          this.render();
        }
        return;
      }
      const dateItem = target.closest<HTMLElement>('#epg-dates [data-day-index]');
      if (dateItem) {
        this.groupOpen = false;
        this.selectedDay = parseInt(dateItem.dataset.dayIndex!, 10);
        this.focusCol = 'dates';
        this.focusProg = 0;
        this.render();
        return;
      }
      const progItem = target.closest<HTMLElement>('#epg-programmes [data-prog-idx]');
      if (progItem) {
        this.groupOpen = false;
        this.focusProg = parseInt(progItem.dataset.progIdx!, 10);
        this.focusCol = 'programmes';
        this.render();
        if (this.focusCol === 'programmes') void this.activateFocusedProgramme();
        return;
      }
      if (this.groupOpen) {
        this.groupOpen = false;
        this.render();
      }
    });

    // The pointer lights a group option or a programme where it rests; the
    // other columns answer it with :hover alone. The open group menu is a
    // modal scope, so no hover behind it arrives here.
    this.container.addEventListener('nav:hover', (e: Event) => {
      const target = e.target as HTMLElement;
      if (this.releasePane()) {
        this.render();
        if (target.closest('#epg-programmes')) return;
      }
      if (this.timelineLayout && target.classList.contains('epg-tl-surface')) {
        const point = Focus.pointerPosition();
        if (point) this.hoverTimeline(point.x, point.y);
        return;
      }
      const groupItem = target.closest<HTMLElement>('[data-epg-group]');
      if (groupItem) {
        this.groupFocusIdx = parseInt(groupItem.dataset.groupIndex!, 10);
        this.paint('pointer');
        return;
      }
      const item = target.closest<HTMLElement>('#epg-programmes [data-prog-idx]');
      if (!item) return;
      this.lightProgramme(parseInt(item.dataset.progIdx!, 10));
      this.paint('pointer');
      this.updateHints();
    });

    // The timeline is one hover target, so it hit-tests every move.
    this.container.addEventListener('nav:pointermove', (e: Event) => {
      if (!this.timelineLayout || !(e.target as HTMLElement).classList?.contains('epg-tl-surface')) return;
      const { clientX, clientY } = (e as CustomEvent<{ clientX: number; clientY: number }>).detail;
      this.hoverTimeline(clientX, clientY);
    });

    // Over the timeline the wheel steps one row instead of paging as
    // Channel Up/Down; the group menu scrolls natively. Over rows taller
    // than the view, the wheel scrolls them under the pointer instead, as
    // the schedule's list scrolls, so the focus stays under the pointer.
    this.container.addEventListener('nav:wheel', (e: Event) => {
      const target = e.target as HTMLElement;
      // The rows and their details only; the toolbar above keeps the wheel as in the schedule layout.
      if (!this.timelineLayout || !target.closest?.('.epg-tl, .epg-tl-detail')) return;
      e.preventDefault();
      const { deltaY, clientX, clientY } = (e as CustomEvent<{ deltaY?: number; clientX?: number; clientY?: number }>).detail ?? {};
      const owner = Focus.owner();
      if (!deltaY || this.groupOpen || this.resumePrompt.visible
          || (owner && owner !== this.focusScope && owner.modal)) return;
      const now = performance.now();
      if (now - this.lastWheelAt < WHEEL_STEP_MS) return;
      this.lastWheelAt = now;
      const point = typeof clientX === 'number' && typeof clientY === 'number'
        ? { x: clientX, y: clientY } : Focus.pointerPosition();
      if (InputMode.current !== 'keys' && point && this.timeline.rowsOverflow() && this.overTimelineRows(point)) {
        this.wheelPointer = null;
        if (this.timeline.edgeStep('y', deltaY > 0 ? 1 : -1)) this.followPointerAfterScroll(point, true);
        return;
      }
      const animate = document.documentElement.getAttribute('data-animation') === 'full';
      if (this.timeline.move(deltaY > 0 ? 'down' : 'up', animate) !== 'moved') return;
      this.wheelPointer = Focus.pointerPosition();
      this.focusCol = 'timeline';
      this.afterTimelineMove();
      this.paint(InputMode.current === 'keys' ? 'key' : 'pointer');
    });

    this.container.addEventListener('input', (e: Event) => {
      const input = e.target as HTMLInputElement;
      if (!input.classList.contains('epg-search-input')) return;
      this.searchQuery = input.value;
      const generation = ++this.channelSearchGeneration;
      this.channelSearchResults = null;
      this.channelSearchResultSource = null;
      this.channelSearchResultQuery = '';
      this.channelSearchPending = !!this.searchQuery.trim();
      this.focusCol = 'filters';
      this.filterFocus = 'search';
      this.groupOpen = false;
      this.render();
      if (this.searchQuery.trim()) void this.updateChannelSearch(generation);
    });

    this.container.addEventListener('focusin', (e: FocusEvent) => {
      if (!(e.target as HTMLElement).classList.contains('epg-search-input')) return;
      const menuWasOpen = this.groupOpen;
      this.groupOpen = false;
      this.focusCol = 'filters';
      this.filterFocus = 'search';
      if (menuWasOpen) this.render();
      else this.updateHints();
      this.paint(InputMode.current === 'keys' ? 'key' : 'pointer');
    });

    // However the caret leaves, the ring comes back where the Guide rests.
    this.container.addEventListener('focusout', (e: FocusEvent) => {
      if (!(e.target as HTMLElement).classList.contains('epg-search-input')) return;
      this.paint(InputMode.current === 'keys' ? 'key' : 'pointer');
      this.updateHints();
    });

    this.container.addEventListener('keydown', (e: KeyboardEvent) => {
      const input = e.target as HTMLElement;
      if (!input.classList.contains('epg-search-input')) return;
      if (e.key === 'Enter' || e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        this.exitSearchToChannels();
      } else if (e.key === 'Escape' || e.keyCode === CONFIG.KEYS.BACK) {
        e.preventDefault();
        e.stopPropagation();
        this.focusCol = 'filters';
        (input as HTMLInputElement).blur();
        this.render();
        this.paint('key');
      }
    });

    this.container.addEventListener('scroll', (e: Event) => {
      const target = e.target as HTMLElement;
      const offset = this.scrollGuard.readUserOffset(target, 'vertical');
      if (offset === null) return;
      if (target.classList.contains('epg-channel-list')) {
        this.channelVirtualizer.setScrollOffset(offset);
      } else if (target.classList.contains('epg-programmes-pane')) {
        this.programmeVirtualizer.setScrollOffset(offset);
      } else if (target.classList.contains('epg-group-options')) {
        this.groupVirtualizer.setScrollOffset(offset);
      } else {
        return;
      }
      if (this.scrollFrame !== null) return;
      this.scrollFrame = requestAnimationFrame(() => {
        this.scrollFrame = null;
        this.render();
      });
    }, true);
  }

  // Hover and the D-pad move within the column without a render: only the
  // pane highlight and the ring change. The scope paints the ring, and its
  // reveal renders a row outside the virtual window.
  private lightProgramme(idx: number): void {
    this.focusProg = idx;
    if (this.focusCol === 'programmes') return;
    this.focusCol = 'programmes';
    this.container.querySelectorAll('.pane-focused').forEach(el => el.classList.remove('pane-focused'));
    this.container.querySelector('.epg-programmes-pane')?.classList.add('pane-focused');
  }


  // While the search box has the caret the ring stays on it; a programme
  // hovered meanwhile is only noted, and gets the ring when the caret leaves.
  private gridKey(): string | null {
    if (this.searchInputFocused()) return 'filter:search';
    switch (this.focusCol) {
      case 'playlists': return `tab:${String(this.playlistFocusIdx)}`;
      case 'filters': return `filter:${this.filterFocus}`;
      case 'channels':
        return this.selectedChannelIdx >= 0 ? `channel:${String(this.selectedChannelIdx)}` : null;
      case 'dates': return this.dateCount ? `day:${String(this.selectedDay)}` : null;
      case 'legend': return 'legend';
      case 'programmes':
        return this.focusProg < this.programmeCount ? `prog:${String(this.focusProg)}` : null;
      case 'timeline':
        return this.timelineRows().length ? 'tl' : null;
    }
  }

  private resolveGridKey(key: string): HTMLElement | null {
    const colon = key.indexOf(':');
    const row = colon > 0 ? KEY_SELECTORS[key.slice(0, colon)] : undefined;
    const selector = row
      ? row.replace('%', key.slice(colon + 1))
      : KEY_SELECTORS[key];
    return selector ? this.container.querySelector<HTMLElement>(selector) : null;
  }

  // A virtual row scrolled out of the rendered window is still focused.
  private hasRow(key: string): boolean {
    const prog = keyIndex(key, 'prog:');
    if (prog >= 0) return prog < this.programmeCount;
    const channel = keyIndex(key, 'channel:');
    return channel >= 0 && this.getVisibleChannels().some(item => item.globalIndex === channel);
  }

  private revealGridKey(key: string): boolean | null {
    if (key === 'tl') return null;
    const prog = keyIndex(key, 'prog:');
    if (prog >= 0) {
      return this.revealRow(this.container.querySelector<HTMLElement>('.epg-programmes-pane'),
        () => this.resolveGridKey(key), this.programmeVirtualizer, prog);
    }
    const channel = keyIndex(key, 'channel:');
    if (channel >= 0) {
      const index = this.getVisibleChannels().findIndex(item => item.globalIndex === channel);
      return this.revealRow(this.container.querySelector<HTMLElement>('.epg-channel-list'),
        () => this.resolveGridKey(key), this.channelVirtualizer, index);
    }
    return false;
  }

  private groupOption(index: number): HTMLElement | null {
    return this.container.querySelector<HTMLElement>(
      `.epg-group-menu [data-group-index="${String(index)}"]`,
    );
  }

  // Brings a virtual row wholly into its list: renders it first when it lies
  // outside the rendered window, then scrolls by what the DOM shows, since
  // programme rows are only estimated until measured.
  private revealRow(
    list: HTMLElement | null,
    find: () => HTMLElement | null,
    virtualizer: VirtualList,
    index: number,
  ): boolean | null {
    if (!list || index < 0) return false;
    let moved = false;
    let row = find();
    if (!row) {
      virtualizer.setScrollOffset(list.scrollTop);
      virtualizer.ensureVisible(index, list.clientHeight || virtualizer.fallbackViewportSize);
      this.scrollGuard.syncOffset(list, 'vertical', virtualizer.scrollOffset);
      this.render();
      moved = true;
      row = find();
    }
    if (!row || !list.clientHeight) return moved || null;
    const r = row.getBoundingClientRect();
    const top = list.getBoundingClientRect().top + list.clientTop;
    const bottom = top + list.clientHeight;
    let delta = 0;
    if (r.top < top - 1) delta = r.top - top;
    else if (r.bottom > bottom + 1) delta = Math.min(r.bottom - bottom, r.top - top);
    if (!delta) return moved || null;
    this.scrollGuard.syncOffset(list, 'vertical', list.scrollTop + delta);
    virtualizer.setScrollOffset(list.scrollTop);
    const covered = virtualizer === this.channelVirtualizer
      ? virtualizer.coversViewport(this.mountedChannels, this.getVisibleChannels().length, list.clientHeight)
      : virtualizer === this.programmeVirtualizer
        && virtualizer.coversViewport(this.mountedProgrammes, this.programmeCount, list.clientHeight);
    if (!covered) this.render();
    else if (virtualizer === this.channelVirtualizer) this.loadScheduleLogos(list);
    else if (virtualizer === this.programmeVirtualizer && ProgramTranslation.active) {
      this.showScheduleTranslations(PlaylistService.channels[this.paneChannel()], this.getCurrentProgrammes(), list.clientHeight);
    }
    return true;
  }

  private syncGroupScope(): void {
    if (this.groupOpen === this.groupScopePushed) return;
    this.groupScopePushed = this.groupOpen;
    if (this.groupOpen) Focus.push(this.groupScope);
    else Focus.pop(this.groupScope);
  }

  // Follows the state a render settled on; the next pass paints it.
  private syncFocus(): void {
    this.syncGroupScope();
    if (this.groupOpen) this.groupScope.track(`group:${String(this.groupFocusIdx)}`);
    this.focusScope.track(this.gridKey());
  }

  // Requests the ring where the state rests, now: a key may reveal it even
  // when it moved nothing, such as Down on the last programme. A scope that
  // does not own the keys only follows the state, so no reveal waits in it.
  private paint(via: Via): void {
    const scope = this.groupOpen ? this.groupScope : this.focusScope;
    const key = this.groupOpen ? `group:${String(this.groupFocusIdx)}` : this.gridKey();
    if (Focus.owner() !== scope) {
      scope.track(key);
      return;
    }
    scope.focus(key, via);
    Focus.flush();
  }

  private loadArchiveAvailability(channel: Channel | undefined): void {
    if (!channel?.liveStreamId && !channel?.catchupStreamId) return;
    const archive = !!channel.catchupAccountId && !!channel.catchupStreamId;
    const account = channel.liveAccountId || channel.catchupAccountId || (channel.playlistIds.length === 1 && channel.playlistIds[0]);
    if (!account) return;
    const key = JSON.stringify([account, channel.liveStreamId, channel.catchupStreamId]);
    if (this.archiveLoading.has(key)) return;
    let request: Promise<unknown>;
    if (archive && XtreamArchiveService.getCached(channel) === undefined) {
      request = XtreamArchiveService.load(channel, 'guide');
    } else {
      if (EpgService.updating || this.loadingChannels) return;
      const id = EpgService.findChannelId(channel);
      const now = Date.now();
      const from = this.timelineLayout ? this.timeline.windowStartMs
        : this.getDateOptions()[this.selectedDay]?.getTime() ?? now;
      const to = this.timelineLayout ? from + this.timeline.spanMs : addDisplayDays(new Date(from), 1).getTime();
      const rows = id ? EpgService.getProgrammesIntersectingRange(id, from, to) : [];
      const current = from <= now && now < to;
      if (coversGuideWindow(rows, from, to)) return;
      if ((!archive || !XtreamEpg.sharesArchive(channel)) && !XtreamEpg.cached(channel, 'full')) {
        request = XtreamEpg.load(channel, 'full', 'guide');
      } else {
        if (!current || XtreamEpg.cached(channel, 'short') || !EpgService.needsNowNext(channel)) return;
        request = XtreamEpg.load(channel, 'short', 'guide');
      }
    }
    this.archiveLoading.add(key);
    void request.then(() => {
      this.archiveLoading.delete(key);
      if (!inShownView(this.container)) return;
      // The timeline paints replay marks on every row, not only the selected one.
      this.timelineMarksRev++;
      if (this.timelineLayout) {
        this.timeline.sync();
        this.refreshTimelineMarks();
        this.scheduleArchiveLoad();
        return;
      }
      const selected = PlaylistService.channels[this.selectedChannelIdx];
      if (selected === channel) this.render();
    }, () => { this.archiveLoading.delete(key); });
  }

  private playProgramme(channelIndex: number, prog: Programme, resumeSecs?: number, startOver = false): void {
    const now = Math.floor(Date.now() / 1000);
    const progStart = Math.floor(prog.start.getTime() / 1000);
    const progStop = Math.floor(prog.stop.getTime() / 1000);

    const channel = PlaylistService.channels[channelIndex];
    let catchup: CatchupInfo | undefined;
    if (startOver && channel) {
      catchup = startOverCatchup(channel, prog, resumeSecs);
    } else if (progStop <= now && channel &&
        XtreamArchiveService.isAvailable(channel, prog.start.getTime(), Date.now(), prog.catchupId)) {
      catchup = {
        start: progStart,
        end: progStop,
        title: prog.title,
        description: prog.description || '',
        icon: prog.icon || '',
        ...(prog.catchupId ? { catchupId: prog.catchupId } : {}),
        epgSourceUrl: EpgService.getSourceUrl(channel) ?? undefined,
        resumeSecs,
      };
    }
    this.onChannelSelect(channelIndex, catchup, this.currentScope());
  }

  private focusedProgramme(): Programme | undefined {
    if (this.timelineLayout) return this.timeline.focusedProgramme() ?? undefined;
    return this.getCurrentProgrammes()[this.focusProg];
  }

  private async activateFocusedProgramme(): Promise<void> {
    const prog = this.focusedProgramme();
    if (!prog) return;
    const activation = ++this.activations;
    if (prog.start.getTime() > Date.now()) { this.toggleReminder(); return; }

    const channelIndex = this.selectedChannelIdx;
    const focusCol = this.focusCol;
    const channel = PlaylistService.channels[channelIndex];
    const isPast = prog.stop.getTime() <= Date.now();
    const startMs = prog.start.getTime();
    // A program on air its archive can start over asks which. An Xtream
    // account's archive loads meanwhile, and Start over and Resume wait for it.
    if (!isPast && channel && canStartOver(channel, prog)) {
      const chKey = channelKey(channel);
      const loaded: Promise<unknown> = archiveDecides(channel, prog)
        ? XtreamArchiveService.load(channel).catch(() => null)
        : Promise.resolve();
      const fromArchive = (resumeSecs?: number) => {
        void loaded.then(() => {
          // A wait for the archive gives way to anything picked, or browsed to, since.
          if (this.activations !== activation || PlaylistService.channels[channelIndex] !== channel
              || !inShownView(this.container) || this.selectedChannelIdx !== channelIndex
              || this.focusCol !== focusCol || this.focusedProgramme()?.start.getTime() !== startMs) return;
          const now = Date.now();
          if (!XtreamArchiveService.isAvailable(channel, startMs, now, prog.catchupId, prog.stop.getTime() > now)) {
            showToast(t('epg.catchupUnavailable'));
            return;
          }
          if (resumeSecs === undefined) StorageService.clearCatchupProgress(chKey, catchupProgramme(prog));
          this.playProgramme(channelIndex, prog, resumeSecs, true);
        });
      };
      const found = findCatchupProgress(StorageService.getCatchupProgressList(chKey), catchupProgramme(prog));
      const entry = found && !found.completed ? found : undefined;
      this.resumePrompt.showLive(prog.title, entry?.position ?? 0, startMs, {
        // Not playProgramme: the program may have ended while this asked.
        onLive: () => this.onChannelSelect(channelIndex, undefined, this.currentScope()),
        ...(entry ? { onResume: () => fromArchive(entry.position) } : {}),
        onStartOver: () => fromArchive(),
        onCancel: () => { /* leave the guide unchanged */ },
      });
      return;
    }
    // Any other aired program that can't be replayed (outside the archive
    // days, or without the id its URL needs) opens the channel live.
    if (isPast && channel && archiveDecides(channel, prog)) {
      await XtreamArchiveService.load(channel);
      if (PlaylistService.channels[channelIndex] !== channel || !inShownView(this.container)) return;
      this.timelineMarksRev++;
      this.render();
      // A key pressed during the wait moved on; OK no longer means this program.
      if (this.selectedChannelIdx !== channelIndex || this.focusCol !== focusCol
          || this.focusedProgramme()?.start.getTime() !== startMs) return;
      if (!XtreamArchiveService.isAvailable(channel, startMs, Date.now(), prog.catchupId)) {
        showToast(t('epg.catchupUnavailable'));
        return;
      }
    }
    if (isPast && channel
        && XtreamArchiveService.isAvailable(channel, startMs, Date.now(), prog.catchupId)) {
      const chKey = channelKey(channel);
      const entry = findCatchupProgress(StorageService.getCatchupProgressList(chKey), catchupProgramme(prog));
      if (entry && !entry.completed) {
        // Partial entry — show resume prompt
        this.resumePrompt.show(prog.title, entry.position, {
          onResume: () => { this.playProgramme(channelIndex, prog, entry.position); },
          onStartOver: () => {
            StorageService.clearCatchupProgress(chKey, catchupProgramme(prog));
            this.playProgramme(channelIndex, prog);
          },
          onCancel: () => { /* leave EPG unchanged */ },
        });
        return;
      }
      // Completed or untouched — play from start (no prompt)
    }
    this.playProgramme(channelIndex, prog);
  }

  private toggleReminder(): void {
    const prog = this.focusedProgramme();
    const channel = PlaylistService.channels[this.selectedChannelIdx];
    if (!prog || !channel) return;
    const chKey = channelKey(channel);
    const startMs = prog.start.getTime();
    if (ReminderService.has(chKey, startMs)) {
      ReminderService.remove(chKey, startMs);
      showToast(t('epg.reminderRemoved'));
    } else {
      ReminderService.add({
        channelKey: chKey,
        channelName: channel.name,
        playlistIds: channel.playlistIds.slice(),
        epgSourceUrl: EpgService.getSourceUrl(channel) ?? undefined,
        title: prog.title,
        startMs,
        stopMs: prog.stop.getTime(),
      });
      showToast(t('epg.reminderSet'));
    }
    this.render();
  }

  handleAction(action: Action, event?: NumberEvent): void {
    if (this.resumePrompt.visible) {
      this.resumePrompt.handleAction(action);
      return;
    }
    this.act(action, event);
    if (!this.resumePrompt.visible) this.paint('key');
    // Moves inside the programme list skip the render; the legend follows the keys.
    if (!this.timelineLayout) this.updateHints();
  }

  // The legend under the Channel schedule: what OK does where the keys rest,
  // then the color keys. It follows the ring, hover included.
  private hintsMarkup(): Safe {
    const ok = this.okHintLabel();
    return html`
      ${ok ? okHint(ok) : ''}
      ${clickHint('red', t('epg.backToNow'), 'epg-hint-now', { 'data-epg-now': '' })}
      ${this.canToggleTranslation() ? translateHint('epg-hint-translate', { 'data-epg-translate': '' }) : ''}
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

  // The program the ring rests on, when the keys rest on one.
  private ringProgramme(): { channel: Channel | undefined; programme: Programme | null } {
    const none = { channel: undefined, programme: null };
    // A Guide re-rendered while hidden has no ring a viewer reads.
    if (this.groupOpen || this.searchInputFocused() || !inShownView(this.container)) return none;
    if (this.timelineLayout) {
      if (this.focusCol !== 'timeline') return none;
      return { channel: this.timelineRows()[this.timeline.row]?.channel, programme: this.timeline.focusedProgramme() };
    }
    if (this.focusCol !== 'programmes') return none;
    return {
      channel: PlaylistService.channels[this.selectedChannelIdx],
      programme: this.getCurrentProgrammes()[this.focusProg] ?? null,
    };
  }

  // Green turns translation on for a program it can send, and off anywhere.
  // The legend and the details show Green's key exactly where Green acts.
  private canToggleTranslation(): boolean {
    if (this.groupOpen || this.searchInputFocused()) return false;
    if (this.timelineLayout && this.focusCol !== 'timeline') return false;
    if (ProgramTranslation.active) return true;
    const ring = this.ringProgramme();
    return ProgramTranslation.translatable(liveSource(ring.channel), ring.programme);
  }

  leaveView(): void {
    this.cancelTimelineFrame();
    this.logos.cancel();
    this.timelineView.cancelLogos();
    this.timelineDrawnStamp = '';
    ProgramTranslation.release(this);
    ProgramTranslation.release(this.timelineView);
  }

  // The cells on screen once a scroll or page turn has come to rest; the
  // cells take their titles from the translations as they come.
  private showTimelineTranslations(): void {
    if (!inShownView(this.container)) {
      ProgramTranslation.release(this.timelineView);
      return;
    }
    if (!ProgramTranslation.active) return;
    const rows = this.timelineRows();
    const [first, last] = this.timelineView.visibleRows();
    const items: TranslationItem[] = [];
    for (let i = first; i <= last; i++) {
      const source = liveSource(rows[i]?.channel);
      for (const cell of this.timeline.cellsOf(i)) items.push({ source, text: cell.programme });
    }
    ProgramTranslation.show(this.timelineView, items);
  }

  private okHintLabel(): string | null {
    if (this.searchInputFocused()) return null;
    if (this.focusCol === 'channels') return this.selectedChannelIdx >= 0 ? t('reminder.watchNow') : null;
    if (this.focusCol !== 'programmes') return null;
    const prog = this.getCurrentProgrammes()[this.focusProg];
    const channel = PlaylistService.channels[this.selectedChannelIdx];
    return prog && channel ? this.programmeOkLabel(channel, prog) : null;
  }

  // An archive still loading counts as holding the programme, as OK does.
  private programmeOkLabel(channel: Channel, prog: Programme): string | null {
    const now = Date.now();
    const start = prog.start.getTime();
    if (start > now) return t(this.hasReminder(channel, start) ? 'epg.removeReminder' : 'search.setReminder');
    if (prog.stop.getTime() > now) return t('reminder.watchNow');
    if (XtreamArchiveService.isAvailable(channel, start, now, prog.catchupId)) return t('epg.playCatchup');
    return archiveDecides(channel, prog) ? null : t('epg.watchLive');
  }

  private updateHints(): void {
    if (this.timelineLayout) {
      this.refreshTimelineDetail();
      return;
    }
    const hints = this.container.querySelector<HTMLElement>('.epg-hints');
    if (hints) morph(hints, this.hintsMarkup());
  }

  private act(action: Action, _event?: NumberEvent): void {
    const settling = !this.timelineLayout && this.focusCol === 'channels'
      && (action === 'up' || action === 'down' || action === 'channel_up' || action === 'channel_down');
    // OK tunes the channel at once; a pane rendered first would only delay it.
    const tuning = !this.timelineLayout && this.focusCol === 'channels' && action === 'select'
      && !this.groupOpen && !this.searchInputFocused();
    const heldPane = tuning && this.releasePane();
    if (!tuning && !settling && this.releasePane()) this.render();
    // Red goes back to now from under the open group menu too.
    if (this.groupOpen && action === 'red') this.groupOpen = false;

    if (this.groupOpen) {
      const groups = this.getGroupOptions();
      switch (action) {
        case 'up':
          if (this.groupFocusIdx > 0) {
            this.groupFocusIdx--;
            this.render();
          }
          break;
        case 'down':
          if (this.groupFocusIdx < groups.length - 1) {
            this.groupFocusIdx++;
            this.render();
          }
          break;
        case 'select':
          this.selectGroup(groups[this.groupFocusIdx]?.id ?? 'builtin:all');
          this.render();
          break;
        case 'back':
        case 'left':
          this.groupOpen = false;
          this.render();
          break;
        case 'yellow':
          this.openSearchInput();
          break;
      }
      return;
    }

    if (action === 'yellow') {
      this.openSearchInput();
      return;
    }

    if (action === 'green') {
      if (this.canToggleTranslation()) ProgramTranslation.toggle();
      return;
    }

    if (action === 'back' && this.searchInputFocused()) {
      this.focusCol = 'filters';
      this.filterFocus = 'search';
      this.container.querySelector<HTMLInputElement>('.epg-search-input')?.blur();
      this.render();
      return;
    }

    // Channel Up/Down pass through the search box; a programme hovered while
    // typing must not move unseen behind the caret.
    if ((action === 'channel_up' || action === 'channel_down') && this.searchInputFocused()) return;

    if (this.timelineLayout) {
      this.actTimeline(action);
      return;
    }

    const tabs = PlaylistService.playlistTabs;
    const showTabs = tabs.length > 1;
    const tabIds = ['', ...tabs.map(tab => tab.id)];
    const visibleChannels = this.getVisibleChannels();
    const selectedVisibleIdx = visibleChannels.findIndex(
      item => item.globalIndex === this.selectedChannelIdx,
    );
    if (this.focusCol === 'programmes' && this.programmesCache) {
      const channel = PlaylistService.channels[this.paneChannel()];
      const id = channel && EpgService.findChannelId(channel, true);
      if (!id || id !== this.programmesCache.epgId || EpgService.getProgrammes(id) !== this.programmesCache.source) {
        this.render();
        if (this.focusCol !== 'programmes') return;
      }
    }
    const progCount = this.getCurrentProgrammes().length;

    switch (action) {
      case 'up':
        if (this.focusCol === 'channels') {
          if (selectedVisibleIdx > 0) {
            this.moveChannel(visibleChannels[selectedVisibleIdx - 1].globalIndex);
          } else {
            this.focusCol = 'filters';
            this.filterFocus = 'group';
            this.render();
          }
        } else if (this.focusCol === 'filters' && showTabs) {
          this.playlistFocusIdx = Math.max(0, tabIds.indexOf(this.selectedPlaylist));
          this.focusCol = 'playlists';
          this.render();
        } else if (this.focusCol === 'filters' || this.focusCol === 'playlists') {
          this.onRevealTabBar?.(); // topmost row: hand focus to the docked tab bar
        } else if (this.focusCol === 'legend') {
          this.onRevealTabBar?.();
        } else if (this.focusCol === 'programmes') {
          if (this.focusProg > 0) {
            this.lightProgramme(this.focusProg - 1);
          } else {
            this.focusCol = 'dates';
            this.render();
          }
        } else if (this.focusCol === 'dates') {
          this.onRevealTabBar?.();
        }
        break;

      case 'down':
        if (this.focusCol === 'playlists') {
          this.focusCol = 'filters';
          this.filterFocus = 'group';
          this.render();
        } else if (this.focusCol === 'filters') {
          if (visibleChannels.length) this.focusCol = 'channels';
          this.render();
        } else if (this.focusCol === 'channels') {
          if (selectedVisibleIdx >= 0 && selectedVisibleIdx < visibleChannels.length - 1) {
            this.moveChannel(visibleChannels[selectedVisibleIdx + 1].globalIndex);
          }
        } else if ((this.focusCol === 'dates' || this.focusCol === 'legend') && progCount) {
          this.focusCol = 'programmes';
          this.focusProg = 0;
          this.render();
        } else if (this.focusCol === 'programmes') {
          if (this.focusProg < progCount - 1) {
            this.lightProgramme(this.focusProg + 1);
          }
        }
        break;

      case 'left':
        if (this.focusCol === 'playlists') {
          if (this.playlistFocusIdx > 0) {
            this.playlistFocusIdx--;
            this.render();
          }
        } else if (this.focusCol === 'filters') {
          if (this.filterFocus === 'search') {
            this.filterFocus = 'group';
            this.render();
          } else {
            this.openGroupMenu();
          }
        } else if (this.focusCol === 'channels') {
          this.openGroupMenu();
        } else if (this.focusCol === 'dates') {
          if (this.selectedDay > 0) {
            this.selectedDay--;
            this.focusProg = 0;
            this.render();
          }
        } else if (this.focusCol === 'legend') {
          this.focusCol = 'dates';
          this.render();
        } else if (this.focusCol === 'programmes') {
          this.focusCol = 'channels';
          this.render();
        }
        break;

      case 'right':
        if (this.focusCol === 'playlists') {
          if (this.playlistFocusIdx < tabIds.length - 1) {
            this.playlistFocusIdx++;
            this.render();
          }
        } else if (this.focusCol === 'filters') {
          if (this.filterFocus === 'group') {
            this.filterFocus = 'search';
            this.render();
          }
        } else if (this.focusCol === 'channels') {
          if (!progCount) break;
          this.focusCol = 'programmes';
          this.focusProg = 0;
          this.render();
        } else if (this.focusCol === 'dates') {
          const total = this.getDateOptions().length;
          if (this.selectedDay < total - 1) {
            this.selectedDay++;
            this.focusProg = 0;
            this.render();
          } else {
            this.focusCol = 'legend';
            this.render();
          }
        }
        break;

      case 'channel_up':
        if (this.focusCol === 'channels') {
          const next = Math.max(0, selectedVisibleIdx - 10);
          if (visibleChannels[next] && next !== selectedVisibleIdx) this.moveChannel(visibleChannels[next].globalIndex);
          break;
        } else if (this.focusCol === 'programmes') {
          this.lightProgramme(Math.max(0, this.focusProg - 10));
          break;
        }
        this.render();
        break;

      case 'channel_down':
        if (this.focusCol === 'channels') {
          const next = Math.min(visibleChannels.length - 1, selectedVisibleIdx + 10);
          if (visibleChannels[next] && next !== selectedVisibleIdx) this.moveChannel(visibleChannels[next].globalIndex);
          break;
        } else if (this.focusCol === 'programmes') {
          this.lightProgramme(Math.min(progCount - 1, this.focusProg + 10));
          break;
        }
        this.render();
        break;

      case 'select':
        if (this.focusCol === 'playlists') {
          this.selectPlaylist(tabIds[this.playlistFocusIdx] ?? '');
          this.render();
        } else if (this.focusCol === 'filters') {
          if (this.filterFocus === 'group') this.openGroupMenu();
          else this.openSearchInput();
        } else if (this.focusCol === 'channels') {
          if (this.selectedChannelIdx < 0) break;
          this.onChannelSelect(this.selectedChannelIdx, undefined, this.currentScope());
          // A PIN prompt keeps the Guide up; its pane must not stay on the last channel.
          if (heldPane && inShownView(this.container)) this.render();
        } else if (this.focusCol === 'programmes') {
          void this.activateFocusedProgramme();
        } else if (this.focusCol === 'dates') {
          if (!progCount) break;
          this.focusCol = 'programmes';
          this.focusProg = 0;
          this.render();
        } else if (this.focusCol === 'legend') {
          this.onManageReminders?.();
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
        if (programmes.length) this.focusCol = 'programmes';
        else if (this.focusCol === 'programmes') this.focusCol = 'dates';
        this.blurSearchInput();
        this.render(true);
        break;
      }
    }
  }
}
