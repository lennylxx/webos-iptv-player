import type {
  Action,
  NumberEvent,
  CatchupInfo,
  Channel,
  ChannelGroupId,
  ChannelScope,
  GuideLayout,
  LivePlaybackSnapshot,
  PlaylistTab,
  Programme,
} from '../types';
import { html, inShownView, raw, type Safe } from '../utils/dom';
import { channelExactStreamIdentity, channelKey, channelStreamIdentity, groupDisplayLabel, reminderChannelKey } from '../utils/channel';
import { playlistTabAfterReload } from '../utils/playlist';
import { PlaylistService } from '../services/playlist-service';
import { EpgService } from '../services/epg-service';
import { StorageService } from '../services/storage-service';
import { catchupProgramme, findCatchupProgress, sameReplay } from '../utils/catchup-progress';
import { ReminderService } from '../services/reminder-service';
import { XtreamArchiveService } from '../services/xtream-archive';
import { XtreamEpg } from '../services/xtream-epg';
import { coversGuideWindow } from '../utils/epg-supplement';
import { CatchupResumePrompt } from './catchup-resume-prompt';
import { showToast } from './toast';
import { rankByName } from '../utils/channel-search';
import { CONFIG } from '../config';
import { bellIcon, CHEVRON_LEFT_ICON, SEARCH_ICON } from './icons';
import { liveSource, ProgramTranslation } from './program-translation';
import { getLocale, t, type SupportedLocale } from '../i18n';
import { VirtualList, type VirtualRange } from '../utils/virtual-list';
import { VirtualScrollGuard } from '../utils/virtual-scroll';
import { WorkerListSearch } from '../workers/list-search-client';
import { isIndexRetryPending } from '../workers/index-retry';
import { createLogger } from '../utils/logger';
import { catchupNeedsId, hasCatchup } from '../utils/catchup-url';
import { canStartOver, startOverCatchup } from '../services/start-over';
import { previewPrograms, shownPrograms, updateReplayProgress } from './live-preview-markup';
import { Focus, Tier, type FocusScope, type Via } from '../navigation/focus-scope';
import { positionRowRing } from '../navigation/row-focus-band';
import { InputMode } from '../navigation/input-mode';
import { keyIndex, previewPlays, type GuideHost, type GuideLayoutView, type GuideState, type RingProgramme, type VisibleChannel } from './guide-layout';
import { CHANNEL_ROW_SIZE, ScheduleLayout } from './guide-schedule-layout';
import { TimelineLayout } from './guide-timeline-layout';

const log = createLogger('Guide');
// One empty list, so a pending search keeps the timeline's rows revision still.
const NO_CHANNELS: VisibleChannel[] = [];

// The controls both layouts show; a layout finds its own.
const KEY_SELECTORS: Record<string, string> = {
  'filter:group': '.epg-group-button',
  'filter:search': '.epg-search-wrap',
  legend: '.epg-reminder-entry',
  preview: '.epg-preview-slot',
};

// Only an Xtream account's archive answers "unavailable", as in Search: on
// its channels OK replays an aired programme or says so, never tunes live.
function archiveDecides(channel: Channel, prog: Programme): boolean {
  return !!channel.catchupAccountId && !!channel.catchupStreamId && hasCatchup(channel)
    && (!!prog.catchupId || !catchupNeedsId(channel));
}

type GroupOption = { id: ChannelGroupId; label: string; count: number };

const GROUP_ROW_SIZE = 44;
const VIRTUAL_OVERSCAN = 8;

