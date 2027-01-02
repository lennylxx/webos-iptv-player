import './polyfills';
import './engine-quirks';
import { CONFIG } from './config';
import { KeyHandler } from './navigation/key-handler';
import { PlaylistService } from './services/playlist-service';
import { EpgService } from './services/epg-service';
import { XtreamEpg } from './services/xtream-epg';
import { EpgRefresher } from './services/epg-refresher';
import { PlaylistRefresher } from './services/playlist-refresher';
import { ProgramGenres } from './services/program-genres';
import { ChannelHealthService } from './services/channel-health';
import { StorageService } from './services/storage-service';
import {
  clearAllCachedData,
  clearCachedCatalog,
  clearCachedPlaylist,
  flushCacheWrites,
} from './services/idb-cache';
import { SetupClient } from './services/setup-client';
import { CompanionClient } from './services/companion/companion-client';
import { COMPANION_ASK_FEATURE } from './services/companion/companion-intent';
import { LlmService } from './services/llm/llm-service';
import type { CompanionSection, NavSection } from '../shared/companion';
import { SearchIndexPrewarmer } from './services/search-index-store';
import { CATALOG_STORE, EPG_STORE } from './services/idb-schema';
import type { SearchPrewarmSource } from './workers/tasks';
import { serviceBase } from './services/service-http';
import { ChannelList } from './components/channel-list';
import { Player } from './components/player';
import { LivePreview } from './components/live-preview';
import { Guide } from './components/guide';
import { Settings, type SaveAction } from './components/settings';
import { Sidebar } from './components/sidebar';
import { PlayerMenu } from './components/player-menu';
import { TabBar, type Section, sectionForView, syncTabBarOverArt } from './components/tab-bar';
import { Movies } from './components/movies';
import { Series } from './components/series';
import { Search } from './components/search';
import { SearchHistoryDropdown } from './components/search-history-dropdown';
import { showToast } from './components/toast';
import { showNumberEntry, hideNumberEntry } from './components/number-entry';
import { ReminderService } from './services/reminder-service';
import { BundledServiceLifecycle } from './services/bundled-service-lifecycle';
import { ReminderPrompt } from './components/reminder-prompt';
import { ReminderManager } from './components/reminder-manager';
import { ParentalControls } from './components/parental-controls';
import { ParentalPinPrompt } from './components/parental-pin-prompt';
import {
  liveParentalRequest,
  ParentalControlService,
  vodParentalRequest,
} from './services/parental-control';
import { setDisplayTz } from './utils/time';
import { initTheme, applyTheme, applyOverlayStyle, applyTextSize } from './services/theme-service';
import { applyAnimationMode } from './services/motion-service';
import { favoriteKey } from './utils/channel';
import { toggleChannelFavorite } from './services/channel-favorites';
import { isEnabledXtreamAccount, isSourceEnabled, playlistLoadFraction, selectedXtreamAccount } from './utils/playlist';
import { truncate } from './utils/text';
import { $, show, hide } from './utils/dom';
import { createLogger, installGlobalErrorHandlers, logEnvironment } from './utils/logger';
import { FocusRing } from './navigation/focus-ring';
import { Focus, type FocusScope } from './navigation/focus-scope';
import type {
  Action,
  NumberEvent,
  CatchupInfo,
  Channel,
  ChannelScope,
  EpgSource,
  PlaylistEntry,
  SeriesItem,
  VodItem,
} from './types';
import { getLocale, initLocale, resolveLocale, setLocale, t, tp } from './i18n';

const log = createLogger('App');

type ViewName = 'channels' | 'player' | 'epg' | 'settings' | 'parental-controls' | 'reminders'
  | 'movies' | 'series' | 'search';

class App {
  private views!: Record<ViewName, HTMLElement>;
  private viewStack: ViewName[] = ['channels'];
  private backPressTime = 0;
  private viewBeforeSearch: ViewName | null = null;
  // Locks changed under a view that hid these; they catch up when shown again.
  private liveLocksStale = false;
  private catalogLocksStale = false;
  // Catalog views a search result deep-linked into a detail; restored on the
  // way back to the view Search opened over.
  private readonly searchDetailViews = new Set<'movies' | 'series'>();
  private channelList!: ChannelList;
  private player!: Player;
  private livePreview!: LivePreview;
  private guide!: Guide;
  private settings!: Settings;
  private parentalControls!: ParentalControls;
  private parentalPinPrompt = new ParentalPinPrompt();
  private sidebar!: Sidebar;
  private menu!: PlayerMenu;
  private reminderPrompt = new ReminderPrompt();
  // When the program the reminder prompt offers ends.
  private reminderPromptEnds = 0;
  private reminderManager!: ReminderManager;
  private reminderManagerOrigin: 'settings' | 'epg' = 'settings';
  private tabBar!: TabBar;
  private search!: Search;
  private historyDropdown!: SearchHistoryDropdown;
  private movies!: Movies;
  private series!: Series;
  private companion: CompanionClient | null = null;
  private lastSearchQuery = '';
  private enterChannelsAfterUploadSync = false;
  private uploadRetryGeneration = 0;
  private deviceSetupSync = Promise.resolve();
  private readonly bundledService = new BundledServiceLifecycle({
    onBackground: () => { void this.flushUserData('background'); },
    onStop: () => this.companion?.stop(),
    onReady: () => this.syncAfterServiceStart(),
    onSetupChanged: () => { void this.queueDeviceSetupSync(); },
    onCompanionRequest: () => { void this.companion?.processRequests(); },
    onUploadsChanged: () => { void this.syncUploads(true); },
  });
  private readonly playlistRefresher = new PlaylistRefresher({
    loadGeneration: () => this.loadGeneration,
    loading: () => this.loadingData,
    sourceIds: () => this.loadedSourceIds(),
    apply: superseded => this.applyPlaylistRefresh(superseded),
  });
  private loadSources = '';
  // The load confirmation toast owns the screen until loadData() settles.
  private loadingData = false;
  // A newer loadData() supersedes an older one still running.
  private loadGeneration = 0;
  private userActions = 0;
  private guideTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly epgRefresher = new EpgRefresher(
    () => this.epgSources(),
    () => this.refreshEpgDependentViews(),
  );
  private readonly searchPrewarm = new SearchIndexPrewarmer(
    () => this.searchPrewarmSources(),
    () => this.searchPrewarmBlocked(),
  );