export class Guide {
  private container: HTMLElement;
  private readonly state: GuideState = {
    focusCol: 'channels',
    filterFocus: 'group',
    selectedChannelIdx: 0,
    selectedPlaylist: '',
    playlistFocusIdx: 0,
    groupOpen: false,
    channelSearchPending: false,
    loadingChannels: false,
    previewShown: false,
    playing: null,
  };
  private readonly host: GuideHost;
  private readonly schedule: ScheduleLayout;
  private readonly timeline: TimelineLayout;
  private onChannelSelect: (index: number, catchup?: CatchupInfo, scope?: ChannelScope) => void;
  private onRevealTabBar?: () => void;
  private onManageReminders?: () => void;
  private onExpandPreview?: () => void;
  private renderedTabs: readonly PlaylistTab[] = [];
  private selectedGroup: ChannelGroupId = 'builtin:all';
  // Counts programs activated, so a start over waiting for its archive gives way to a later one.
  private activations = 0;
  private groupFocusIdx = 0;
  private searchQuery = '';
  private resumePrompt = new CatchupResumePrompt('prompt.guide');
  private archiveLoading = new Set<string>();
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
  // A single channel object can retain an entire live channel block.
  private coveredSelection: { key: string; stream: string; exact: string; group: string } | null = null;
  private visibleChannelGroup: ChannelGroupId = 'builtin:all';
  private visibleChannelPlaylist = '';
  private visibleChannelRevision = -1;
  private visibleChannels: VisibleChannel[] = [];
  private channelSearchResults: VisibleChannel[] | null = null;
  private channelSearchResultSource: VisibleChannel[] | null = null;
  private channelSearchResultQuery = '';
  private channelSearchGeneration = 0;
  private readonly channelSearch = new WorkerListSearch(
    'guide',
    'names',
    (item: VisibleChannel) => [item.channel.name],
  );
  private scrollFrame: number | null = null;
  private readonly scrollGuard = new VirtualScrollGuard();
  // State keeps the Guide's position; the scopes hold its key and own the
  // ring and its reveal. The group menu is pushed over the main one while open.
  readonly focusScope: FocusScope;
  private readonly groupScope: FocusScope;
  private groupScopePushed = false;
  private layout: GuideLayout = 'schedule';
  private get view(): GuideLayoutView { return this.layout === 'timeline' ? this.timeline : this.schedule; }
  private playingKey = '';
  // Owns the translations of what the window's channel airs.
  private readonly previewTexts = {};
  private reminderKeys: { revision: number; groups: number; keys: Set<string> } | null = null;

  constructor(
    container: HTMLElement,
    onChannelSelect: (index: number, catchup?: CatchupInfo, scope?: ChannelScope) => void,
    onRevealTabBar?: () => void,
    onManageReminders?: () => void,
    onExpandPreview?: () => void,
  ) {
    this.container = container;
    this.onChannelSelect = onChannelSelect;
    this.onRevealTabBar = onRevealTabBar;
    this.onManageReminders = onManageReminders;
    this.onExpandPreview = onExpandPreview;
    this.focusScope = Focus.register({
      id: 'view.guide',
      mode: () => this.layout,
      root: container,
      leaveFor: { up: 'tabbar' },
      defaultKey: () => this.focusKey(),
      positionRing: row => positionRowRing(row, CHANNEL_ROW_SIZE),
      resolve: (key) => this.resolveKey(key),
      has: (key) => this.schedule.hasRow(key),
      reveal: (key) => this.revealKey(key),
      // A caret left in the search box keeps the arrow keys from whatever owns them.
      onRelease: () => this.blurSearchInput(),
    });
    this.groupScope = Focus.register({
      id: 'guide.groups',
      root: () => this.container.querySelector<HTMLElement>('.epg-group-menu'),
      restrict: 'self-only',
      tier: Tier.overlay,
      when: () => this.state.groupOpen && inShownView(this.container),
      defaultKey: () => `group:${String(this.groupFocusIdx)}`,
      resolve: (key) => this.groupOption(keyIndex(key, 'group:')),
      has: (key) => {
        const index = keyIndex(key, 'group:');
        return index >= 0 && index < this.getGroupOptions().length;
      },
      reveal: (key) => {
        const index = keyIndex(key, 'group:');
        return this.revealRow(this.container.querySelector<HTMLElement>('.epg-group-options'),
          () => this.groupOption(index), this.groupVirtualizer, index, () => this.render());
      },
    });
    this.host = this.createHost();
    this.schedule = new ScheduleLayout(this.host);
    this.timeline = new TimelineLayout(this.host);
    ProgramTranslation.subscribe(() => {
      if (!inShownView(this.container)) return;
      this.view.translationsChanged();
      this.showPreviewTranslations();
    });
    this.bindEvents();
  }

  // What the two layouts ask of the Guide they share.
  private createHost(): GuideHost {
    return {
      container: this.container,
      state: this.state,
      scrollGuard: this.scrollGuard,
      layout: () => this.layout,
      focusScope: () => this.focusScope,
      promptVisible: () => this.resumePrompt.visible,
      visibleChannels: () => this.getVisibleChannels(),
      guideRange: () => this.guideRange(),
      render: (placeFocus) => this.render(placeFocus),
      paint: (via) => this.paint(via),
      syncFocus: () => this.syncFocus(),
      releasePane: () => this.schedule.releasePane(),
      revealRow: (list, find, virtualizer, index, settled) => this.revealRow(list, find, virtualizer, index, settled),
      searchInputFocused: () => this.searchInputFocused(),
      blurSearchInput: () => this.blurSearchInput(),
      openSearchInput: () => this.openSearchInput(),
      openGroupMenu: () => this.openGroupMenu(),
      selectPlaylist: (id) => this.selectPlaylist(id),
      revealTabBar: () => this.onRevealTabBar?.(),
      manageReminders: () => this.onManageReminders?.(),
      legend: () => this.legendMarkup(),
      expandPreview: () => this.onExpandPreview?.(),
      isPlaying: (channel) => this.isPlaying(channel),
      isReplaying: (channel, programme) => this.isReplaying(channel, programme),
      playChannelLive: () => this.playChannelLive(),
      activateFocusedProgramme: () => this.activateFocusedProgramme(),
      hasReminder: (channel, startMs) => this.hasReminder(channel, startMs),
      programmeOkLabel: (channel, programme) => this.programmeOkLabel(channel, programme),
      canToggleTranslation: () => this.canToggleTranslation(),
      loadArchiveAvailability: (channel) => this.loadArchiveAvailability(channel),
    };
  }

  // While a load has shown nothing yet, the empty guide says so.
  setLoading(loading: boolean): void {
    this.state.loadingChannels = loading;
  }

  private currentScope(): ChannelScope {
    return { group: this.selectedGroup, playlist: this.state.selectedPlaylist || undefined };
  }

  /** Called on a full reload, which may bring another display timezone: both
   *  layouts open on the present again. */
  resetDay(): void {
    this.schedule.resetDay();
    this.timeline.reset();
  }

  /** Selects the same channel again in a list that replaced `previous`, by
   *  default the one the guide last showed. */
  restoreChannelAfterReload(previous: readonly Channel[] | null = this.visibleChannelRoot): void {
    const saved = this.coveredSelection;
    if (saved) {
      this.state.selectedChannelIdx = PlaylistService.resolveChannelKey(
        saved.key, saved.stream, ch => ch.group === saved.group, saved.exact,
      )?.channelIndex ?? -1;
      return;
    }
    if (!previous || this.visibleChannelRoot !== previous) return;
    // Settle a pending D-pad move on the selected channel, not the old pane.
    this.schedule.releasePane();
    const selected = previous[this.state.selectedChannelIdx];
    if (selected) this.state.selectedChannelIdx = PlaylistService.indexAfterReload(selected);
  }

  focusChannel(channelIndex: number): void {
    this.coveredSelection = null;
    this.schedule.releasePane();
    const visible = this.getVisibleChannels();
    this.state.selectedChannelIdx = visible.some(item => item.globalIndex === channelIndex)
      ? channelIndex
      : visible[0]?.globalIndex ?? -1;
    this.state.focusCol = 'channels';
    this.schedule.resetProgramme();
    this.state.groupOpen = false;
    this.timeline.reset();
    this.syncGroupScope();
  }

  /** Back from the full screen: the guide as it was, unless the channel was changed there. */
  followChannel(channelIndex: number): void {
    const channel = PlaylistService.channels[channelIndex];
    if (!channel || channelExactStreamIdentity(channel) === this.playingKey) return;
    // A URL refresh can rotate the token without changing channels.
    if (this.state.playing && PlaylistService.indexAfterReload(this.state.playing.channel) === channelIndex) return;
    if (this.state.selectedPlaylist && !channel.playlistIds.includes(this.state.selectedPlaylist)) {
      this.state.selectedPlaylist = '';
    }
    if (this.selectedGroup !== 'builtin:all'
        && !PlaylistService.getByGroup(this.selectedGroup, this.state.selectedPlaylist || undefined).includes(channel)) {
      this.selectedGroup = 'builtin:all';
    }
    if (this.searchQuery.trim() && !rankByName([channel], this.searchQuery.trim()).length) {
      this.searchQuery = '';
      const input = this.container.querySelector<HTMLInputElement>('.epg-search-input');
      if (input) input.value = '';
      this.channelSearchGeneration++;
      this.channelSearchResults = null;
      this.channelSearchResultSource = null;
      this.channelSearchResultQuery = '';
      this.channelSearch.release();
      this.state.channelSearchPending = false;
    }
    this.focusChannel(channelIndex);
    // A widened filter rebuilds its search asynchronously.
    if (this.state.channelSearchPending) this.state.selectedChannelIdx = channelIndex;
  }

  programmesChanged(): void {
    this.timeline.marksChanged();
    this.render();
  }

  /** Where the picture goes; null while the guide has no window. */
  get previewSlot(): HTMLElement | null {
    return this.state.previewShown ? this.container.querySelector<HTMLElement>('.epg-preview-slot') : null;
  }