  async init(): Promise<void> {
    const done = log.time('init');
    log.info('Initializing app');
    await StorageService.init();
    StorageService.setMigratedReminderHandler(removed => ReminderService.migrated(removed));
    StorageService.setLiveRecordLookup(PlaylistService);
    ParentalControlService.reload();
    // The phone shows the recent and favorite channels as soon as they change.
    StorageService.setChannelListsChangedHandler(() => this.companion?.notify());
    StorageService.setPlaylistsReplacedHandler((previous, next) => {
      XtreamEpg.clear();
      this.livePreview?.onSourcesChanged(previous, next);
      ParentalControlService.reviewChangedSources(previous, next);
    });
    ParentalControlService.setChallengeHandler(request =>
      this.parentalPinPrompt.showChallenge(request));
    StorageService.setWriteFailureHandler(() => showToast(t('app.saveFailed')));
    this.searchPrewarm.watchSourceWrites();
    initLocale(StorageService.getLocalePreference());
    applyAnimationMode(StorageService.getAnimationMode());
    initTheme();
    this.views = {
      channels: $('#view-channels')!,
      player: $('#view-player')!,
      epg: $('#view-epg')!,
      settings: $('#view-settings')!,
      'parental-controls': $('#view-parental-controls')!,
      reminders: $('#view-reminders')!,
      movies: $('#view-movies')!,
      series: $('#view-series')!,
      search: $('#view-search')!,
    };

    this.channelList = new ChannelList(
      $('#channel-browser')!,
      {
        onChannelSelect: (idx, catchup, scope, mode) =>
          this.livePreview.selectChannel(idx, catchup, scope, mode),
        onChannelsChanged: () => {
          this.player.syncCurrentIndex();
          ProgramGenres.scopeChanged();
          this.epgRefresher.reloadForChannels();
        },
        onEpgMappingChanged: () => this.epgRefresher.reloadForChannels(),
        onEpgOffsetChanged: () => {
          void this.search.refreshPrograms();
        },
        onEnterPreview: () => this.livePreview?.focusControls() ?? false,
        authorizeEdit: proceed =>
          this.authorizeLiveEditing(t('settings.editChannelList'), proceed),
        onListFocus: () => this.livePreview?.leaveControls(false),
        onGuideFocus: () => this.scheduleLiveGuide(),
        getPreviewHintState: () => this.livePreview?.hintState() ?? 'off',
        onEnterManagement: () => this.livePreview?.close(),
      },
    );
    this.player = new Player(this.views.player, () => {
      this.channelList.render();
      this.showView('channels');
    }, (idx, catchup) => {
      this.channelList.setPlaying(idx, catchup);
      this.scheduleLiveGuide();
      if (this.livePreview?.isShowing) this.channelList.render(false);
    },
    () => !this.sidebar.visible && !this.menu.visible,
    () => {
      this.sidebar.refresh();
    }, () => {
      this.livePreview?.refresh();
      this.menu.refresh();
      this.companion?.notify();
    },
    () => this.livePreview?.canResumePlayback() ?? true,
    (channel, action, preview, ask = true) => {
      const request = liveParentalRequest(channel, preview ? 'preview' : 'play');
      if (!ask && !ParentalControlService.decision(request).allowed) return false;
      return ParentalControlService.authorize(request, () => {
        // Back from live playback goes to Live, never to a catalog it replaced.
        if (!preview) this.leaveCatalogs();
        if (!preview && !this.isCurrentView('player')) this.showView('player');
        action();
      });
    },
    (item, action) => ParentalControlService.authorize(
      vodParentalRequest(item, item.resumeSecs > 0 ? 'resume' : 'play'),
      () => {
        if (!this.isCurrentView('player')) this.showView('player');
        action();
      },
    ), section => this.menu.show(section));
    this.guide = new Guide(
      this.views.epg,
      (idx, catchup, scope) => this.livePreview.selectChannel(idx, catchup, scope, 'expand-current'),
      () => this.leaveUp(),
      () => this.openReminderManager('epg'),
      () => this.livePreview.expand(),
    );
    this.reminderManager = new ReminderManager(this.views.reminders, () => {
      if (this.reminderManagerOrigin === 'epg') {
        this.showView('epg');
        this.guide.focusReminderEntry();
      } else {
        this.showView('settings');
        this.settings.focusReminderEntry();
      }
    });
    this.settings = new Settings(
      this.views.settings,
      (action) => this.onSettingsSaved(action),
      () => {
        this.player.syncCurrentIndex();
        ProgramGenres.scopeChanged();
      },
      () => this.openReminderManager('settings'),
      () => this.openParentalControls(),
      (name, proceed) => this.authorizeLiveEditing(name, proceed),
      (id, proceed, turnOff) => this.authorizeSourceRemoval(id, proceed, turnOff),
      () => this.syncUploads(),
    );
    this.parentalControls = new ParentalControls(
      this.views['parental-controls'],
      () => this.leaveParentalControls(),
      done => this.parentalPinPrompt.showChange(done),
      done => this.parentalPinPrompt.showCreate(done),
      id => this.selectXtreamAccount(id, false),
    );

    this.player.init($('#video-player') as HTMLVideoElement);
    this.livePreview = new LivePreview($('#live-preview')!, {
      channelView: this.views.channels,
      player: this.player,
      channelList: this.channelList,
      guide: this.guide,
      getCurrentView: () => this.viewStack[this.viewStack.length - 1],
      showChannels: preserveFocus => this.showView('channels', preserveFocus),
      showPlayer: () => this.showView('player'),
      returnToGuide: () => this.returnToGuide(),
      playFullscreen: (index, catchup, scope) => this.playChannel(index, catchup, scope),
      blurTabBar: () => this.tabBar.blur(),
      expansionBlocked: () => this.reminderPrompt.visible,
      isFavorite: channel => {
        const favorites = StorageService.getFavorites();
        return favorites.includes(favoriteKey(channel, favorites));
      },
      toggleFavorite: channel => this.toggleChannelFavorite(channel),
    });
    window.addEventListener('resize', () => this.livePreview.refreshLayout());
    // Pointer clicks and wheel scrolls never reach handleKey.
    const countAction = (): void => { this.userActions++; };
    document.addEventListener('mousedown', countAction, true);
    document.addEventListener('nav:wheel', countAction, true);
    ParentalControlService.subscribe((concealmentChanged, uploadChanged) =>
      this.onParentalLocksChanged(concealmentChanged, uploadChanged));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.parentalPinPrompt.dismiss();
        // Whoever comes back must not find the manager open without a PIN.
        if (this.isCurrentView('parental-controls')) this.leaveParentalControls();
        ParentalControlService.lock('backgrounded');
        this.livePreview.suspend();
      } else {
        this.livePreview.refresh();
        this.livePreview.refreshLayout();
      }
      this.scheduleLiveGuide();
    });

    this.sidebar = new Sidebar(
      this.views.player,
      () => this.player.getCurrentIndex(),
      (idx, catchup, scope) => this.playChannel(idx, catchup, scope),
      () => this.player.getCurrentCatchupProgramme(),
      // The OSD's Green hint gives way to the sidebar's favorite.
      () => this.player.refreshOsd(),
    );
    this.menu = new PlayerMenu(
      this.views.player,
      () => this.player.getCurrentChannel(),
      (action) => this.onMenuAction(action),
      () => this.player.getAudioTracks(),
      (index) => this.player.selectAudioTrack(index),
      () => this.player.getSubtitleTracks(),
      (index) => this.player.selectSubtitleTrack(index),
      () => this.player.subtitleOffsetState(),
      () => this.player.openSubtitleOffset(),
      () => this.player.getPlaybackRateState(),
      (rate) => this.player.setPlaybackRate(rate),
      () => this.player.subtitleSearchAvailable(),
      () => this.player.openSubtitleSearch(),
      () => this.player.getAspectRatio(),
      (mode) => this.player.setAspectRatio(mode),
      () => this.player.getQualityMenu(),
      (pick) => this.player.setQualityOverride(pick),
      () => this.player.subtitleTranslationLabel(),
      (target) => this.player.translateSubtitles(target),
      () => this.player.refreshOsd(),
      () => this.player.subtitleTranslationLanguages(),
      () => serviceBase() !== null,
      () => SetupClient.getInfo(),
    );

    this.movies = new Movies(this.views.movies, {
      onRevealTabBar: () => this.leaveUp(),
      onBack: () => this.goLive(),
      onPlayVod: (req) => {
        this.catalogLocksStale = false;
        this.player.playVod({
          ...req,
          onBack: () => {
            this.returnToCatalog('movies');
          },
        });
      },
    });
    this.series = new Series(this.views.series, {
      onRevealTabBar: () => this.leaveUp(),
      onBack: () => this.goLive(),
      onPlayVod: (req) => {
        this.catalogLocksStale = false;
        this.player.playVod({
          ...req,
          onBack: () => {
            this.returnToCatalog('series');
          },
        });
      },
    });
    this.search = new Search(this.views.search, {
      onRevealTabBar: () => this.leaveUp(),
      onReleaseTabBar: () => this.tabBar.blur(),
      // Step back out to the search box, which a second Back closes.
      onBack: () => {
        if (this.tabBar.searchOpen) this.tabBar.focus();
        else this.goLive();
      },
      onPlayChannel: (idx, catchup) => { this.tabBar.blur(); this.playChannel(idx, catchup); },
      onOpenMovie: (account, vod) => {
        this.tabBar.blur();
        this.searchDetailViews.add('movies');
        this.showView('movies');
        this.movies.openItem(account, vod, () => this.returnToSearch())
          .catch((err) => log.error(
            'Open movie failed',
            'event=xtream.view.open.failed',
            'operation=movie_detail',
            err,
          ));
      },
      onOpenSeries: (account, series) => {
        this.tabBar.blur();
        this.searchDetailViews.add('series');
        this.showView('series');
        this.series.openItem(account, series, () => this.returnToSearch())
          .catch((err) => log.error(
            'Open series failed',
            'event=xtream.view.open.failed',
            'operation=series_detail',
            err,
          ));
      },
    });
    this.historyDropdown = new SearchHistoryDropdown({
      onPick: (query) => {
        this.tabBar.setSearchQuery(query);
        this.tabBar.blur();
        this.handleSearchQuery(query);
        this.search.focusFirstResult();
      },
      onCleared: () => this.tabBar.focus(),
      onReturnToInput: () => this.tabBar.focus(),
      onDismiss: () => this.tabBar.closeSearch(),
    });
    this.tabBar = new TabBar({
      onSwitch: (section) => this.switchSection(section),
      onEnter: (section, via, chosen) => this.enterSection(section, via, chosen),
      onSearchQuery: (query) => this.handleSearchQuery(query),
      onSearchLeave: () => {
        if (this.lastSearchQuery.trim()) {
          this.search.focusFirstResult();
          return true;
        }
        return this.openHistoryDropdown() && this.historyDropdown.focusFirst();
      },
      onSearchClose: () => this.handleSearchClose(),
      onSelectAccount: (id) => { void this.selectXtreamAccount(id); },
      onAccountMenuOpen: () => this.historyDropdown.close('account-menu'),
      onAccountMenuClose: (reason, hit) => {
        // A click into the content dismissed the menu; that click's select
        // must reach the content, so don't pull focus back into the box.
        if (reason === 'outside' || !this.tabBar.searchOpen || !this.tabBar.shown) {
          this.historyDropdown.close('view-change');
          return;
        }
        this.tabBar.focus();
        // The scrim's own click handler dismisses search next.
        if (hit && this.historyDropdown.dismissedBy(hit)) return;
        // So does a tab's or the magnifier's: the switcher's capture-phase
        // listener closes the menu before the bar's handler acts on it.
        // The lock button leaves the box open.
        if (hit?.closest('.tab-bar-item:not(.tab-bar-lock)')) return;
        if (!this.lastSearchQuery.trim()) this.openHistoryDropdown();
      },
      onLockNow: () => ParentalControlService.lock('lock-now'),
      onUnlock: () => this.parentalPinPrompt.showVerify(t('parental.enterToShow'),
        () => ParentalControlService.unlockViewing(),
        // The PIN field took the caret from an open search box.
        () => { if (this.tabBar.searchOpen) this.tabBar.focus(); }),
    });
    this.tabBar.init();

    KeyHandler.init();
    KeyHandler.setHandler((action, event) => {
      this.handleKey(action, event);
      // Any key ends a pointer entry's wait, even one that acted elsewhere.
      FocusRing.reveal('key', action);
      FocusRing.sync();
      Focus.input();
      this.companion?.notify();
    });
    this.companion = this.createCompanion();
    this.initFocusScopes();
    FocusRing.install(() => {
      const owner = Focus.owner();
      return { root: owner?.root() ?? null, modal: !!owner?.modal, id: () => owner?.surface };
    });
    KeyHandler.setChannelCount(() => PlaylistService.channels.length);

    this.initSidebarTrigger();

    done();
    this.enterChannelsAfterUploadSync = StorageService.getPlaylists().length === 0;
    this.bundledService.bindVisibility();
    this.bindReminderLifecycle();
    // Register a retail-safe callback immediately. If Developer Mode is
    // detected below, the same named activities are replaced with alerts.
    ReminderService.reschedulePending();
    // A "Watch now" launch tunes its own channel, so the last one must not
    // start first, early or once the list is in.
    await this.loadData(false, !ReminderService.launchesChannel(this.coldLaunchParams()));
    // Cold launch from a "Watch now" alert: channels are loaded now, so tune.
    this.handleLaunchParams(this.coldLaunchParams());
    // Spawning the service process can synchronously stall Luna on a cold TV.
    // Keep LAN setup off the critical path so cached channels render first.
    const bundledServiceReady = this.bundledService.start();
    void bundledServiceReady
      .then((started) => started ? this.bundledService.init() : undefined)
      .catch(err => log.error('Bundled service initialization failed:', err));
  }

  private async flushUserData(reason: 'background' | 'exit'): Promise<boolean> {
    try {
      await Promise.all([StorageService.flush(), flushCacheWrites()]);
      log.info(
        'User data flush completed',
        'event=persistence.user.flush.completed',
        'operation=flush',
        `reason=${reason}`,
      );
      return true;
    } catch (err) {
      log.error(
        'User data flush failed',
        'event=persistence.user.flush.failed',
        'operation=flush',
        `reason=${reason}`,
        err,
      );
      return false;
    }
  }

  private async exitApp(): Promise<void> {
    if (!await this.flushUserData('exit')) {
      this.backPressTime = 0;
      showToast(t('app.saveFailed'));
      return;
    }
    this.bundledService.stop();
    window.close();
  }

  // Applies phone setup queued before events were subscribed, refreshes the
  // setup info and uploads the service serves.
  private async syncAfterServiceStart(): Promise<void> {
    await this.queueDeviceSetupSync();
    void SetupClient.publishState();
    await this.settings.refreshSetupInfo();
    await this.syncUploads();
  }

  private queueDeviceSetupSync(): Promise<void> {
    this.deviceSetupSync = this.deviceSetupSync
      .then(async () => {
        // Subtitle and AI settings need no reload; an open Settings form
        // shows them at once, so its Save can't write the old values back.
        // Settings may sit under Reminders, which returns to it without a
        // re-render; updating its form while hidden keeps a later Save right.
        const reload = await SetupClient.applyPendingActions(changed => this.settings.applyExternalChanges(changed));
        if (reload) await this.onSettingsSaved('reload');
      })
      .catch(err => log.error('Device setup sync failed:', err));
    return this.deviceSetupSync;
  }

  private hasFailedUpload(): boolean {
    return PlaylistService.hasFailedSource(
      StorageService.getLoadedPlaylists().filter(p => p.source === 'upload').map(p => p.id),
    );
  }

  private async syncUploads(fromPush = false): Promise<void> {
    try {
      await this.settings.refreshUploads();
      if (this.loadedSourceIds() === this.loadSources) {
        if (this.loadingData) {
          // Coalesce duplicate pushes until this load knows which sources failed.
          if (fromPush) this.uploadRetryGeneration = this.loadGeneration;
          return;
        }
        if (!this.hasFailedUpload()) return;
      }
      const first = this.enterChannelsAfterUploadSync && !this.loadSources;
      this.enterChannelsAfterUploadSync = false;
      this.companion?.listsChanged();
      await this.loadData(false, first, first ? 'live' : 'upload');
    } catch (err) {
      log.error('Upload sync failed:', err);
    }
  }

  /**
   * Push the saved display-timezone mode + the EPG's source offset into the
   * time formatter. Display only; safe to re-run any time. Prefers the offset
   * from the freshly-loaded feed, persists it, and falls back to the last-known
   * value — so feed mode renders correctly before the EPG has reloaded. The
   * formatter degrades 'feed' to 'device' while the offset is still unknown.
   */
  private applyDisplayTz(): void {
    const offset = EpgService.tzOffsetMinutes ?? StorageService.getEpgTzOffset();
    if (EpgService.tzOffsetMinutes != null) StorageService.setEpgTzOffset(EpgService.tzOffsetMinutes);
    setDisplayTz(StorageService.getTzMode(), offset);
  }

  private epgSources(): EpgSource[] {
    if (!StorageService.getPlaylists().some(isSourceEnabled)) return [];
    const manual = StorageService.getManualEpgSources()
      .map(source => ({ ...source, kind: 'manual' as const }));
    const discovered = PlaylistService.epgSources;
    const sources: EpgSource[] = [...manual, ...discovered];
    const offsets = StorageService.getEpgOffsets();
    return sources.map(source => ({ ...source, offsetMinutes: offsets[source.url] ?? 0 }));
  }

  // Commits a background refresh's channels, then reloads the guide for them.
  private async applyPlaylistRefresh(superseded: () => boolean): Promise<boolean> {
    if (superseded()) return false;
    // Stopping a removed stream can synchronously redraw the Guide on the new list.
    this.guide.restoreChannelAfterReload();
    if (this.isCurrentView('epg')) this.guide.render();
    this.player.syncCurrentIndex();
    if (superseded()) return false;
    await ChannelHealthService.initialize();
    if (superseded()) return false;

    const epgSources = this.epgSources();
    if (epgSources.length) {
      await EpgService.load(
        epgSources,
        PlaylistService.getEpgEligibleChannels(),
        () => this.refreshEpgDependentViews(),
      );
      if (superseded()) return false;
      await EpgService.refresh(() => this.refreshEpgDependentViews());
      if (superseded()) return false;
      this.refreshEpgDependentViews();
    } else {
      EpgService.reset();
      this.refreshEpgDependentViews();
    }
    this.epgRefresher.schedule(true);

    const playlists = StorageService.getPlaylists();
    const xtreamAccounts = playlists
      .filter((playlist) =>
        playlist.source === 'xtream' && playlist.xtream && isSourceEnabled(playlist));
    this.tabBar.setSections(xtreamAccounts.length > 0);
    this.tabBar.setAccounts(xtreamAccounts, this.activeXtreamAccount()?.id ?? '');
    this.tabBar.setParentalLock(ParentalControlService.viewingLock);
    this.channelList.render();
    this.sidebar.refresh();
    this.livePreview?.refresh();
    this.showLiveCategoryNotices();
    return true;
  }

  private async loadData(
    forceEpgRefresh = false, autoPlay = true, mode: 'live' | 'account' | 'upload' = 'live',
  ): Promise<void> {
    const done = log.time('loadData');
    const generation = ++this.loadGeneration;
    const superseded = (): boolean => generation !== this.loadGeneration;
    // A load this one replaced leaves its progress behind.
    this.tabBar.endLoadProgress();
    this.loadingData = true;
    this.epgRefresher.stop();
    this.playlistRefresher.stop();
    // Only its playlist part: the guide tail gives way to this load. A load
    // of other sources stops all of it, and an aborted refresh never commits.
    const sources = this.loadedSourceIds();
    const refreshList = this.playlistRefresher.yieldTo(sources);
    // The guide work for the sources this load replaces, the background
    // refresh's included, stops too.
    if (sources !== this.loadSources) EpgService.cancelPending();
    this.loadSources = sources;
    if (refreshList) {
      // The background refresh may take a while; show the load has begun.
      this.tabBar.setLoadProgress(0);
      await refreshList;
    }
    if (superseded()) {
      done();
      return;
    }

    this.applyDisplayTz();
    if (mode !== 'upload') this.guide.resetDay();

    const actionsAtStart = this.userActions;
    this.search.beginChannelLoad();
    try {
      const playlists = StorageService.getPlaylists();
      log.info('Configured playlists:', playlists.length);
      if (!playlists.length && mode !== 'upload') {
        log.info('No playlists configured — opening settings');
        // Clear in-memory state so the channel list does not show stale
        // channels if the user navigates back from settings (e.g. with BACK).
        PlaylistService.reset();
        EpgService.reset();
        // No account at all: drop Movies/Series (Xtream-only) and any stale
        // account avatars so the docked tab bar shows Live/Settings/Search only.
        this.tabBar.setSections(false);
        this.tabBar.setAccounts([], '');
        this.tabBar.setParentalLock(ParentalControlService.viewingLock);
        this.channelList.render();
        this.settings.render();
        this.showView('settings');
        showToast(t('app.welcome'));
        return;
      }

      const dockTabs = (): void => {
        const enabled = StorageService.getPlaylists().filter(isSourceEnabled);
        const xtreamAccounts = enabled.filter((p) => p.source === 'xtream' && p.xtream);
        this.tabBar.setSections(enabled.some((p) => p.source === 'xtream'));
        this.tabBar.setAccounts(xtreamAccounts, this.activeXtreamAccount()?.id ?? '');
        this.tabBar.setParentalLock(ParentalControlService.viewingLock);
      };
      // Live shows at once and the keys work throughout: its list fills in
      // as channels arrive, with the progress along the tab bar.
      let loadFraction = 0;
      let lastProgressAt = 0;
      // A removed or disabled selection gives way to the account that loads.
      const account = this.activeXtreamAccount();
      const storedAccountId = StorageService.getSelectedXtreamAccountId();
      if (account && account.id !== storedAccountId) {
        if (storedAccountId !== null) {
          log.info('Selected Xtream account unavailable', 'event=xtream.account.fallback');
        }
        StorageService.setSelectedXtreamAccountId(account.id);
      }
      dockTabs();
      this.channelList.setLoading(true);
      this.guide.setLoading(true);
      if (mode === 'live') this.showView('channels');
      this.channelList.render();
      this.tabBar.setLoadProgress(loadFraction);
      let arrivalTimer: number | null = null;
      const renderArrivals = (): void => {
        arrivalTimer = null;
        if (this.isCurrentView('channels')) this.channelList.render();
        else if (this.isCurrentView('epg')) this.guide.render(mode === 'upload');
      };
      // The first channels replace the loading message without waiting,
      // and take focus unless the user has already moved it.
      let shownChannels = false;
      const showFirstChannels = (): boolean => {
        if (shownChannels) return false;
        shownChannels = true;
        renderArrivals();
        if (mode !== 'upload' && this.isCurrentView('channels') && this.userActions === actionsAtStart
          && !this.tabBar.focused) {
          this.channelList.highlightEntryPoint();
        }
        return true;
      };
      // Auto-play resumes the last channel once, as soon as it is known.
      let autoPlayDecided = false;
      const playLastChannel = (index: number): void => {
        autoPlayDecided = true;
        const last = PlaylistService.channels[index];
        // A locked channel must not open a PIN prompt over a cold start.
        if (last && ParentalControlService.decision(liveParentalRequest(last)).allowed) {
          log.info('Auto-play resuming last channel index', index);
          this.playChannel(index);
        }
      };
      // Its exact stream plays as soon as it arrives; anything less waits
      // for the whole list.
      const arrivingLast = autoPlay && StorageService.getAutoPlay()
        ? StorageService.getLastChannel()
        : null;
      let scannedForLast = 0;
      const playArrivedLastChannel = (): void => {
        if (!arrivingLast || autoPlayDecided || this.userActions !== actionsAtStart) return;
        const index = PlaylistService.findArrivedLastChannel(arrivingLast, scannedForLast);
        scannedForLast = PlaylistService.channels.length;
        if (index >= 0) playLastChannel(index);
      };
      const onChannels = (): void => {
        if (superseded()) return;
        // An emptied list (a reload starting, a source failing) clears at once.
        if (!PlaylistService.channels.length) {
          if (arrivalTimer !== null) clearTimeout(arrivalTimer);
          renderArrivals();
          // The next source's first channels show and take focus at once.
          shownChannels = false;
          scannedForLast = 0;
          // A channel playing from the old list no longer sits at its index.
          this.player.syncCurrentIndex();
          return;
        }
        const first = showFirstChannels();
        playArrivedLastChannel();
        if (first) return;
        if (arrivalTimer === null) {
          arrivalTimer = window.setTimeout(renderArrivals, CONFIG.PLAYLIST_ARRIVAL_RENDER_MS);
        }
      };
      // Keep the browsable list intact until the replacement is ready.
      const previousChannels = mode === 'upload' ? PlaylistService.channels : null;
      try {
        await PlaylistService.load(progress => {
          if (superseded()) return;
          const now = Date.now();
          if (now - lastProgressAt < CONFIG.PLAYLIST_PROGRESS_UPDATE_MS) return;
          lastProgressAt = now;
          loadFraction = playlistLoadFraction(progress, CONFIG.PLAYLIST_PROGRESS_SCALE_BYTES);
          this.tabBar.setLoadProgress(loadFraction);
        }, previousChannels ? { retainFailedSources: true } : { onChannels });
      } finally {
        if (arrivalTimer !== null) clearTimeout(arrivalTimer);
      }
      if (superseded()) return;
      this.tabBar.setLoadProgress(1);
      if (previousChannels) this.restoreChannelSelection(previousChannels);
      this.player.syncCurrentIndex(mode === 'upload' ? 'upload' : 'refresh');
      await ChannelHealthService.initialize();
      if (superseded()) return;
      log.info('Channels loaded:', PlaylistService.channels.length,
        '| groups:', PlaylistService.groups.length,
        '| epgSources:', PlaylistService.epgSources);
      const epgSources = this.epgSources();
      if (epgSources.length) log.info('Using EPG sources:', epgSources);
      else {
        log.warn('No EPG sources configured');
        EpgService.reset();
      }
      dockTabs();
      this.channelList.setLoading(false);
      this.guide.setLoading(false);
      if (!showFirstChannels()) renderArrivals();
      this.sidebar.refresh(mode === 'upload');

      showToast(tp('app.channelsLoaded', PlaylistService.channels.length));
      // Let the load confirmation finish before a new-category notice replaces it.
      setTimeout(() => this.showLiveCategoryNotices(), 3000);

      this.scanReminders();
      ReminderService.reschedulePending();
      // Reminders opened during the load list their channels once they arrive.
      if (this.isCurrentView('reminders')) this.reminderManager.refresh();
      else if (this.isCurrentView('settings')) this.settings.refreshReminderCount();
      else if (this.isCurrentView('parental-controls')) this.parentalControls.refreshChannels(mode === 'upload');

      // Someone who started browsing during the load keeps their place.
      if (autoPlay && !autoPlayDecided && StorageService.getAutoPlay()
        && this.userActions === actionsAtStart) {
        // The per-stream key survives customization and provider reshuffles.
        playLastChannel(PlaylistService.resolveLastChannelIndex(StorageService.getLastChannel()));
      }

      if (epgSources.length) {
        this.epgRefresher.startAfterPaint(
          epgSources,
          PlaylistService.getEpgEligibleChannels(),
          forceEpgRefresh,
        );
      }
      this.playlistRefresher.schedule(true);
      this.searchPrewarm.schedule('startup');
      // The progress ends only once Live has all it shows.
      this.tabBar.endLoadProgress();
    } catch (err) {
      if (superseded()) return;
      log.error('loadData failed:', err);
      // Someone already browsing what arrived keeps their place.
      if (mode !== 'upload' && this.userActions === actionsAtStart && this.isCurrentView('channels')) {
        this.settings.render();
        this.showView('settings');
      }
      showToast(t('app.loadFailed'));
    } finally {
      if (!superseded()) {
        this.loadingData = false;
        this.scheduleLiveGuide();
        this.tabBar.endLoadProgress();
        this.channelList.setLoading(false);
        this.guide.setLoading(false);
        // A Search opened during the load searched only what had arrived,
        // and shows that more may come until this reruns it.
        void this.search.refreshChannels();
      }
      done();
    }
    if (!superseded() && this.uploadRetryGeneration === generation
        && sources === this.loadedSourceIds() && this.hasFailedUpload()) {
      this.uploadRetryGeneration = 0;
      this.companion?.listsChanged();
      await this.loadData(false, false, 'upload');
    }
  }

  // New Live categories are announced only over the channel list, never over
  // fullscreen playback; otherwise they wait for the next visit.
  private showLiveCategoryNotices(): void {
    if (this.loadingData || !this.isCurrentView('channels')
      || !PlaylistService.hasLiveCategoryNotices()) return;
    const notices = PlaylistService.takeLiveCategoryNotices();
    const messages = notices.map(notice =>
      tp('liveCategories.newToast', notice.count, { name: notice.accountName }));
    log.info('Xtream Live categories announced', 'event=xtream.category_filter.announced',
      `count=${String(notices.reduce((sum, notice) => sum + notice.count, 0))}`,
      `items=${String(notices.length)}`);
    showToast(messages.join(' '), 3000 * messages.length);
  }

  private isCurrentView(name: ViewName): boolean {
    return this.viewStack[this.viewStack.length - 1] === name;
  }

  private leaveParentalControls(): void {
    this.settings.render();
    this.showView('settings');
  }

  private leaveCatalogs(): void {
    // A title still waiting for its PIN would play with no catalog to go back to.
    const pending = ParentalControlService.pendingRequest()?.target.kind;
    if (pending === 'vod-item' || pending === 'series-item') this.parentalPinPrompt.dismiss();
    this.movies.deactivate();
    this.series.deactivate();
    this.searchDetailViews.clear();
  }

  private showView(name: ViewName, preserveChannelFocus = false, resumeChannelFocus = false): void {
    // Every way out of the manager (Back, color keys, tab bar, a reminder)
    // ends management so concealment returns; the manager never stays stacked.
    if (name !== 'parental-controls' && this.isCurrentView('parental-controls')) {
      this.parentalControls.close();
      this.parentalPinPrompt.dismissManagement();
      ParentalControlService.endManagement();
      this.viewStack = ['settings'];
    }
    this.historyDropdown?.close('view-change');
    // Only the player (a title's playback) and Search (its results' details)
    // come back to a catalog as they left it; any other view lets go of it.
    if (name !== 'movies' && name !== 'series' && name !== 'search' && name !== 'player') {
      this.leaveCatalogs();
    }
    this.livePreview?.beforeViewChange(name);
    if (name !== 'channels' && this.channelList.isEditing) this.channelList.exitEditMode();
    // Re-assert the persisted theme on every view transition. This reverts any
    // unsaved live preview when Settings closes (Back / section switch / Cancel)
    // while keeping a just-saved theme, since save() persists before this runs.
    applyTheme(StorageService.getTheme());
    applyOverlayStyle(StorageService.getOverlayStyle());
    applyTextSize(StorageService.getTextSize());
    applyAnimationMode(StorageService.getAnimationMode());
    this.player.closeSubtitleSearch(); // never let the subtitle overlay linger across a view change
    this.player.closeSubtitleOffset(); // never let the subtitle-sync overlay linger across a view change
    this.guide.dismissPrompt(); // never let the catch-up prompt linger across a view change
    if (name !== 'epg') this.guide.leaveView();
    if (name !== 'channels') this.channelList.leaveView();
    if (name !== 'search') this.search.releaseTranslation();
    this.search.dismissPrompt();
    this.settings.dismissPrompt();
    this.reminderManager.dismissPrompt();
    for (const [key, el] of Object.entries(this.views)) {
      if (key === name) show(el);
      else hide(el);
    }
    syncTabBarOverArt();
    if (name === 'search') this.search.syncTranslation();
    if (name === 'channels') {
      if (this.liveLocksStale) {
        this.liveLocksStale = false;
        this.channelList.render();
      }
      this.channelList.loadVisibleLogos();
    }

    if (name === 'player') {
      if (this.viewStack[this.viewStack.length - 1] !== name) this.viewStack.push(name);
    } else if (name !== this.viewStack[this.viewStack.length - 1]) {
      this.viewStack = [name];
    }

    // The docked tab bar shows on the section views and hides on the full-screen
    // player, which renders edge-to-edge.
    const section = sectionForView(name);
    this.tabBar.setShown(section !== null);
    this.syncSearchSession(name);

    // Focus the channel entry point on entry — but not while the tab bar holds
    // focus (a live Left/Right preview updates the view beneath it without
    // stealing the focus ring). No-op on first load (render runs after).
    if (name === 'channels' && !this.tabBar.focused && !preserveChannelFocus) {
      this.channelList.highlightEntryPoint(resumeChannelFocus);
    }

    // Keep the active tab bound to the shown section view (so returning from
    // Settings, EPG, the player, etc. updates the underline). Skipped while the
    // search box is open — it overlays other views but stays "Search".
    if (section && !this.tabBar.searchOpen) this.tabBar.setActive(section);
    this.livePreview?.refresh();
    if (name === 'channels') this.showLiveCategoryNotices();
    this.scheduleLiveGuide();
    if (name !== 'epg') XtreamEpg.release('guide');
    this.companion?.notify();
    // Playback or Search may have stopped holding off a Search prewarm.
    this.searchPrewarm.unblocked();
  }

  // A color key goes to another section: the box Search was open in closes
  // with it, as choosing that section's tab does, so Search lets go too.
  private leaveSearchBoxFor(section: Section): void {
    if (this.tabBar.searchOpen) this.tabBar.setActive(section);
  }

  // Back from a result's detail: to Search, or to Live once its box closed
  // on an emptied query, leaving nothing in Search to return to.
  private returnToSearch(): void {
    if (this.search.hasQuery || this.tabBar.searchOpen) this.showView('search');
    else this.goLive();
  }

  // Search holds the app worker only while it shows, its box stays open, or a
  // result's detail it returns to shows; playback, the guide, or Settings
  // release it, and a return to Search opens it again.
  private syncSearchSession(name: ViewName): void {
    if (name === 'search') {
      // A blank Search, as a detail it opened can return to, needs no index.
      if (!this.search.active && this.search.hasQuery) void this.search.resume(this.activeXtreamAccount());
      return;
    }
    const resultDetail = (name === 'movies' || name === 'series') && this.searchDetailViews.has(name);
    if (this.search.active && !this.tabBar.searchOpen && !resultDetail) this.search.deactivate();
  }

  // Playback ended over the catalog it started from.
  private returnToCatalog(name: 'movies' | 'series'): void {
    const stale = this.catalogLocksStale;
    this.catalogLocksStale = false;
    this.showView(name);
    const account = this.activeXtreamAccount();
    if (stale && account && !this[name].keepOnLockChange(account)) this.reopenAccountSection(account);
    else this[name].refreshPlaybackState();
  }

  // Map a tab-bar section to its view and show it (Live = the channels view).
  private switchSection(section: Section): void {
    if (section !== 'live' && this.channelList.isEditing) this.channelList.exitEditMode();
    if (section !== 'movies' && section !== 'search') this.movies.deactivate();
    if (section !== 'series' && section !== 'search') this.series.deactivate();
    if (section !== 'search') {
      this.search.deactivate();
      // Nothing shown now returns to Search.
      this.searchDetailViews.clear();
      this.viewBeforeSearch = null;
    }
    if (section === 'live') {
      if (!this.livePreview.returnFromFullscreen(false)) {
        this.player.stop();
        this.showView('channels');
        this.channelList.render();
        // A switch from the bar lands on the entry point the bar's Down resumes.
        if (this.tabBar.focused) this.channelList.highlightEntryPoint();
      }
      return;
    }
    if (section !== 'epg' || !this.livePreview.keepForGuide()) this.player.stop();
    if (section === 'epg') { this.openGuide(); return; }
    if (section === 'movies') {
      this.showView('movies');
      const account = this.activeXtreamAccount();
      if (account) {
        this.movies.open(account)
          .catch((err) => log.error(
            'Movies open failed',
            'event=xtream.view.open.failed',
            'operation=movies',
            err,
          ));
      }
      return;
    }
    if (section === 'series') {
      this.showView('series');
      const seriesAccount = this.activeXtreamAccount();
      if (seriesAccount) {
        this.series.open(seriesAccount)
          .catch((err) => log.error(
            'Series open failed',
            'event=xtream.view.open.failed',
            'operation=series',
            err,
          ));
      }
      return;
    }
    if (section === 'settings') {
      this.settings.render();
      this.showView('settings');
      return;
    }
    // Only highlighted, its box still closed: nothing to search yet.
    if (!this.tabBar.searchOpen) return;
    // Search: keep the current view, under the recent-searches dropdown; the
    // results view covers it once a query is typed (handleSearchQuery).
    // Remember where to return to.
    if (this.viewStack[this.viewStack.length - 1] !== 'search') {
      this.viewBeforeSearch = this.viewStack[this.viewStack.length - 1];
      // Left over from a search that ended by switching section.
      this.searchDetailViews.clear();
    }
    // Prep the results (loads the catalog once) into the still-hidden search view.
    this.search.open(this.activeXtreamAccount())
      .catch((err) => log.error(
        'Search open failed',
        'event=xtream.view.open.failed',
        'operation=search',
        err,
      ));
    this.lastSearchQuery = '';
    this.tabBar.afterSearchExpanded(() => {
      const skip = this.lastSearchQuery.trim() ? 'typed'
        : this.historyDropdown.isOpen ? 'open'
          : this.tabBar.accountMenuOpen ? 'account-menu' : '';
      if (skip) {
        log.debug('Recent searches deferred open skipped', 'event=search.history.open.skipped', `reason=${skip}`);
        return;
      }
      this.openHistoryDropdown();
    });
  }

  // The tab bar's search box query changed: show the results view over the
  // current one while non-empty; when cleared, restore the underlying view
  // and drop the recent searches back down over it.
  private handleSearchQuery(query: string): void {
    this.lastSearchQuery = query;
    this.search.scheduleQuery(query);
    const hasQuery = query.trim().length > 0;
    const current = this.viewStack[this.viewStack.length - 1];
    const onSearch = current === 'search';
    if (hasQuery) {
      this.historyDropdown.close('typed');
      if (!onSearch) this.showView('search');
      return;
    }
    const onResultDetail = (current === 'movies' || current === 'series')
      && this.searchDetailViews.has(current);
    if (onSearch || onResultDetail) this.restoreViewBeforeSearch();
    this.openHistoryDropdown();
  }

  // Show the view Search opened over. A result's detail left in a catalog view
  // is dropped; the returned-to catalog keeps its browse unless a deep link
  // interrupted its load or the account changed under Search.
  private restoreViewBeforeSearch(): void {
    const rv = this.viewBeforeSearch ?? 'channels';
    const catalog = rv === 'movies' || rv === 'series' ? rv : null;
    const reopen = catalog && this.searchDetailViews.has(catalog) ? catalog : null;
    this.searchDetailViews.forEach((view) => { if (view !== reopen) this[view].deactivate(); });
    const details = this.searchDetailViews.size;
    this.searchDetailViews.clear();
    this.showView(rv);
    // Search can set reminders and the guide can learn its time zone while
    // hidden; the guide repaints only what changed.
    if (rv === 'epg') this.guide.render();
    if (reopen) this[reopen].leaveDeepLink();
    const account = this.activeXtreamAccount();
    log.debug(
      'Search left; view restored',
      'event=search.view.restored',
      `source=${rv}`,
      `count=${String(details)}`,
      `reason=${reopen ? (account ? 'browse-restored' : 'no-account') : 'shown'}`,
      `filter=${this.tabBar.activeSection}`,
    );
    if (catalog) this[catalog].ensureLoaded(account);
  }

  private openHistoryDropdown(): boolean {
    const anchor = this.tabBar.searchOpen ? this.tabBar.searchAnchor() : null;
    if (anchor && this.historyDropdown.open(anchor)) return true;
    log.debug(
      'Recent searches not opened',
      'event=search.history.open.skipped',
      `reason=${anchor ? 'empty' : 'no-anchor'}`,
    );
    return false;
  }

  // The search box was closed: clear it and return to the view it opened from
  // (showView re-syncs the active tab, since the box is already collapsed).
  private handleSearchClose(): void {
    this.search.deactivate();
    this.search.setQuery('');
    this.restoreViewBeforeSearch();
    this.viewBeforeSearch = null;
  }

  // Show the guide and refresh its data in the background (shared by the Guide
  // tab and the red-key shortcut).
  private openGuide(): void {
    this.guide.focusChannel(this.player.getCurrentIndex());
    this.showGuide();
    const renderEpg = () => this.refreshEpgDependentViews();
    EpgService.refresh(renderEpg).then(renderEpg);
  }

  private showGuide(): void {
    this.showView('epg');
    this.guide.render(true);
    // Only now does the Guide have a window for the picture.
    this.livePreview.refresh();
  }

  private returnToGuide(): boolean {
    if (this.viewStack.indexOf('epg') < 0) return false;
    this.player.enterLivePreview();
    this.guide.followChannel(this.player.getCurrentIndex());
    this.showGuide();
    return true;
  }

  private refreshEpgDependentViews(): void {
    this.applyDisplayTz();
    this.channelList.render();
    // A Guide opened before its programs arrived shows none until redrawn.
    if (this.isCurrentView('epg')) this.guide.render();
    else this.guide.releaseStaleChannels();
    this.livePreview.refresh();
    this.player.refreshOsd();
    this.scheduleLiveGuide();
    void this.search.refreshPrograms();
    this.searchPrewarm.schedule('epg');
    ProgramGenres.schedule();
  }

  private scheduleLiveGuide(delay: number = CONFIG.XTREAM.EPG_SETTLE_MS): void {
    if (this.guideTimer !== null) clearTimeout(this.guideTimer);
    this.guideTimer = null;
    if (document.hidden || (!this.isCurrentView('channels') && !this.isCurrentView('player')
      && !(this.isCurrentView('epg') && StorageService.getLivePreview()))) {
      XtreamEpg.release('live');
      XtreamEpg.release('osd');
      return;
    }
    if (this.loadingData) return;
    this.guideTimer = setTimeout(() => {
      this.guideTimer = null;
      if (this.loadingData || EpgService.updating) return;
      const browsing = this.isCurrentView('channels');
      const focused = browsing ? this.channelList.focusedChannel() : undefined;
      const playing = (this.isCurrentView('player') || this.livePreview.isShowing)
        && this.player.getCurrentCatchupStart() === null ? this.player.getCurrentChannel() : null;
      const next = Math.min(this.loadLiveGuide(playing, 'osd'), this.loadLiveGuide(focused, 'live'));
      if (Number.isFinite(next)) this.scheduleLiveGuide(Math.max(1, next - Date.now()));
    }, delay);
  }

  private loadLiveGuide(channel: Channel | null | undefined, owner: 'live' | 'osd'): number {
    if (!channel?.liveStreamId && !channel?.catchupStreamId) {
      XtreamEpg.release(owner);
      return Infinity;
    }
    // The focused Live row shows only the current program; preview and OSD show both.
    const missing = () => EpgService.needsNowNext(channel, owner === 'osd');
    const cached = XtreamEpg.cached(channel, 'short');
    const next = Date.now() + CONFIG.XTREAM.SHORT_EPG_TTL_MS;
    if (cached || !missing()) {
      XtreamEpg.release(owner);
      return cached?.expiresAt ?? Math.min(next, XtreamEpg.cached(channel, 'full')?.expiresAt ?? Infinity);
    }
    void XtreamEpg.short(channel, owner, missing).then(result => {
      if (!result || document.hidden) return;
      if (this.isCurrentView('channels')) {
        if (this.channelList.focusedChannel() === channel) this.channelList.render(false);
        if (this.player.getCurrentChannel() === channel) this.livePreview.refresh();
      } else if (this.player.getCurrentChannel() === channel) {
        if (this.isCurrentView('player')) this.player.refreshOsd();
        else if (this.isCurrentView('epg')) {
          this.guide.programmesChanged();
          this.livePreview.refresh();
        }
      }
    });
    return next;
  }

  private openReminderManager(origin: 'settings' | 'epg'): void {
    this.reminderManagerOrigin = origin;
    this.showView('reminders');
    this.reminderManager.open();
  }

  private authorizeLiveEditing(name: string, proceed: () => void): void {
    const guarded = ParentalControlService.guardsLiveEditing;
    log.info('Parental settings guard', 'event=parental.guard', 'action=live-edit',
      `guarded=${String(guarded)}`);
    if (!guarded) {
      proceed();
      return;
    }
    this.parentalPinPrompt.showVerify(t('parental.enterFor', { name }), proceed);
  }

  private authorizeSourceRemoval(id: string, proceed: () => void, turnOff = false): void {
    const guarded = ParentalControlService.guardsSourceRemoval(id);
    log.info('Parental settings guard', 'event=parental.guard',
      `action=${turnOff ? 'source-turn-off' : 'source-remove'}`, `source=${encodeURIComponent(id)}`,
      `guarded=${String(guarded)}`);
    if (!guarded) {
      proceed();
      return;
    }
    const name = StorageService.getPlaylists().find(entry => entry.id === id)?.name ?? '';
    this.parentalPinPrompt.showVerify(
      t(turnOff ? 'parental.enterToTurnOff' : 'parental.enterToRemove', { name }), proceed);
  }

  private openParentalControls(): void {
    const open = () => {
      this.showView('parental-controls');
      this.parentalControls.open();
      ParentalControlService.logState('manager-opened');
    };
    if (!ParentalControlService.configured) {
      this.parentalPinPrompt.showCreate(open);
      return;
    }
    this.parentalPinPrompt.showVerify(t('settings.parentalControls'), open);
  }

  // Down/Select/Back from the bar, or a click on a tab: switch to the section
  // and drop focus into content.
  private enterSection(section: Section, via: 'key' | 'pointer', chosen = false): void {
    const boxOpen = this.tabBar.searchOpen;
    this.tabBar.setActive(section);
    // A section command, as from the phone, dropped the box Search was under:
    // its recent searches go with it, and Search lets go of the worker.
    if (boxOpen && !this.tabBar.searchOpen) {
      this.historyDropdown.close('dismiss');
      this.search.deactivate();
      this.viewBeforeSearch = null;
      this.searchPrewarm.unblocked();
    }
    // Back into the shown section: re-opening it would drop unsaved edits and
    // the position the ring comes back to.
    if (via === 'key' && sectionForView(this.viewStack[this.viewStack.length - 1]) === section) {
      if (section === 'settings') {
        this.settings.resumeFocus();
        return;
      }
      // The catalog resumes its tile even when a wheel-scrolled rail no
      // longer renders it; enter('resume') would fall back to the first.
      if (section === 'movies' || section === 'series') {
        const view = section === 'movies' ? this.movies : this.series;
        if (chosen && this.searchDetailViews.has(section)) {
          // Choosing the section's tab takes over the detail Search opened:
          // Back now goes to the section's own browse, not to Search. A key
          // that only goes back down from the bar leaves it Search's.
          this.searchDetailViews.delete(section);
          view.adoptDeepLink();
          this.search.deactivate();
          this.viewBeforeSearch = null;
        }
        view.resumeFocus();
        return;
      }
      // A view scope without keys of its own (a plain `view.*`) has nothing to resume.
      const owner = Focus.owner();
      if (owner?.logical) owner.enter('resume');
      return;
    }
    this.switchSection(section);
    // The pointer still rests on the tab, so the content's focus waits for a
    // key. Search keeps the keys in its own box.
    if (via === 'pointer' && section !== 'search') {
      FocusRing.defer(this.viewStack[this.viewStack.length - 1]);
    }
  }

  private goLive(): void {
    this.movies.deactivate();
    this.series.deactivate();
    this.search.deactivate();
    this.viewBeforeSearch = null;
    this.player.stop();
    this.tabBar.setActive('live');
    this.showView('channels');
    this.channelList.render();
  }

  // Sources the next Search open will read; an open Search stores its own.
  // An open Search stores its own index, and playback keeps the worker free:
  // the build waits until neither shows.
  private searchPrewarmBlocked(): boolean {
    const current = this.viewStack[this.viewStack.length - 1];
    return current === 'player' || current === 'search' || this.tabBar.searchOpen || this.search.active;
  }

  private searchPrewarmSources(): SearchPrewarmSource[] {
    const sources: SearchPrewarmSource[] = [];
    const playlist = PlaylistService.getChannelCacheSource()?.record;
    if (playlist) sources.push({ ...playlist });
    for (const record of EpgService.getProgrammeCacheRecords()) {
      sources.push({ store: EPG_STORE, key: record.url, timestamp: record.timestamp });
    }
    const account = this.activeXtreamAccount();
    if (account) {
      sources.push(
        { store: CATALOG_STORE, key: `${account.id}|vod_all` },
        { store: CATALOG_STORE, key: `${account.id}|series_all` },
      );
    }
    return sources;
  }

  private loadedSourceIds(): string {
    return StorageService.getLoadedPlaylists().map(source =>
      source.source === 'upload' ? JSON.stringify([source.id, source.revision]) : source.id,
    ).join('\n');
  }

  private activeXtreamAccount(): PlaylistEntry | null {
    return selectedXtreamAccount(
      StorageService.getPlaylists(),
      StorageService.getSelectedXtreamAccountId(),
    );
  }

  // A different Xtream account was picked in the avatar dropdown: persist it,
  // load its live channels and guide in place of the last one's, and reload
  // whichever account-scoped section is showing.
  // The parental manager switches inside its PIN session, so it doesn't relock.
  private selectXtreamAccount(id: string, relock = true): Promise<void> {
    const previous = this.activeXtreamAccount()?.id;
    StorageService.setSelectedXtreamAccountId(id);
    if (relock) ParentalControlService.lock('account-switched');
    const account = this.activeXtreamAccount();
    if (!account) return Promise.resolve();
    log.info('Xtream account switched', 'event=xtream.account.switched',
      `reload=${String(account.id !== previous)}`, `relock=${String(relock)}`);
    this.searchPrewarm.schedule('account');
    this.tabBar.setAccounts(
      StorageService.getPlaylists()
        .filter((p) => p.source === 'xtream' && p.xtream && isSourceEnabled(p)),
      account.id,
    );
    this.reopenAccountSection(account);
    if (account.id === previous) return Promise.resolve();
    this.companion?.accountChanged();
    this.stopPreviewOfUnloadedChannel();
    return this.loadData(false, false, 'account');
  }

  // A preview of a channel only the last account carried ends with it,
  // not with the reload's "source unavailable".
  private stopPreviewOfUnloadedChannel(): void {
    const playing = this.player.isInLivePreview() && this.player.getLivePlaybackSnapshot();
    if (!playing) return;
    const loaded = new Set(StorageService.getLoadedPlaylists().map(source => source.id));
    if (!playing.channel.playlistIds.some(id => loaded.has(id))) this.livePreview.close();
  }

  private reopenAccountSection(account: PlaylistEntry): void {
    const current = this.viewStack[this.viewStack.length - 1];
    if ((current === 'movies' || current === 'series') && this.searchDetailViews.has(current)
      && !this.tabBar.searchOpen) {
      // The section replaces the detail Search opened, which no longer returns to it.
      this.searchDetailViews.delete(current);
      this.search.deactivate();
    }
    if (current === 'movies') {
      this.movies.open(account)
        .catch((err) => log.error(
          'Movies reopen failed',
          'event=xtream.view.open.failed',
          'operation=movies_reopen',
          err,
        ));
    } else if (current === 'series') {
      this.series.open(account)
        .catch((err) => log.error(
          'Series reopen failed',
          'event=xtream.view.open.failed',
          'operation=series_reopen',
          err,
        ));
    }
    // Recent searches keep the box open over Live/Guide, so the stack may not
    // say 'search' even though the box will search the new account next.
    if (current === 'search' || this.tabBar.searchOpen) {
      this.search.reopenOn(account, this.lastSearchQuery)
        .catch((err) => log.error(
          'Search reopen failed',
          'event=xtream.view.open.failed',
          'operation=search_reopen',
          err,
        ));
    }
  }

  private restoreChannelSelection(previous: readonly Channel[]): void {
    this.guide.restoreChannelAfterReload(previous);
    if (this.isCurrentView('channels')) this.channelList.renderAfterReload(previous);
  }

  // Rebuild every surface that drops concealed content. Lists re-derive from the
  // filtered channels and catalogs; stored favorites/history are never touched.
  private onParentalLocksChanged(concealmentChanged: boolean, uploadChanged: boolean): void {
    // Relocking can remove rows before the selected channel, even without an upload.
    const previous = concealmentChanged ? PlaylistService.channels : null;
    if (concealmentChanged) {
      PlaylistService.applyCustomization();
      if (previous) this.restoreChannelSelection(previous);
      this.player.syncCurrentIndex(uploadChanged ? 'upload' : 'refresh');
      this.search.invalidateCatalog();
    }
    ProgramGenres.scopeChanged();
    const current = this.viewStack[this.viewStack.length - 1];
    if (current === 'channels' && !previous) this.channelList.render();
    else if (current === 'epg') this.guide.render(uploadChanged);
    else if (current === 'settings' && concealmentChanged) this.settings.refreshCollectionCounts();
    // The search box can be open over another view, or a result's detail over
    // Search, with Search still live behind it.
    if (current === 'search' || this.tabBar.searchOpen || this.search.active) {
      if (concealmentChanged) void this.search.refreshConcealment();
      else this.search.refreshLocks();
    }
    const account = this.activeXtreamAccount();
    if (account && (current === 'movies' || current === 'series')) {
      const view = current === 'movies' ? this.movies : this.series;
      if (!concealmentChanged) view.refreshLocks();
      else if (!ParentalControlService.sessionActive || !view.keepOnLockChange(account)) {
        this.reopenAccountSection(account);
      }
    }
    if (concealmentChanged && current !== 'channels') this.liveLocksStale = true;
    if (concealmentChanged && current === 'player') this.catalogLocksStale = true;
    // The section Search covers reloads once Search closes. One on screen, or
    // under the player, keeps what it shows for the way back.
    const covered = this.viewBeforeSearch;
    if (concealmentChanged && (covered === 'movies' || covered === 'series')
      && this.viewStack.indexOf(covered) < 0) {
      this[covered].deactivate();
    }
    this.sidebar.refresh(uploadChanged);
    ReminderService.refreshParentalCopy();
    this.tabBar?.setParentalLock(ParentalControlService.viewingLock);
    // The lock button came, went, or changed its label, shifting the search box
    // under the panel.
    if (this.historyDropdown?.isOpen) this.openHistoryDropdown();
    if (concealmentChanged) this.livePreview?.refresh();
    // Last: with nothing left to play it leaves the player.
    if (concealmentChanged) this.player.refreshUpNext();
  }

  // The phone remote acts through the same paths as the TV's own remote.
  private createCompanion(): CompanionClient {
    return new CompanionClient({
      press: action => KeyHandler.press(action),
      // The player itself: in the live preview the view, not the player, gets the keys.
      setPaused: paused => this.player.handleAction(paused ? 'pause' : 'play'),
      busy: () => !!Focus.owner()?.modal || this.channelList.isEditing
        || this.isCurrentView('parental-controls'),
      section: () => this.companionSection(),
      openSection: section => this.openCompanionSection(section),
      playChannel: (index) => {
        this.tabBar.blur();
        this.playChannel(index);
      },
      playCatchup: (index, catchup) => {
        this.tabBar.blur();
        this.playChannel(index, catchup);
      },
      stepChannel: (up) => {
        this.tabBar.blur();
        if (up) this.player.channelUp();
        else this.player.channelDown();
      },
      setFavorite: (channel, on) => {
        const favorites = StorageService.getFavorites();
        if (favorites.includes(favoriteKey(channel, favorites)) !== on) this.toggleChannelFavorite(channel);
      },
      skipEpisode: next => this.player.skipEpisode(next ? 1 : -1),
      seekState: () => this.player.seekState(),
      setWatchlist: (account, kind, item, on) => this.setWatchlistFromPhone(account, kind, item, on),
      seekTo: position => this.player.seekFromPhone(position),
      account: () => this.activeXtreamAccount(),
      openMovie: (account, vod) => {
        this.showCatalogFromPhone('movies');
        this.movies.openAndPlay(account, vod, () => this.switchSection('movies'), () => this.isCurrentView('movies'))
          .catch((err) => log.error(
            'Open movie failed',
            'event=xtream.view.open.failed',
            'operation=movie_phone',
            err,
          ));
      },
      openSeries: (account, item) => {
        this.showCatalogFromPhone('series');
        this.series.openItem(account, item, () => this.switchSection('series'))
          .catch((err) => log.error(
            'Open series failed',
            'event=xtream.view.open.failed',
            'operation=series_phone',
            err,
          ));
      },
      playing: () => this.player.playingSummary(),
      previousChannel: () => this.player.previousLiveChannelKey(),
      audioTracks: () => this.player.getAudioTracks(),
      selectAudioTrack: index => this.player.selectAudioTrack(index),
      subtitleTracks: () => this.player.getSubtitleTracks(),
      selectSubtitleTrack: index => this.player.selectSubtitleTrack(index),
      aiReady: () => LlmService.isReady(COMPANION_ASK_FEATURE),
      reminderToast: set => showToast(t(set ? 'epg.reminderSet' : 'epg.reminderRemoved')),
    });
  }

  private companionSection(): CompanionSection | null {
    const view = this.viewStack[this.viewStack.length - 1];
    if (view === 'player') return null;
    return sectionForView(view);
  }

  // As the title's own Watchlist button does, toast and all.
  private setWatchlistFromPhone(
    account: PlaylistEntry,
    kind: 'movie' | 'series',
    item: VodItem | SeriesItem,
    on: boolean,
  ): 'added' | 'removed' | 'full' | 'same' {
    const listKind = kind === 'movie' ? 'vod' : 'series';
    const id = kind === 'movie' ? (item as VodItem).streamId : (item as SeriesItem).seriesId;
    if (StorageService.isWatchlisted(account.id, listKind, id) === on) return 'same';
    const result = StorageService.toggleWatchlist({
      accountId: account.id,
      kind: listKind,
      itemId: id,
      name: item.name,
      poster: item.poster,
      rating: item.rating,
      categoryId: item.categoryId,
      categoryIds: item.categoryIds,
      ...(kind === 'movie' ? { containerExtension: (item as VodItem).containerExtension } : {}),
      addedAt: Date.now(),
    });
    showToast(t(result === 'full' ? 'catalog.watchlistFull'
      : result === 'added' ? 'catalog.watchlistAdded' : 'catalog.watchlistRemoved'));
    const view = kind === 'movie' ? this.movies : this.series;
    if (this.isCurrentView(kind === 'movie' ? 'movies' : 'series')) view.refreshPlaybackState();
    return result;
  }

  // A section the phone opens is chosen, as OK on its tab chooses it.
  private openCompanionSection(section: NavSection | 'settings'): void {
    this.tabBar.blur();
    this.enterSection(section, 'key', true);
  }

  // A title the phone opens leaves whatever showed, as a section switch does.
  private showCatalogFromPhone(section: 'movies' | 'series'): void {
    this.tabBar.blur();
    if (this.channelList.isEditing) this.channelList.exitEditMode();
    if (section !== 'movies') this.movies.deactivate();
    if (section !== 'series') this.series.deactivate();
    this.search.deactivate();
    this.searchDetailViews.clear();
    this.viewBeforeSearch = null;
    this.player.stop();
    this.tabBar.setActive(section);
    this.showView(section);
  }

  private playChannel(index: number, catchup?: CatchupInfo, scope: ChannelScope | null = null): void {
    this.player.play(index, catchup, scope, false);
  }

  private bindReminderLifecycle(): void {
    setInterval(() => this.scanReminders(), CONFIG.REMINDER_SCAN_INTERVAL);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.scanReminders();
    });
    // "Watch now" on a dev-mode reminder alert relaunches us with a channel key.
    document.addEventListener('webOSRelaunch', (e) => {
      this.handleLaunchParams((e as CustomEvent).detail);
    });
  }

  private coldLaunchParams(): unknown {
    const w = window as unknown as { PalmSystem?: { launchParams?: string } };
    return w.PalmSystem?.launchParams;
  }

  private handleLaunchParams(raw: unknown): void {
    const idx = ReminderService.resolveLaunchChannel(raw);
    if (idx >= 0) {
      log.info('Reminder launch — tuning channel index', idx);
      this.playChannel(idx);
      return;
    }
    const concealed = ReminderService.resolveConcealedLaunchChannel(raw);
    if (concealed) this.playConcealedReminder(concealed.key, concealed.channel);
  }

  // The PIN prompt keeps the hidden channel's name out, as the notification did.
  private playConcealedReminder(key: string, channel: Channel): void {
    log.info('Concealed reminder channel requested', 'event=parental.reminder.concealed',
      `channel=${key}`);
    ParentalControlService.authorize({ ...liveParentalRequest(channel, 'reminder'), label: '' }, () => {
      // The unlock reveals the channel, but lists rebuild only after this runs.
      PlaylistService.applyCustomization();
      const revealed = PlaylistService.channels.indexOf(channel);
      const index = revealed >= 0 ? revealed : ReminderService.resolveChannelIndex(key, channel.playlistIds);
      if (index >= 0) this.playChannel(index);
      else {
        log.warn('Unlocked reminder channel is missing', 'event=parental.reminder.missing',
          `channel=${key}`);
      }
    });
  }

  private scanReminders(): void {
    ReminderService.prune();
    // Dev mode: the interactive system alert is the single notification path,
    // so skip the in-app prompt (prune still runs to clean up ended reminders).
    if (ReminderService.devMode) return;
    // A prompt left open past its program closes as if canceled.
    if (this.reminderPrompt.visible && Date.now() >= this.reminderPromptEnds) this.reminderPrompt.handleAction('back');
    this.showNextReminder();
  }

  private showNextReminder(): void {
    if (this.reminderPrompt.visible) return;
    const due = ReminderService.dueNow();
    const r = due[0];
    if (!r) return;
    const target = ReminderService.resolveReminder(r);
    if (!target) return;
    const concealed = !PlaylistService.channels.includes(target);
    this.reminderPromptEnds = r.stopMs;
    this.reminderPrompt.show(
      truncate(r.title, CONFIG.REMINDER.TITLE_MAX),
      truncate(r.channelName, CONFIG.REMINDER.CHANNEL_MAX),
      {
      onConfirm: () => {
        const current = ReminderService.resolveReminder(r);
        if (current) {
          ReminderService.remove(r.channelKey, r.startMs);
          const idx = PlaylistService.channels.indexOf(current);
          if (idx >= 0) this.playChannel(idx);
          else this.playConcealedReminder(r.channelKey, current);
        }
        this.showNextReminder();
      },
      onCancel: () => {
        ReminderService.remove(r.channelKey, r.startMs);
        if (this.viewStack[this.viewStack.length - 1] === 'reminders') {
          this.reminderManager.open();
        }
        this.showNextReminder();
      },
    }, concealed);
  }

  // The one answer to "who gets the next key": handleKey routes by the owner,
  // the key diagnostic timeline names it, and FocusRing lets only its root
  // show a ring. A "button does nothing" report is usually an unexpected
  // owner. Prompts, the tab bar, the sidebar, and the player's overlays push
  // themselves while shown (the player view still routes the menu's and the
  // subtitle search's keys); below them the shown view owns the keys.
  private initFocusScopes(): void {
    const current = () => this.viewStack[this.viewStack.length - 1];
    const views: Record<ViewName, FocusScope> = {
      epg: this.guide.focusScope,
      channels: this.channelList.focusScope,
      settings: this.settings.focusScope,
      'parental-controls': this.parentalControls.focusScope,
      movies: this.movies.focusScope,
      series: this.series.focusScope,
      search: this.search.focusScope,
      reminders: this.reminderManager.focusScope,
      player: Focus.register({
        id: 'view.player', root: this.views.player, defaultKey: () => null, leaveFor: { up: 'tabbar' },
        // The same pointer move can dismiss a panel and land on an OSD control.
        onAcquire: () => Focus.hoverPointerIn(views.player),
      }),
    };
    Focus.setBase(() => views[current()] ?? null);
    Focus.install();
  }

  // Up off a view's top edge: the keys go wherever the owner hands them.
  private leaveUp(): void {
    Focus.owner()?.leave('up');
  }

  private handleKey(action: Action, event?: NumberEvent): void {
    this.userActions++;
    const currentView = this.viewStack[this.viewStack.length - 1];
    const owner = Focus.owner();

    log.debug('Key routed', 'event=key.action', `action=${action}`,
      `view=${currentView}`, `owner=${owner?.id ?? 'none'}`,
      `number=${event ? String(event.number) : 'none'}`);

    // The digit OSD is body-mounted and outlives every view, so an abandoned
    // or committed entry must be cleared before a modal gets a chance to
    // swallow this.
    if (action === 'number_cancel') {
      hideNumberEntry();
      return;
    }
    if (action === 'number') hideNumberEntry();

    // Stop is for the picture under the tab bar, which has no use for it.
    if (action === 'stop' && owner?.id === 'tabbar' && this.livePreview.handleAction(action)) return;
    // The scope that owns the keys (by tier, then latest push) takes them first.
    if (owner?.handle(action, event)) return;
    if (currentView === 'player' && this.player.handleOsdKey(action)) return;

    // Direct channel entry: echo the digits while KeyHandler buffers them, in
    // the two views that act on them (the guide and prompts ignore numbers).
    if (action === 'number_input') {
      if (currentView === 'channels' || currentView === 'player') {
        showNumberEntry(event?.digits ?? '');
      }
      return;
    }

    // The manager owns its color keys (Lock all, Clear exceptions).
    if (currentView === 'parental-controls') {
      this.parentalControls.handleAction(action);
      return;
    }

    // Global shortcuts
    // While the channel list is in edit mode the color keys belong to the editor.
    const editingChannels = currentView === 'channels' && this.channelList.isEditing;
    if (action === 'red' && currentView !== 'epg' && !editingChannels) {
      this.sidebar.hide();
      this.menu.hide();
      if (!this.livePreview.keepForGuide()) this.player.stop();
      this.leaveSearchBoxFor('epg');
      this.openGuide();
      return;
    }
    if (action === 'blue' && currentView !== 'settings' && !editingChannels) {
      if (currentView === 'epg') this.guide.deactivateFilters();
      this.sidebar.hide();
      this.menu.hide();
      this.player.stop();
      this.leaveSearchBoxFor('settings');
      this.settings.render();
      this.showView('settings');
      return;
    }
    if (action === 'green' && currentView === 'player' && (this.sidebar.visible || this.menu.visible)) {
      this.togglePlayingFavorite();
      return;
    }
    if (action === 'yellow' && currentView === 'player') {
      this.player.showOSD();
      return;
    }

    if (currentView === 'player' && (this.sidebar.visible || this.menu.visible)
        && (action === 'back' || ((action === 'left' || action === 'right') && this.player.playbackOsdVisible()))) {
      // One key dismisses one layer, never also starting a seek underneath it.
      if (this.sidebar.visible) {
        if (!this.sidebar.handleBack()) this.sidebar.hide();
      } else if (action !== 'back' || !this.menu.handleBack()) {
        this.menu.hide();
      }
      this.player.onPanelDismissedByKey();
      return;
    }

    // Back handling
    if (action === 'back') {
      if (currentView === 'player') {
        if (!this.player.cancelScrub() && !this.player.hideOsdForBack()
            && !this.livePreview.returnToGuide() && !this.livePreview.returnFromFullscreen(true)) {
          this.player.handleAction('back');
        }
        return;
      }
      if (currentView === 'movies') { this.movies.handleAction('back'); return; }
      if (currentView === 'series') { this.series.handleAction('back'); return; }
      if (currentView === 'search') { this.search.handleAction('back'); return; }
      if (currentView === 'epg') {
        if (this.guide.isFilterOpen) {
          this.guide.handleAction('back');
          return;
        }
        this.guide.deactivateFilters();
        this.tabBar.setActive('live');
        this.channelList.render();
        this.showView('channels', false, true);
        return;
      }
      if (currentView === 'settings') {
        if (this.settings.dismissDropdown()) return;
        this.tabBar.setActive('live');
        this.channelList.render();
        this.showView('channels');
        return;
      }
      if (currentView === 'reminders') {
        this.reminderManager.handleAction('back');
        return;
      }
      if (currentView === 'channels') {
        if (this.livePreview.handleBack()) return;
        if (this.channelList.handleBack()) return;
        const now = Date.now();
        if (now - this.backPressTime < 3000) {
          void this.exitApp();
        } else {
          this.backPressTime = now;
          showToast(t('app.exitHint'));
        }
        return;
      }
    }

    // The first key into a section the pointer entered only shows its focus:
    // it must not act on an item nobody has seen yet.
    if (FocusRing.revealForKey(action)) return;

    // Delegate to active view
    switch (currentView) {
      case 'channels': {
        if (this.livePreview.handleAction(action)) break;
        const moved = this.channelList.handleAction(action, event);
        if (action === 'up' && !moved) this.leaveUp();
        break;
      }
      case 'movies':
        this.movies.handleAction(action);
        break;
      case 'series':
        this.series.handleAction(action);
        break;
      case 'search':
        this.search.handleAction(action);
        break;
      case 'player':
        if (this.player.isVod()) {
          if (this.menu.visible) {
            if (action === 'up' || action === 'down' || action === 'select') this.menu.handleAction(action);
            else if (action === 'left' || action === 'right') this.menu.hide();
          } else if (action === 'right' && this.player.vodRightOpensMenu()) {
            this.menu.show();
          } else {
            this.player.handleAction(action, event);
          }
          break;
        }
        if ((action === 'left' || action === 'right') && this.player.playbackOsdVisible()) {
          this.player.handleAction(action, event);
          break;
        }
        if (action === 'left') {
          if (this.menu.visible) this.menu.hide();
          else if (this.sidebar.visible) this.sidebar.handleAction(action);
          else this.sidebar.show();
        } else if (action === 'right') {
          if (this.sidebar.visible) this.sidebar.handleAction(action);
          else if (this.menu.visible) this.menu.hide();
          else this.menu.show();
        } else if (this.sidebar.visible && (
          action === 'up' || action === 'down' ||
          action === 'channel_up' || action === 'channel_down' ||
          action === 'select'
        )) {
          this.sidebar.handleAction(action);
        } else if (this.menu.visible && (
          action === 'up' || action === 'down' || action === 'select'
        )) {
          this.menu.handleAction(action);
        } else {
          this.player.handleAction(action, event);
        }
        break;
      case 'epg':
        if (this.livePreview.handleAction(action)) break;
        this.guide.handleAction(action, event);
        break;
      case 'settings':
        if (action === 'back') {
          this.channelList.render();
          this.showView('channels');
        } else if (!this.settings.handleAction(action) && action === 'up') {
          this.leaveUp();
        }
        break;
      case 'reminders':
        this.reminderManager.handleAction(action);
        break;
    }
  }

  private initSidebarTrigger(): void {
    document.addEventListener('nav:pointermove', (event: Event) => {
      const e = (event as CustomEvent<{ clientX: number; clientY: number }>).detail;
      const target = event.target instanceof Element ? event.target : null;
      const currentView = this.viewStack[this.viewStack.length - 1];
      if (currentView !== 'player') return;

      // Leave room to approach and overshoot Up Next without opening either edge panel.
      if (e.clientX >= 960 && e.clientY >= 540 && this.player.upNextPromptVisible()) return;

      const osd = $('#player-osd', this.views.player);
      const osdRect = osd?.getBoundingClientRect();
      const overOsd = !!osd && !osd.classList.contains('hidden') && !!osdRect
        && e.clientY >= osdRect.top;

      // VOD (movies/series) has no channels and no live menu — only the OSD
      // (title + seek bar) is pointer-revealable; suppress the channel sidebar
      // and the live player menu.
      const vod = this.player.isVod();
      // A modal over the player, such as the subtitle sync adjuster, keeps
      // the edge panels shut.
      const modal = !!Focus.owner()?.modal;

      // Protect the full-width area beside and below the OSD too: its edge
      // controls sit next to margins where an imprecise cursor can open a panel.
      const overTabs = !!target?.closest('.player-sidebar .sidebar-tabs');
      if (!overOsd && !vod && !modal && e.clientX < 80 && !this.menu.visible) {
        this.sidebar.show();
        this.sidebar.handlePointerMove(e.clientX, false, overTabs);
      } else if (this.sidebar.visible) {
        const overSidebar = !!target?.closest('.player-sidebar');
        const delayingDismiss = this.sidebar.handlePointerMove(e.clientX, overSidebar, overTabs);
        if (!delayingDismiss && !overSidebar
            && e.clientX > this.sidebar.pointerDismissX && !this.sidebar.keyboardOn) {
          // Never dismiss while the keyboard is on — the pointer naturally
          // leaves the sidebar on its way to the on-screen keyboard.
          this.sidebar.hide();
        }
      }

      // Right menu. Live/catch-up and VOD alike; for VOD it shows the VOD action
      // set (Info, Settings) plus any audio/subtitle tracks — the channel rows
      // are hidden, so it's never empty.
      if (!overOsd && !modal && e.clientX > 1840 && !this.sidebar.visible) {
        this.menu.show();
      } else if (this.menu.visible) {
        const overMenu = !!target?.closest('.player-menu');
        if (overMenu) {
          this.menu.resetTimer();
        } else if (e.clientX < 1540) {
          this.menu.hide();
        }
      }

      // Bottom OSD info bar
      if (e.clientY > 900 && !this.sidebar.visible && !this.menu.visible) {
        if (this.player.playbackOsdVisible()) this.player.resetOsdTimer();
        else this.player.showOSD();
      }
    });
  }

  private onMenuAction(action: Action): void {
    if (action === 'green') {
      this.togglePlayingFavorite();
    } else if (action === 'yellow') {
      this.player.showOSD();
    } else {
      this.handleKey(action);
    }
  }

  private togglePlayingFavorite(): void {
    const ch = this.player.getCurrentChannel();
    if (!ch) return;
    this.toggleChannelFavorite(ch);
  }

  private toggleChannelFavorite(ch: Channel): void {
    toggleChannelFavorite(ch);
    const favorites = StorageService.getFavorites();
    showToast(favorites.includes(favoriteKey(ch, favorites))
      ? t('channel.favoriteAdded', { name: ch.name })
      : t('channel.favoriteRemoved', { name: ch.name }));
    this.channelList.render();
    this.sidebar.refresh();
  }


  private async onSettingsSaved(action: SaveAction): Promise<void> {
    if (action === 'edit-channels') {
      this.tabBar.setActive('live');
      this.showView('channels');
      this.channelList.render();
      this.channelList.enterEditMode('builtin:all');
      return;
    }
    if (action === 'reset') {
      XtreamEpg.clear();
      await clearAllCachedData();
      await StorageService.clearUserData();
      StorageService.clearAll();
      log.info(
        'App reset completed',
        'event=persistence.reset.completed',
        'operation=clear',
      );
      location.reload();
      return;
    }
    if (action !== 'cancel') {
      const locale = resolveLocale(StorageService.getLocalePreference());
      if (locale !== getLocale()) {
        setLocale(locale);
        this.tabBar.refresh();
        ReminderService.reschedulePending();
      }
      // Republish on 'apply' too: subtitle credentials and other display-only
      // settings never reach the phone page otherwise. Advisory, so it never
      // holds up closing Settings.
      void SetupClient.publishState();
    }
    if (action === 'reload') {
      // A phone change can reload under the player or a pending unlock:
      // a hidden player keeps its audio, and its panels or the unlock would
      // come back over the reloaded list.
      this.parentalPinPrompt.dismiss();
      this.sidebar.hide();
      this.menu.hide();
      this.player.stop();
      this.search.invalidateCatalog();
      this.companion?.listsChanged();
      await Promise.all([clearCachedPlaylist(), clearCachedCatalog()]);
      this.showView('channels');
      await this.loadData(true);
      return;
    }
    // 'apply': only display settings changed — re-apply + re-render, no re-fetch.
    if (action === 'apply') {
      this.search.invalidateCatalog();
      this.companion?.listsChanged();
      this.applyDisplayTz();
      this.guide.resetDay();
      // The playlist tabs and the account menu show a source's new name.
      PlaylistService.buildPlaylistTabs();
      this.tabBar.setAccounts(
        StorageService.getPlaylists().filter(isEnabledXtreamAccount), this.activeXtreamAccount()?.id ?? '');
      // A running load schedules both once its channels are all in.
      if (!this.loadingData) {
        this.epgRefresher.schedule();
        this.playlistRefresher.schedule();
      }
    }
    this.channelList.render();
    this.showView('channels');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  installGlobalErrorHandlers();
  logEnvironment(CONFIG.VERSION);
  const app = new App();
  app.init().catch(err => log.error('App init failed:', err));
});