  /** What the window plays, or null for nothing. */
  showPreview(playing: LivePlaybackSnapshot | null): void {
    const key = playing ? channelExactStreamIdentity(playing.channel) : '';
    const previous = this.state.playing?.catchup;
    const resized = this.layout === 'schedule' && !!this.state.playing !== !!playing;
    const changed = key !== this.playingKey || !sameReplay(previous?.info, playing?.catchup?.info);
    this.state.playing = playing;
    this.playingKey = key;
    if (changed) this.timeline.marksChanged();
    if (!this.state.previewShown || !inShownView(this.container)) return;
    if (resized || (!playing && this.state.focusCol === 'preview') || (changed && (previous || playing?.catchup))) {
      this.render(resized && this.state.focusCol === 'programmes');
      return;
    }
    this.view.paintPreview();
    this.showPreviewTranslations();
    if (changed) this.view.playingChanged();
  }

  private isPlaying(channel: Channel | undefined): boolean {
    return this.state.previewShown && !this.state.playing?.catchup && !!channel && !!this.playingKey
      && channelExactStreamIdentity(channel) === this.playingKey;
  }

  private isReplaying(channel: Channel, programme: Programme): boolean {
    const info = this.state.playing?.catchup?.info;
    return this.state.previewShown && !!info && info.start === Math.floor(programme.start.getTime() / 1000)
      && channelExactStreamIdentity(channel) === this.playingKey
      && sameReplay(info, { start: info.start, title: programme.title, catchupId: programme.catchupId });
  }

  updateReplayProgress(position: number, duration: number): void {
    const replay = this.state.playing?.catchup;
    if (replay) updateReplayProgress(this.container, replay, position, duration);
  }

  private showPreviewTranslations(): void {
    const { playing } = this.state;
    if (!this.state.previewShown || !playing || !inShownView(this.container)) {
      ProgramTranslation.release(this.previewTexts);
      return;
    }
    if (!ProgramTranslation.active) return;
    const source = liveSource(playing.channel);
    ProgramTranslation.show(this.previewTexts,
      shownPrograms(this.container, previewPrograms(playing)).map(text => ({ source, text })));
  }

  focusReminderEntry(): void {
    this.state.focusCol = 'legend';
    this.render();
  }

  /** Whether the catch-up resume prompt is currently visible. */
  get isPromptVisible(): boolean {
    return this.resumePrompt.visible;
  }

  get isFilterOpen(): boolean {
    return this.state.groupOpen || this.searchInputFocused();
  }

  /** Dismiss the catch-up resume prompt if it is open. */
  dismissPrompt(): void {
    if (this.resumePrompt.visible) this.resumePrompt.hide();
  }

  deactivateFilters(): void {
    this.schedule.releasePane();
    this.timeline.cancelArchiveLoad();
    this.state.groupOpen = false;
    this.syncGroupScope();
    this.channelSearchGeneration++;
    this.channelSearch.release();
    this.state.channelSearchPending = false;
    this.container.querySelector<HTMLInputElement>('.epg-search-input')?.blur();
  }

  private guideRange(): { min: number; max: number } | null {
    const range = EpgService.getProgrammeStartRange();
    const channel = PlaylistService.channels[this.schedule.paneChannel()];
    if (!channel?.liveStreamId && !channel?.catchupStreamId) return range;
    const id = EpgService.findChannelId(channel, true);
    const rows = id ? EpgService.getProgrammes(id) : null;
    if (!rows?.length) return range;
    const min = rows[0].start.getTime();
    const max = rows[rows.length - 1].start.getTime();
    return range ? { min: Math.min(range.min, min), max: Math.max(range.max, max) } : { min, max };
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
    this.timeline.releaseRows();
  }

  private getVisibleChannels(): VisibleChannel[] {
    const scopeChanged = this.visibleChannelRoot !== PlaylistService.channels
      || this.visibleChannelGroup !== this.selectedGroup
      || this.visibleChannelPlaylist !== this.state.selectedPlaylist
      || this.visibleChannelRevision !== PlaylistService.groupsRevision;
    if (scopeChanged) {
      const source = PlaylistService.getByGroup(
        this.selectedGroup,
        this.state.selectedPlaylist || undefined,
      );
      this.visibleChannelRoot = PlaylistService.channels;
      this.visibleChannelGroup = this.selectedGroup;
      this.visibleChannelPlaylist = this.state.selectedPlaylist;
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
        this.state.channelSearchPending = true;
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
          'owner=guide',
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
    this.state.channelSearchPending = false;
    // The empty pending list lost its scroll range. Reveal the retained row
    // only if the user is still browsing channels when results arrive.
    this.render(this.state.focusCol === 'channels');
  }

  private getGroupOptions(): GroupOption[] {
    const playlist = this.state.selectedPlaylist || undefined;
    if (this.groupOptionsChannels === PlaylistService.channels
        && this.groupOptionsPlaylist === this.state.selectedPlaylist
        && this.groupOptionsRevision === PlaylistService.groupsRevision
        && this.groupOptionsLocale === getLocale()) {
      return this.groupOptions;
    }
    const groups = PlaylistService.getGroupsForPlaylist(playlist);
    this.groupOptionsChannels = PlaylistService.channels;
    this.groupOptionsPlaylist = this.state.selectedPlaylist;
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
    this.schedule.releasePane();
    this.state.selectedPlaylist = id;
    this.selectedGroup = 'builtin:all';
    this.state.groupOpen = false;
    const visible = this.getVisibleChannels();
    this.state.selectedChannelIdx = visible[0]?.globalIndex ?? -1;
    this.schedule.resetProgramme();
  }

  private selectGroup(id: ChannelGroupId): void {
    this.schedule.releasePane();
    this.selectedGroup = id;
    this.state.groupOpen = false;
    const visible = this.getVisibleChannels();
    this.state.selectedChannelIdx = visible[0]?.globalIndex ?? -1;
    this.schedule.resetProgramme();
  }

  private openGroupMenu(): void {
    const groups = this.getGroupOptions();
    const favorites = groups.find(group => group.id === 'builtin:favorites');
    if (favorites) {
      favorites.count = PlaylistService.getGroupCount(
        'builtin:favorites',
        this.state.selectedPlaylist || undefined,
      );
    }
    this.groupFocusIdx = Math.max(0, groups.findIndex(group => group.id === this.selectedGroup));
    this.groupVirtualizer.centerOn(this.groupFocusIdx, 400);
    this.state.groupOpen = true;
    this.state.focusCol = 'filters';
    this.state.filterFocus = 'group';
    this.render();
  }

  private openSearchInput(): void {
    this.state.groupOpen = false;
    this.state.focusCol = 'filters';
    this.state.filterFocus = 'search';
    this.render();
    const input = this.container.querySelector<HTMLInputElement>('.epg-search-input');
    input?.focus();
    input?.setSelectionRange(input.value.length, input.value.length);
  }

  // Each way out of the search box sets where the ring lands before the caret
  // goes, so the focusout paint never reveals a programme hovered meanwhile.
  private exitSearchToChannels(): void {
    const visible = this.getVisibleChannels();
    this.state.focusCol = visible.length ? 'channels' : 'filters';
    // The timeline lands on the first match, at the program airing at its anchor.
    if (visible.length && (this.state.selectedChannelIdx < 0 || this.layout === 'timeline')) {
      this.state.selectedChannelIdx = visible[0].globalIndex;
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
    if (this.coveredSelection && inShownView(this.container)) this.coveredSelection = null;
    const tabs = PlaylistService.playlistTabs;
    if (this.state.selectedPlaylist && !tabs.some(tab => tab.id === this.state.selectedPlaylist)) {
      this.state.selectedPlaylist = '';
    }
    const showTabs = tabs.length > 1;
    if (this.state.focusCol === 'playlists' && tabs !== this.renderedTabs) {
      this.state.playlistFocusIdx = playlistTabAfterReload(this.renderedTabs, tabs, this.state.playlistFocusIdx, this.state.selectedPlaylist);
    }
    this.renderedTabs = tabs;
    const tabIds = ['', ...tabs.map(tab => tab.id)];
    this.state.playlistFocusIdx = Math.max(0, Math.min(this.state.playlistFocusIdx, tabIds.length - 1));
    const browsedGroup = this.state.groupOpen ? this.groupOptions[this.groupFocusIdx]?.id : undefined;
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
    this.state.previewShown = StorageService.getLivePreview();
    if (this.state.focusCol === 'preview' && !previewPlays(this.state)) {
      this.state.focusCol = this.layout === 'timeline' ? 'timeline' : 'channels';
    }
    const visibleChannels = this.getVisibleChannels();
    // A pending search has no rows yet, not necessarily no matching channel.
    if (!this.state.channelSearchPending && !visibleChannels.some(item => item.globalIndex === this.state.selectedChannelIdx)) {
      this.schedule.releasePane();
      this.state.selectedChannelIdx = visibleChannels[0]?.globalIndex ?? -1;
      this.schedule.resetProgramme();
    }
    if (!showTabs && this.state.focusCol === 'playlists') this.state.focusCol = 'filters';
    (this.layout === 'timeline' ? this.schedule : this.timeline).release();

    const groupList = (): HTMLElement | null => this.container.querySelector<HTMLElement>('.epg-group-options');
    const previousGroupList = groupList();
    if (previousGroupList) this.groupVirtualizer.setScrollOffset(previousGroupList.scrollTop);
    const groupViewport = previousGroupList?.clientHeight || 400;
    if (this.state.groupOpen && placeFocus) this.groupVirtualizer.ensureVisible(this.groupFocusIdx, groupViewport);
    const groupRange = this.groupVirtualizer.getRange(groups.length, groupViewport);
    this.view.render({
      placeFocus,
      playlistTabs: showTabs ? this.playlistTabsMarkup(tabs) : '',
      groupControl: this.groupControlMarkup(groups, groupRange),
      searchBox: this.searchBoxMarkup(),
      syncGroupList: () => {
        const list = groupList();
        if (previousGroupList && list) this.scrollGuard.syncOffset(list, 'vertical', this.groupVirtualizer.scrollOffset);
      },
    });
    this.showPreviewTranslations();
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

  private playChannelLive(): void {
    if (this.state.selectedChannelIdx < 0) return;
    this.onChannelSelect(this.state.selectedChannelIdx, undefined, this.currentScope());
  }

  private playlistTabsMarkup(tabs: typeof PlaylistService.playlistTabs): Safe {
    return html`
              <div class="playlist-tabs epg-playlist-tabs" id="epg-playlists" data-edge-scroll>
                <div class="playlist-tab ${!this.state.selectedPlaylist ? 'active' : ''}"
                     data-key="epg-tab:"
                     data-playlist="" data-playlist-index="0" data-hover-target>${t('common.all')}</div>
                ${tabs.map((tab, i) => html`
                  <div class="playlist-tab ${tab.id === this.state.selectedPlaylist ? 'active' : ''}"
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
                        aria-expanded="${this.state.groupOpen ? 'true' : 'false'}">
                  <span class="epg-group-button-prefix">${t('common.groups')}:</span>
                  <span class="epg-group-button-label">${
                    groups.find(group => group.id === this.selectedGroup)?.label ?? t('common.all')
                  }</span>
                  <span class="epg-group-button-arrow">${raw(CHEVRON_LEFT_ICON)}</span>
                </button>
                ${this.state.groupOpen ? html`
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
                       data-search-pending="${this.state.channelSearchPending ? 'true' : 'false'}"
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
      if (this.schedule.settlePane(target)) return;
      if (target.closest('[data-epg-reminders]')) {
        this.state.groupOpen = false;
        this.syncGroupScope();
        this.state.focusCol = 'legend';
        this.onManageReminders?.();
        return;
      }
      if (!this.state.groupOpen && target.closest('.epg-preview-slot')) {
        if (this.state.playing) this.onExpandPreview?.();
        return;
      }
      const groupToggle = target.closest('[data-epg-group-toggle]');
      if (groupToggle) {
        if (this.state.groupOpen) {
          this.state.groupOpen = false;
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
        this.state.focusCol = 'filters';
        this.state.filterFocus = 'group';
        this.render();
        return;
      }
      const playlistItem = target.closest<HTMLElement>('#epg-playlists [data-playlist]');
      if (playlistItem) {
        this.state.groupOpen = false;
        this.state.playlistFocusIdx = parseInt(playlistItem.dataset.playlistIndex!, 10);
        this.selectPlaylist(playlistItem.dataset.playlist!);
        this.state.focusCol = 'playlists';
        this.render();
        return;
      }
      if (this.view.click(e, target)) return;
      if (this.state.groupOpen) {
        this.state.groupOpen = false;
        this.render();
      }
    });

    // The pointer lights a group option where it rests; the layout answers
    // for the rest. The open group menu is a modal scope, so no hover behind
    // it arrives here.
    this.container.addEventListener('nav:hover', (e: Event) => {
      const target = e.target as HTMLElement;
      if (this.schedule.settlePane(target)) return;
      const groupItem = target.closest<HTMLElement>('[data-epg-group]');
      if (groupItem) {
        this.groupFocusIdx = parseInt(groupItem.dataset.groupIndex!, 10);
        this.paint('pointer');
        return;
      }
      this.view.hover(target);
    });

    this.timeline.bindEvents();

    this.container.addEventListener('input', (e: Event) => {
      const input = e.target as HTMLInputElement;
      if (!input.classList.contains('epg-search-input')) return;
      this.searchQuery = input.value;
      const generation = ++this.channelSearchGeneration;
      this.channelSearchResults = null;
      this.channelSearchResultSource = null;
      this.channelSearchResultQuery = '';
      this.state.channelSearchPending = !!this.searchQuery.trim();
      this.state.focusCol = 'filters';
      this.state.filterFocus = 'search';
      this.state.groupOpen = false;
      this.render();
      if (this.searchQuery.trim()) void this.updateChannelSearch(generation);
    });

    this.container.addEventListener('focusin', (e: FocusEvent) => {
      if (!(e.target as HTMLElement).classList.contains('epg-search-input')) return;
      const menuWasOpen = this.state.groupOpen;
      this.state.groupOpen = false;
      this.state.focusCol = 'filters';
      this.state.filterFocus = 'search';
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
        this.state.focusCol = 'filters';
        (input as HTMLInputElement).blur();
        this.render();
        this.paint('key');
      }
    });

    this.container.addEventListener('scroll', (e: Event) => {
      const target = e.target as HTMLElement;
      const offset = this.scrollGuard.readUserOffset(target, 'vertical');
      if (offset === null) return;
      if (target.classList.contains('epg-group-options')) this.groupVirtualizer.setScrollOffset(offset);
      else if (!this.schedule.scrolled(target, offset)) return;
      if (this.scrollFrame !== null) return;
      this.scrollFrame = requestAnimationFrame(() => {
        this.scrollFrame = null;
        this.render();
      });
    }, true);
  }

  // While the search box has the caret the ring stays on it; a programme
  // hovered meanwhile is only noted, and gets the ring when the caret leaves.
  private focusKey(): string | null {
    if (this.searchInputFocused()) return 'filter:search';
    switch (this.state.focusCol) {
      case 'playlists': return `tab:${String(this.state.playlistFocusIdx)}`;
      case 'filters': return `filter:${this.state.filterFocus}`;
      case 'legend': return 'legend';
      case 'preview': return 'preview';
      case 'timeline': return this.timeline.key();
      default: return this.schedule.key();
    }
  }

  private resolveKey(key: string): HTMLElement | null {
    const tab = keyIndex(key, 'tab:');
    const selector = tab >= 0 ? `#epg-playlists [data-playlist-index="${String(tab)}"]` : KEY_SELECTORS[key];
    return selector ? this.container.querySelector<HTMLElement>(selector) : this.view.resolve(key);
  }

  private revealKey(key: string): boolean | null {
    return this.view.reveal(key);
  }

  private groupOption(index: number): HTMLElement | null {
    return this.container.querySelector<HTMLElement>(
      `.epg-group-menu [data-group-index="${String(index)}"]`,
    );
  }

  // Brings a virtual row wholly into its list: renders it first when it lies
  // outside the rendered window, then scrolls by what the DOM shows, since
  // programme rows are only estimated until measured. `settled` then fills in
  // what the scroll uncovered.
  private revealRow(
    list: HTMLElement | null,
    find: () => HTMLElement | null,
    virtualizer: VirtualList,
    index: number,
    settled: (list: HTMLElement) => void,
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
    settled(list);
    return true;
  }

  private syncGroupScope(): void {
    if (this.state.groupOpen === this.groupScopePushed) return;
    this.groupScopePushed = this.state.groupOpen;
    if (this.state.groupOpen) Focus.push(this.groupScope);
    else Focus.pop(this.groupScope);
  }

  // Follows the state a render settled on; the next pass paints it.
  private syncFocus(): void {
    this.syncGroupScope();
    if (this.state.groupOpen) this.groupScope.track(`group:${String(this.groupFocusIdx)}`);
    this.focusScope.track(this.focusKey());
  }

  // Requests the ring where the state rests, now: a key may reveal it even
  // when it moved nothing, such as Down on the last programme. A scope that
  // does not own the keys only follows the state, so no reveal waits in it.
  private paint(via: Via): void {
    const scope = this.state.groupOpen ? this.groupScope : this.focusScope;
    const key = this.state.groupOpen ? `group:${String(this.groupFocusIdx)}` : this.focusKey();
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
      if (EpgService.updating || this.state.loadingChannels) return;
      const id = EpgService.findChannelId(channel);
      const now = Date.now();
      const { from, to } = this.view.archiveWindow();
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
      this.timeline.marksChanged();
      this.view.archiveLoaded(channel);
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
    return this.view.focusedProgramme();
  }

  private async activateFocusedProgramme(): Promise<void> {
    const prog = this.focusedProgramme();
    if (!prog) return;
    const activation = ++this.activations;
    if (prog.start.getTime() > Date.now()) { this.toggleReminder(); return; }

    const channelIndex = this.state.selectedChannelIdx;
    const focusCol = this.state.focusCol;
    const channel = PlaylistService.channels[channelIndex];
    if (channel && this.isReplaying(channel, prog)) {
      this.onExpandPreview?.();
      return;
    }
    const isPast = prog.stop.getTime() <= Date.now();
    const startMs = prog.start.getTime();
    // A program on air its archive can start over asks which. An Xtream
    // account's archive loads meanwhile, and Start over and Resume wait for it.
    // OK on the channel in the window fills the screen, whose bar starts over too.
    if (!isPast && channel && !this.isPlaying(channel) && canStartOver(channel, prog)) {
      const chKey = channelKey(channel);
      const loaded: Promise<unknown> = archiveDecides(channel, prog)
        ? XtreamArchiveService.load(channel).catch(() => null)
        : Promise.resolve();
      const fromArchive = (resumeSecs?: number) => {
        void loaded.then(() => {
          // A wait for the archive gives way to anything picked, or browsed to, since.
          if (this.activations !== activation || PlaylistService.channels[channelIndex] !== channel
              || !inShownView(this.container) || this.state.selectedChannelIdx !== channelIndex
              || this.state.focusCol !== focusCol || this.focusedProgramme()?.start.getTime() !== startMs) return;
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
      this.timeline.marksChanged();
      this.render();
      // A key pressed during the wait moved on; OK no longer means this program.
      if (this.state.selectedChannelIdx !== channelIndex || this.state.focusCol !== focusCol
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
          onCancel: () => { /* leave the guide unchanged */ },
        });
        return;
      }
      // Completed or untouched — play from start (no prompt)
    }
    this.playProgramme(channelIndex, prog);
  }

  private toggleReminder(): void {
    const prog = this.focusedProgramme();
    const channel = PlaylistService.channels[this.state.selectedChannelIdx];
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

  handleAction(action: Action, _event?: NumberEvent): void {
    if (this.resumePrompt.visible) {
      this.resumePrompt.handleAction(action);
      return;
    }
    this.act(action);
    if (!this.resumePrompt.visible) this.paint('key');
    this.view.afterKey();
  }

  // The program the ring rests on, when the keys rest on one.
  private ringProgramme(): RingProgramme {
    const none = { channel: undefined, programme: null };
    // A Guide re-rendered while hidden has no ring a viewer reads.
    if (this.state.groupOpen || this.searchInputFocused() || !inShownView(this.container)) return none;
    return this.view.ringProgramme() ?? none;
  }

  // Green turns translation on for a program it can send, and off anywhere.
  // The legend and the details show Green's key exactly where Green acts.
  private canToggleTranslation(): boolean {
    if (this.state.groupOpen || this.searchInputFocused()) return false;
    if (!this.view.takesTranslateKey()) return false;
    if (ProgramTranslation.active) return true;
    const ring = this.ringProgramme();
    return ProgramTranslation.translatable(liveSource(ring.channel), ring.programme);
  }

  leaveView(): void {
    // More than one reload can occur while the player covers the Guide.
    const selected = this.visibleChannelRoot?.[this.state.selectedChannelIdx];
    if (selected && this.state.previewShown && !this.coveredSelection && inShownView(this.container)) {
      this.coveredSelection = {
        key: channelKey(selected), stream: channelStreamIdentity(selected),
        exact: channelExactStreamIdentity(selected), group: selected.group,
      };
    }
    this.schedule.leaveView();
    this.timeline.leaveView();
    ProgramTranslation.release(this.previewTexts);
  }

  // An archive still loading counts as holding the programme, as OK does.
  private programmeOkLabel(channel: Channel, prog: Programme): string | null {
    if (this.isReplaying(channel, prog)) return t('preview.fullScreen');
    const now = Date.now();
    const start = prog.start.getTime();
    if (start > now) return t(this.hasReminder(channel, start) ? 'epg.removeReminder' : 'search.setReminder');
    if (prog.stop.getTime() > now) return t(this.isPlaying(channel) ? 'preview.fullScreen' : 'reminder.watchNow');
    if (XtreamArchiveService.isAvailable(channel, start, now, prog.catchupId)) return t('epg.playCatchup');
    return archiveDecides(channel, prog) ? null : t(this.isPlaying(channel) ? 'preview.fullScreen' : 'epg.watchLive');
  }

  private updateHints(): void {
    this.view.updateHints();
  }

  private act(action: Action): void {
    this.view.beforeKey(action);
    // Red goes back to now from under the open group menu too.
    if (this.state.groupOpen && action === 'red') this.state.groupOpen = false;

    if (this.state.groupOpen) {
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
          this.state.groupOpen = false;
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
      this.state.focusCol = 'filters';
      this.state.filterFocus = 'search';
      this.container.querySelector<HTMLInputElement>('.epg-search-input')?.blur();
      this.render();
      return;
    }

    // Channel Up/Down pass through the search box; a programme hovered while
    // typing must not move unseen behind the caret.
    if ((action === 'channel_up' || action === 'channel_down') && this.searchInputFocused()) return;

    this.view.act(action);
  }
}
