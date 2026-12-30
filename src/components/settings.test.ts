// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import ISO6391 from 'iso-639-1';
import type { Channel, ChannelCycleMode, GuideLayout, ManualEpgSource, PlaylistEntry, TzMode, XtreamLiveCategorySnapshot } from '../types';
import type { AnimationMode } from '../services/motion-service';
import type { VideoQuality } from '../utils/video-quality';
import type { XtreamAccountInfo, XtreamLiveCategory } from '../services/xtream-client';
import type { ChannelHealthService, ChannelHealthSummary } from '../services/channel-health';
import type { ServiceInfo } from '../services/setup-client';
import type { CustomTheme } from '../config/custom-theme';
import type { LlmCapabilities, LlmConfig } from '../services/llm/types';

const {
  state,
  storageMock,
  cacheMock,
  themeMock,
  toastMock,
  setupMock,
  uploadMock,
  xtreamMock,
  healthMock,
  motionMock,
  llmMock,
} = vi.hoisted(() => {
  const state = {
    // Message overrides, so a test can feed markup through a translation.
    messages: {} as Record<string, string>,
    playlists: [] as {
      id?: string;
      name: string;
      url: string;
      source?: 'upload' | 'url' | 'xtream';
      enabled?: boolean;
      count?: number;
      xtream?: {
        username: string;
        password: string;
        liveCategories?: { mode: 'include' | 'exclude'; ids: string[] };
      };
    }[],
    manualEpgSources: [] as ManualEpgSource[],
    autoPlay: false,
    livePreview: false,
    animationMode: 'reduced' as AnimationMode,
    theme: 'midnight' as string,
    customThemes: [] as CustomTheme[],
    overlayStyle: 'dark' as string,
    textSize: '100' as string,
    tzMode: 'device' as TzMode,
    channelCycleMode: 'global' as ChannelCycleMode,
    liveReconnectAttempts: 3,
    headerPlayback: 'luna' as 'off' | 'luna' | 'proxy',
    videoQuality: 'auto' as VideoQuality,
    numberEntryOsdTimeoutMs: 1200,
    playerOsdTimeoutMs: 5000,
    playlistRefreshHours: 6,
    epgRefreshHours: 6,
    xtreamCatalogRefreshHours: 6,
    showHidden: false,
    tzOffset: null as number | null,
    epgOffsets: {} as Record<string, number>,
    locale: 'system' as const,
    onlineSubtitles: {
      preferredLanguage: '',
      subdl: { apiKey: '' },
      opensubtitles: { apiKey: '', username: '', password: '', token: '', tokenTs: 0 },
      assrt: { apiKey: '' },
    },
    trackLanguages: { audioLanguage: '', hideSameLanguageSubtitles: true, tmdbApiKey: '' },
    llm: null as unknown as LlmConfig,
  };
  return {
    state,
    llmMock: {
      usageToday: vi.fn(() => ({
        day: '2026-01-01',
        features: { f1: { requests: 3, inputTokens: 1200, outputTokens: 34 } } as Record<string, { requests: number; inputTokens: number; outputTokens: number }>,
      })),
      testConnection: vi.fn<(config: LlmConfig) => Promise<{ models: string[]; capabilities: unknown; contextTokens?: number }>>(),
      listModels: vi.fn<(config: LlmConfig) => Promise<string[]>>(),
    },
    cacheMock: {
      clearAllCachedData: vi.fn(async () => {}),
      getCacheUsage: vi.fn(async () => ({
        total: { bytes: 438 * 1024 * 1024, entries: 12 },
        categories: {
          playlist: { bytes: 19 * 1024 * 1024, entries: 1 },
          epg: { bytes: 92 * 1024 * 1024, entries: 2 },
          catalog: { bytes: 286 * 1024 * 1024, entries: 7 },
          subtitle: { bytes: 41 * 1024 * 1024, entries: 2 },
          health: { bytes: 0, entries: 0 },
          search: { bytes: 3 * 1024 * 1024, entries: 2 },
          ai: { bytes: 0, entries: 0 },
        },
        budgetBytes: 1024 * 1024 * 1024 as number | null,
        originUsageBytes: null,
        quotaBytes: null,
      })),
    },
    themeMock: {
      previewTheme: vi.fn(), applyTheme: vi.fn(), initTheme: vi.fn(), applyTextSize: vi.fn(),
      installCustomThemes: vi.fn(), setDraftTheme: vi.fn(), readPresetVars: vi.fn(() => ({})),
      DRAFT_THEME_ID: 'custom-draft',
    },
    motionMock: {
      applyAnimationMode: vi.fn(),
    },
    storageMock: {
      getPlaylists: vi.fn(() => state.playlists),
      getManualEpgSources: vi.fn(() => state.manualEpgSources.map(source => ({
        ...source,
        playlistIds: source.playlistIds.slice(),
      }))),
      getAutoPlay: vi.fn(() => state.autoPlay),
      getLivePreview: vi.fn(() => state.livePreview),
      getAnimationMode: vi.fn(() => state.animationMode),
      getTheme: vi.fn(() => state.theme),
      getCustomThemes: vi.fn(() => state.customThemes.map(theme => ({ ...theme }))),
      setCustomThemes: vi.fn((themes: CustomTheme[]) => { state.customThemes = themes; return true; }),
      getOverlayStyle: vi.fn(() => state.overlayStyle),
      getTextSize: vi.fn(() => state.textSize),
      getTzMode: vi.fn(() => state.tzMode),
      getGuideLayout: vi.fn((): GuideLayout => 'schedule'),
      getChannelCycleMode: vi.fn(() => state.channelCycleMode),
      getLiveReconnectAttempts: vi.fn(() => state.liveReconnectAttempts),
      getHeaderPlayback: vi.fn(() => state.headerPlayback),
      getVideoQuality: vi.fn(() => state.videoQuality),
      getNumberEntryOsdTimeoutMs: vi.fn(() => state.numberEntryOsdTimeoutMs),
      getUpNextTiming: vi.fn(() => 'after'),
      setUpNextTiming: vi.fn(),
      getPlayerOsdTimeoutMs: vi.fn(() => state.playerOsdTimeoutMs),
      getPlaylistRefreshIntervalHours: vi.fn(() => state.playlistRefreshHours),
      getEpgRefreshIntervalHours: vi.fn(() => state.epgRefreshHours),
      getXtreamCatalogRefreshIntervalHours: vi.fn(
        () => state.xtreamCatalogRefreshHours,
      ),
      getEpgTzOffset: vi.fn(() => state.tzOffset),
      getEpgOffsets: vi.fn(() => ({ ...state.epgOffsets })),
      getLocalePreference: vi.fn(() => state.locale),
      getOnlineSubtitleConfig: vi.fn(() => state.onlineSubtitles),
      getTrackLanguageConfig: vi.fn(() => state.trackLanguages),
      setTrackLanguageConfig: vi.fn((cfg: typeof state.trackLanguages) => { state.trackLanguages = cfg; return true; }),
      getLlmConfig: vi.fn(() => state.llm),
      setLlmConfig: vi.fn((config: LlmConfig) => { state.llm = config; return true; }),
      getSelectedXtreamAccountId: vi.fn((): string | null => null),
      setSelectedXtreamAccountId: vi.fn(),
      getLiveCategorySnapshot: vi.fn(() => null),
      setLiveCategorySnapshot: vi.fn(),
      getShowHiddenChannels: vi.fn(() => state.showHidden),
      setShowHiddenChannels: vi.fn((v: boolean) => { state.showHidden = v; }),
      getChannelCustomization: vi.fn(() => null),
      setChannelCustomization: vi.fn(),
      clearChannelCustomization: vi.fn(),
      setPlaylists: vi.fn<(playlists: PlaylistEntry[]) => boolean>(() => true),
      setManualEpgSources: vi.fn((sources: ManualEpgSource[]) => {
        state.manualEpgSources = sources.map(source => ({
          ...source,
          playlistIds: source.playlistIds.slice(),
        }));
        return true;
      }),
      setAutoPlay: vi.fn(),
      setLivePreview: vi.fn((value: boolean) => { state.livePreview = value; }),
      setAnimationMode: vi.fn((value: AnimationMode) => { state.animationMode = value; }),
      setTheme: vi.fn((id: string) => { state.theme = id; }),
      setOverlayStyle: vi.fn((s: string) => { state.overlayStyle = s; }),
      setTextSize: vi.fn((s: string) => { state.textSize = s; }),
      setTzMode: vi.fn(),
      setGuideLayout: vi.fn(),
      setChannelCycleMode: vi.fn((m: ChannelCycleMode) => { state.channelCycleMode = m; }),
      setHeaderPlayback: vi.fn((mode: 'off' | 'luna' | 'proxy') => { state.headerPlayback = mode; }),
      setVideoQuality: vi.fn((quality: VideoQuality) => { state.videoQuality = quality; }),
      setLiveReconnectAttempts: vi.fn((attempts: number) => {
        state.liveReconnectAttempts = attempts;
      }),
      setNumberEntryOsdTimeoutMs: vi.fn((timeout: number) => {
        state.numberEntryOsdTimeoutMs = timeout;
      }),
      setPlayerOsdTimeoutMs: vi.fn((timeout: number) => {
        state.playerOsdTimeoutMs = timeout;
      }),
      setPlaylistRefreshIntervalHours: vi.fn((hours: number) => {
        state.playlistRefreshHours = hours;
      }),
      setEpgRefreshIntervalHours: vi.fn((hours: number) => {
        state.epgRefreshHours = hours;
      }),
      setXtreamCatalogRefreshIntervalHours: vi.fn((hours: number) => {
        state.xtreamCatalogRefreshHours = hours;
      }),
      setEpgOffsets: vi.fn((offsets: Record<string, number>) => {
        state.epgOffsets = { ...offsets };
      }),
      migrateCatchupEpgOffsets: vi.fn(),
      setLocalePreference: vi.fn(),
      setOnlineSubtitleConfig: vi.fn((cfg: typeof state.onlineSubtitles) => { state.onlineSubtitles = cfg; return true; }),
      remove: vi.fn(),
      clearRecentlyWatched: vi.fn(),
      clearWatchlist: vi.fn(),
      clearResumeList: vi.fn(),
      getResumeList: vi.fn((_accountId: string): unknown[] => []),
      getWatchlist: vi.fn((_accountId: string, _kind: 'vod' | 'series'): unknown[] => []),
    },
    toastMock: { showToast: vi.fn() },
    setupMock: {
      // Default to "service unreachable" so render's async refreshSetupInfo is a
      // no-op for existing tests. Tests can override via mockResolvedValueOnce.
      getInfo: vi.fn(async (): Promise<ServiceInfo | null> => null),
      resetPairing: vi.fn(async (): Promise<boolean> => true),
    },
    uploadMock: {
      remove: vi.fn(async () => true),
      reconcile: vi.fn(async () => undefined),
    },
    // Default to "unverifiable" so a stray Check is inert; tests opt in with
    // mockResolvedValueOnce. Never touches the network.
    xtreamMock: {
      getAccountInfo: vi.fn(async (): Promise<XtreamAccountInfo | null> => null),
      getLiveCategories: vi.fn(async (): Promise<XtreamLiveCategory[]> => []),
    },
    healthMock: {
      getSummary: vi.fn((channels: unknown[]) => ({
        total: channels.length,
        unknown: channels.length,
        healthy: 0,
        suspect: 0,
        unavailable: 0,
      })),
      checkAll: vi.fn(async (
        _channels: Channel[],
        _options?: Parameters<typeof ChannelHealthService.checkAll>[1],
      ): Promise<ChannelHealthSummary> => ({
        total: 0,
        unknown: 0,
        healthy: 0,
        suspect: 0,
        unavailable: 0,
      })),
      reset: vi.fn(),
    },
  };
});

vi.mock('../services/storage-service', () => ({
  NUMBER_ENTRY_OSD_TIMEOUT_MS_OPTIONS: [1200, 1800, 2500, 3000, 3500],
  LIVE_RECONNECT_ATTEMPT_OPTIONS: [0, 1, 2, 3, 4, 5, -1],
  UP_NEXT_TIMING_OPTIONS: ['off', 'after', '30', '60', '120', '180', '300'],
  PLAYER_OSD_TIMEOUT_MS_OPTIONS: [3000, 5000, 8000, 10000, 12000],
  REFRESH_INTERVAL_HOUR_OPTIONS: [0, 1, 3, 6, 12, 24],
  XTREAM_CATALOG_REFRESH_HOUR_OPTIONS: [1, 3, 6, 12, 24],
  StorageService: storageMock,
}));
vi.mock('../services/theme-service', () => themeMock);
vi.mock('../services/llm/llm-service', () => ({ LlmService: llmMock }));
vi.mock('../services/motion-service', () => ({
  ANIMATION_MODES: ['essential', 'reduced', 'full'],
  applyAnimationMode: motionMock.applyAnimationMode,
}));
vi.mock('../services/idb-cache', () => cacheMock);
vi.mock('./toast', () => ({ showToast: toastMock.showToast }));
vi.mock('../services/xtream-client', () => ({
  createXtreamClient: () => ({
    getAccountInfo: xtreamMock.getAccountInfo,
    getLiveCategories: xtreamMock.getLiveCategories,
  }),
}));
vi.mock('../services/upload-client', () => ({
  UploadClient: uploadMock,
  uploadIdFromUrl: (url: string) => {
    const m = url.match(/\/uploads\/([^/]+?)(?:\.m3u)?$/i);
    return m ? decodeURIComponent(m[1]) : '';
  },
}));
vi.mock('../services/reminder-service', () => ({
  ReminderService: {
    migrateEpgOffsets: vi.fn(),
    listManageable: vi.fn(() => []),
  },
}));
vi.mock('../services/setup-client', () => ({ SetupClient: setupMock }));
vi.mock('../services/channel-health', () => ({ ChannelHealthService: healthMock }));
vi.mock('../i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../i18n')>();
  return {
    ...actual,
    t: (key: Parameters<typeof actual.t>[0], params?: Parameters<typeof actual.t>[1]) =>
      state.messages[key] ?? actual.t(key, params),
  };
});

import { Settings, liveCategoriesButtonContent } from './settings';
import { setLocale } from '../i18n';
import { PlaylistService } from '../services/playlist-service';
import { EpgService } from '../services/epg-service';
import { channelKey } from '../utils/channel';
import { xtreamEpgUrl } from '../utils/xtream-url';
import { morph } from '../utils/morph';
import { hide, show } from '../utils/dom';
import { Focus } from '../navigation/focus-scope';
import { CONFIG } from '../config';
import { ParentalControlService } from '../services/parental-control';
import { capabilitySignature, defaultLlmConfig } from '../services/llm/config';
import { LlmError } from '../services/llm/client';
import { ProgramGenres } from '../services/program-genres';
import { scopeId } from '../test/scope-id';

let container: HTMLElement;
let onSave: Mock<ConstructorParameters<typeof Settings>[1]>;
let onChannelsChanged: Mock<NonNullable<ConstructorParameters<typeof Settings>[2]>>;
let settings: Settings;

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  state.messages = {};
  state.playlists = [];
  state.manualEpgSources = [];
  state.autoPlay = false;
  state.livePreview = false;
  state.animationMode = 'reduced';
  state.theme = 'midnight';
  state.customThemes = [];
  state.overlayStyle = 'dark';
  state.textSize = '100';
  state.liveReconnectAttempts = 3;
  state.headerPlayback = 'luna';
  state.videoQuality = 'auto';
  state.numberEntryOsdTimeoutMs = 1200;
  state.playerOsdTimeoutMs = 5000;
  state.playlistRefreshHours = 6;
  state.epgRefreshHours = 6;
  state.xtreamCatalogRefreshHours = 6;
  state.epgOffsets = {};
  PlaylistService.epgSources = [];
  PlaylistService.allChannels = [];
  PlaylistService.channels = [];
  storageMock.getSelectedXtreamAccountId.mockReturnValue(null);
  state.onlineSubtitles = {
    preferredLanguage: '',
    subdl: { apiKey: '' },
    opensubtitles: { apiKey: '', username: '', password: '', token: '', tokenTs: 0 },
    assrt: { apiKey: '' },
  };
  state.trackLanguages = { audioLanguage: '', hideSameLanguageSubtitles: true, tmdbApiKey: '' };
  state.llm = { ...defaultLlmConfig(), baseUrl: 'http://ai.test/v1', model: 'm1' };
  vi.clearAllMocks();
  document.body.innerHTML = '';
  container = document.createElement('div');
  document.body.appendChild(container);
  onSave = vi.fn<ConstructorParameters<typeof Settings>[1]>();
  onChannelsChanged = vi.fn<NonNullable<ConstructorParameters<typeof Settings>[2]>>();
  settings = new Settings(container, onSave, onChannelsChanged);
  Focus.setBase(() => settings.focusScope);
});

function click(selector: string): void {
  container.querySelector<HTMLElement>(selector)!
    .dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

afterEach(() => Focus.uninstall());

describe('Settings.render', () => {
  it('keeps one category band across renders and only slides to a neighbor', () => {
    settings.render();
    const band = container.querySelector<HTMLElement>('.settings-nav-band')!;
    expect(band).not.toBeNull();
    const rows = Array.from(container.querySelectorAll<HTMLElement>('.settings-nav-item'));
    rows.forEach((row, i) => Object.defineProperty(row, 'offsetTop', { value: i * 64 }));
    const focus = (i: number) => rows[i].dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    const style = vi.spyOn(window, 'getComputedStyle');
    try {
      focus(0);
      style.mockClear();
      focus(1);
      expect(style).not.toHaveBeenCalledWith(band);
      focus(3);
      expect(style).toHaveBeenCalledWith(band);
      expect(band.style.transform).toBe('translate3d(0px, 192px, 0px)');
      settings.render();
      expect(container.querySelector('.settings-nav-band')).toBe(band);
    } finally {
      style.mockRestore();
    }
  });

  it('renders the category sidebar with General first', () => {
    settings.render();
    const labels = Array.from(container.querySelectorAll('.settings-nav-item'))
      .map((item) => item.textContent?.trim());
    expect(labels).toEqual([
      'General',
      'Sources',
      'Program Guide',
      'Appearance',
      'Playback',
      'Audio & Subtitles',
      'AI Features',
      'Advanced',
      'Data Management',
    ]);
    const navOrder = Array.from(container.querySelectorAll<HTMLElement>('.settings-nav-item'))
      .map(item => item.dataset.settingsTarget);
    const contentOrder = Array.from(
      container.querySelectorAll<HTMLElement>('.settings-scroll > .settings-category'),
    ).map(item => item.dataset.settingsCategory);
    expect(contentOrder).toEqual(navOrder);
    expect(container.querySelector('.settings-nav-item.active')?.getAttribute('data-settings-target'))
      .toBe('general');
    expect(container.querySelector('.settings-nav-help')?.textContent)
      .toContain('Choose category');
    expect(container.querySelector('.settings-nav-help')?.textContent)
      .toContain('Enter / return');
  });

  it('starts a manual channel health check from the Channels section', async () => {
    PlaylistService.allChannels = [{
      id: 'ch1',
      name: 'Alpha',
      logo: '',
      group: '',
      url: 'http://host/a',
      extras: null,
      playlistIds: [],
      catchup: '',
      catchupSource: '',
      catchupDays: 0,
    }];
    PlaylistService.channels = PlaylistService.allChannels;
    settings.render();

    expect(container.querySelector('.channel-health-summary')?.textContent)
      .toContain('Not checked: 1');
    click('#check-channel-health');

    await vi.waitFor(() => {
      expect(healthMock.checkAll).toHaveBeenCalledWith(
        PlaylistService.allChannels,
        expect.objectContaining({
          signal: expect.any(AbortSignal),
          onProgress: expect.any(Function),
        }),
      );
      expect(toastMock.showToast).toHaveBeenCalledWith('Channel health check complete');
    });
  });

  it('pauses, resumes, and cancels a channel health check', async () => {
    PlaylistService.allChannels = [{
      id: 'ch1',
      name: 'Alpha',
      logo: '',
      group: '',
      url: 'http://host/a',
      extras: null,
      playlistIds: [],
      catchup: '',
      catchupSource: '',
      catchupDays: 0,
    }];
    PlaylistService.channels = PlaylistService.allChannels;
    let options: {
      signal?: AbortSignal;
      waitWhilePaused?: () => Promise<void>;
    } = {};
    let finish = (): void => {};
    healthMock.checkAll.mockImplementationOnce(async (_channels, value) => {
      options = value ?? {};
      await new Promise<void>(resolve => { finish = resolve; });
      return {
        total: 1,
        unknown: 1,
        healthy: 0,
        suspect: 0,
        unavailable: 0,
      };
    });
    settings.render();
    click('#check-channel-health');
    await vi.waitFor(() => expect(container.querySelector('#pause-channel-health')).not.toBeNull());

    click('#pause-channel-health');
    expect(container.querySelector('#pause-channel-health')?.textContent?.trim()).toBe('Continue');
    const resumed = options.waitWhilePaused?.();
    click('#pause-channel-health');
    await resumed;
    expect(container.querySelector('#pause-channel-health')?.textContent?.trim()).toBe('Pause');

    click('#pause-channel-health');
    const cancelled = options.waitWhilePaused?.();
    click('#cancel-channel-health');
    await cancelled;
    expect(options.signal?.aborted).toBe(true);
    finish();
    await vi.waitFor(() => expect(container.querySelector('#check-channel-health')).not.toBeNull());
  });

  it('groups language and time zone under General, with autoplay under Playback', () => {
    settings.render();
    expect(container.querySelectorAll('.settings-section > .settings-section-title'))
      .toHaveLength(container.querySelectorAll('.settings-section').length);
    expect(container.querySelector('#app-language')?.closest('[data-settings-category]')
      ?.getAttribute('data-settings-category')).toBe('general');
    expect(container.querySelector('#tz-mode')?.closest('[data-settings-category]')
      ?.getAttribute('data-settings-category')).toBe('guide');
    expect(container.querySelector('#auto-play')?.closest('[data-settings-category]')
      ?.getAttribute('data-settings-category')).toBe('playback');
    expect(container.querySelector('#clear-recently-watched')?.closest('[data-settings-category]')
      ?.getAttribute('data-settings-category')).toBe('data');
    expect(container.querySelector('#settings-general')?.textContent).not.toContain('Display');
    expect(container.querySelector('.settings-section .settings-section')).toBeNull();
  });

  it('opens reminder management from the count-bearing guide entry', () => {
    const onManageReminders = vi.fn();
    settings.focusScope.dispose();
    settings = new Settings(container, onSave, onChannelsChanged, onManageReminders);
    settings.render();

    expect(container.querySelector('#manage-reminders')?.textContent?.trim())
      .toBe('Manage Reminders (0)');
    click('#manage-reminders');
    expect(onManageReminders).toHaveBeenCalledOnce();
  });

  it('shows an empty hint when there are no playlists', () => {
    settings.render();
    expect(container.querySelector('#playlist-entries .empty-hint')?.textContent).toBe('No playlists added yet');
  });

  it('keeps disabled time correction controls visible before an EPG source is loaded', () => {
    settings.render();

    expect(container.querySelector('#epg-offset-source')).not.toBeNull();
    expect(container.querySelector<HTMLButtonElement>(
      '#epg-offset-source .dropdown-trigger',
    )?.disabled).toBe(true);
    expect(container.querySelectorAll('.epg-offset-stepper button:disabled')).toHaveLength(3);
    expect(container.querySelector('#settings-guide')?.textContent)
      .not.toContain('Load the program guide to discover sources');
  });

  it('places the EPG source dropdown and offset buttons in one control row', () => {
    state.manualEpgSources = [{ url: 'http://host/epg.xml', playlistIds: [] }];
    settings.render();

    const controls = container.querySelector('.epg-offset-controls')!;
    expect(controls.children[0]?.id).toBe('epg-offset-source');
    expect(controls.children[1]?.classList.contains('epg-offset-stepper')).toBe(true);
  });

  it('renders a row per configured playlist with its values', () => {
    state.playlists = [{ name: 'P1', url: 'http://a' }, { name: 'P2', url: 'http://b' }];
    state.manualEpgSources = [{ url: 'http://epg', playlistIds: [] }];
    settings.render();
    const names = Array.from(container.querySelectorAll<HTMLInputElement>('.playlist-name'));
    const urls = Array.from(container.querySelectorAll<HTMLInputElement>('.playlist-url'));
    expect(names.map(n => n.value)).toEqual(['P1', 'P2']);
    expect(urls.map(u => u.value)).toEqual(['http://a', 'http://b']);
    expect(container.querySelector<HTMLInputElement>('.manual-epg-url')!.value)
      .toBe('http://epg');
  });

  it('uses type="url" on URL inputs so the webOS keyboard shows URL keys', () => {
    state.playlists = [
      { id: 'p1', name: 'P1', url: 'http://a', source: 'url' },
      { id: 'x1', name: 'X1', url: 'http://host:8080', source: 'xtream', xtream: { username: 'u', password: 'p' } },
    ];
    state.manualEpgSources = [{ url: 'http://epg', playlistIds: [] }];
    settings.render();
    click('#add-playlist');

    const urlInputs = Array.from(container.querySelectorAll<HTMLInputElement>(
      '.playlist-url, .xtream-url, .manual-epg-url'));
    expect(urlInputs).toHaveLength(4);
    expect(urlInputs.map(input => input.type)).toEqual(['url', 'url', 'url', 'url']);
    expect(container.querySelector<HTMLInputElement>('.playlist-name')!.type).toBe('text');
  });

  it('persists a disabled M3U source without deleting it', () => {
    state.playlists = [{ id: 'p1', name: 'P1', url: 'http://a', source: 'url' }];
    settings.render();
    click('#playlist-entries .source-toggle');
    expect(container.querySelector('#playlist-entries [data-source-entry]')
      ?.classList.contains('source-disabled')).toBe(true);

    click('#save-settings');

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      { id: 'p1', name: 'P1', url: 'http://a', source: 'url', enabled: false },
    ]);
    expect(onSave).toHaveBeenCalledWith('reload');
  });

  it('asks the parental guard before turning a source off, not on', () => {
    const authorize = vi.fn();
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    settings.focusScope.dispose();
    settings = new Settings(
      container, onSave, onChannelsChanged, undefined, undefined, undefined, authorize);
    state.playlists = [{ id: 'p1', name: 'P1', url: 'http://a', source: 'url' }];
    settings.render();
    const entry = () => container.querySelector('#playlist-entries [data-source-entry]')!;

    click('#playlist-entries .source-toggle');
    expect(authorize).toHaveBeenCalledWith('p1', expect.any(Function), true);
    expect(entry().classList.contains('source-disabled')).toBe(false);

    authorize.mock.calls[0][1]();
    expect(entry().classList.contains('source-disabled')).toBe(true);
    click('#playlist-entries .source-toggle');
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(entry().classList.contains('source-disabled')).toBe(false);
  });

  it('reflects the auto-play state on the toggle', () => {
    state.autoPlay = true;
    settings.render();
    expect(container.querySelector('#auto-play .toggle-option.active')!.getAttribute('data-value')).toBe('on');
  });

  it('renders animation, reconnect, and refresh controls under Advanced', () => {
    settings.render();
    const advanced = container.querySelector('#settings-advanced')!;
    expect(advanced.querySelector('.settings-section-title')?.textContent).toBe('Advanced');
    const items = advanced.querySelectorAll('.settings-advanced-row');
    expect(items).toHaveLength(7);
    expect(Array.from(advanced.querySelectorAll('.settings-advanced-group'))
      .map(group => group.textContent?.trim())
      .filter(Boolean))
      .toEqual(['Interface', 'Playback', 'On-screen display', 'Background refresh']);
    expect(items[0].querySelector('.settings-item-title')?.textContent)
      .toBe('Animation mode');
    expect(items[0].querySelector('.settings-advanced-control')?.children)
      .toHaveLength(1);
    expect(Array.from(container.querySelectorAll<HTMLElement>(
      '#animation-mode .toggle-option',
    )).map(option => option.dataset.value))
      .toEqual(['essential', 'reduced', 'full']);
    expect(container.querySelector('#animation-mode .toggle-option.active')
      ?.getAttribute('data-value')).toBe('reduced');
    expect(items[1].querySelector('.settings-item-title')?.textContent)
      .toBe('Live reconnect attempts');
    expect(items[1].querySelector('.settings-advanced-control')?.children).toHaveLength(1);
    expect(container.querySelector('#live-reconnect-attempts')?.getAttribute('data-value'))
      .toBe('3');
    expect(Array.from(container.querySelectorAll<HTMLElement>(
      '#live-reconnect-attempts [data-dropdown-value]',
    )).map(option => option.dataset.dropdownValue))
      .toEqual(['0', '1', '2', '3', '4', '5', '-1']);
    expect(container.querySelector('#live-reconnect-attempts [data-dropdown-value="-1"]')?.textContent?.trim())
      .toBe('Unlimited');
    expect(items[2].querySelector('.settings-item-title')?.textContent)
      .toBe('HTTP headers');
    expect(Array.from(container.querySelectorAll<HTMLElement>(
      '#header-playback .toggle-option',
    )).map(option => option.textContent))
      .toEqual(['Off', 'Media service', 'Local proxy']);
    expect(items[3].querySelector('.settings-item-title')?.textContent)
      .toBe('Number Entry OSD timeout');
    expect(container.querySelector('#number-entry-osd-timeout')?.getAttribute('data-value'))
      .toBe('1200');
    expect(Array.from(container.querySelectorAll<HTMLElement>(
      '#number-entry-osd-timeout [data-dropdown-value]',
    )).map(option => option.textContent))
      .toEqual(['1.2 seconds', '1.8 seconds', '2.5 seconds', '3 seconds', '3.5 seconds']);
    expect(items[4].querySelector('.settings-item-title')?.textContent)
      .toBe('Player OSD auto-hide delay');
    expect(container.querySelector('#player-osd-timeout')?.getAttribute('data-value'))
      .toBe('5000');
    expect(Array.from(container.querySelectorAll<HTMLElement>(
      '#player-osd-timeout [data-dropdown-value]',
    )).map(option => option.textContent))
      .toEqual(['3 seconds', '5 seconds', '8 seconds', '10 seconds', '12 seconds']);
    expect(container.querySelector('#playlist-refresh-interval')
      ?.getAttribute('data-value')).toBe('6');
    expect(container.querySelector('#epg-refresh-interval')
      ?.getAttribute('data-value')).toBe('6');
    expect(Array.from(container.querySelectorAll<HTMLElement>(
      '#playlist-refresh-interval [data-dropdown-value]',
    )).map(option => option.dataset.dropdownValue))
      .toEqual(['0', '1', '3', '6', '12', '24']);
    expect(Array.from(container.querySelectorAll<HTMLElement>(
      '#playlist-refresh-interval [data-dropdown-value]',
    )).map(option => option.textContent))
      .toEqual(['Off', '1 hour', '3 hours', '6 hours', '12 hours', '24 hours']);
    expect(container.querySelector('#xtream-catalog-refresh-interval')).toBeNull();
  });

  it('shows the Xtream catalog refresh interval only for an enabled account', () => {
    state.playlists = [{
      id: 'x1',
      name: 'Account',
      url: 'http://host',
      source: 'xtream',
      xtream: { username: 'u', password: 'p' },
    }];

    settings.render();

    expect(container.querySelectorAll('#settings-advanced .settings-advanced-row'))
      .toHaveLength(8);
    expect(container.querySelector('#xtream-catalog-refresh-interval')
      ?.getAttribute('data-value')).toBe('6');
    expect(Array.from(container.querySelectorAll<HTMLElement>(
      '#xtream-catalog-refresh-interval [data-dropdown-value]',
    )).map(option => option.dataset.dropdownValue))
      .toEqual(['1', '3', '6', '12', '24']);
  });

  it('persists and applies the selected animation mode', () => {
    settings.render();
    click('#animation-mode [data-value="full"]');
    click('#save-settings');
    expect(storageMock.setAnimationMode).toHaveBeenCalledWith('full');
    expect(motionMock.applyAnimationMode).toHaveBeenCalledWith('full');
  });

  it('defaults to the post-playback card and saves the selected autoplay lead time', () => {
    settings.render();
    const current = () => container.querySelector('#up-next-timing .dropdown-current')?.textContent;
    expect(container.querySelector('#up-next-timing .dropdown-option')?.textContent).toBe('Off');
    expect(current()).toBe('After playback ends (countdown: 10 seconds)');
    click('#up-next-timing [data-dropdown-value="180"]');
    expect(current()).toContain('3 min before playback ends');
    click('#save-settings');
    expect(storageMock.setUpNextTiming).toHaveBeenCalledWith('180');
  });

  it('persists the selected number entry and player OSD timeouts', () => {
    settings.render();
    click('#number-entry-osd-timeout [data-dropdown-value="1800"]');
    click('#player-osd-timeout [data-dropdown-value="8000"]');
    click('#save-settings');
    expect(storageMock.setNumberEntryOsdTimeoutMs).toHaveBeenCalledWith(1800);
    expect(storageMock.setPlayerOsdTimeoutMs).toHaveBeenCalledWith(8000);
  });

  // Left moves within a line by measuring peers, and a collapsed control has no
  // vertical overlap with its row, so the overlap guard alone rejects it. With
  // the leading swatch collapsed the second one has no peer to its left, so
  // left leaves the row for the category sidebar.
  it('left skips a collapsed peer instead of focusing it', () => {
    settings.render();

    const swatches = Array.from(container.querySelectorAll<HTMLElement>('.theme-swatch'));
    expect(swatches.length).toBeGreaterThan(1);
    swatches[1].dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));

    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function stub(this: Element): DOMRect {
      const index = swatches.indexOf(this as HTMLElement);
      if (index < 0) return { width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0 } as DOMRect;
      if (index === 0) return { width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0 } as DOMRect;
      const left = 110 * index;
      return { width: 100, height: 100, top: 0, left, bottom: 100, right: left + 100 } as DOMRect;
    };
    try {
      settings.handleAction('left');
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }

    expect(swatches[0].classList.contains('focused')).toBe(false);
    expect(container.querySelector('.settings-nav-item.focused')).not.toBeNull();
  });

  type Rect = [number, number, number, number];
  // Lays Settings out on lines (the categories | Language; Refresh All Data,
  // Clear Cache; Cancel, Save) with Reset off to the right, and presses a key.
  const onLines = (
    run: (press: (from: string, action: 'left' | 'right' | 'up' | 'down') => string) => void,
    layout: Record<string, Rect> = {},
  ) => {
    settings.render();
    const $el = (selector: string) => container.querySelector<HTMLElement>(selector)!;
    const rects = new Map<Element, Rect>(
      Array.from(container.querySelectorAll('.settings-nav-item'), (item, i): [Element, Rect] => [item, [0, 100 + 70 * i, 300, 60]]),
    );
    const lines: Record<string, Rect> = {
      '#app-language .dropdown-trigger': [400, 100, 300, 60],
      '#refresh-data': [400, 200, 200, 60],
      '#clear-cache': [720, 200, 200, 60],
      '#cancel-settings': [1300, 900, 200, 60],
      '#save-settings': [1520, 900, 200, 60],
      '#reset-app': [1800, 800, 100, 60],
      ...layout,
    };
    for (const selector of Object.keys(lines)) rects.set($el(selector), lines[selector]);
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function stub(this: Element): DOMRect {
      const [left, top, width, height] = rects.get(this) ?? [0, 0, 0, 0];
      return { left, top, width, height, right: left + width, bottom: top + height } as DOMRect;
    };
    try {
      run((from, action) => {
        $el(from).dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
        settings.handleAction(action);
        const to = container.querySelector<HTMLElement>('[data-focusable].focused');
        if (to?.classList.contains('settings-nav-item')) return 'category';
        return to?.closest('[id]')?.id ?? '';
      });
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  };

  // A control on the next line, or in the actions bar, lies right of the end
  // of a line too: Right must not take it.
  it('keeps Right on the line and stops at its end', () => {
    onLines((press) => {
      expect(press('#app-language .dropdown-trigger', 'right')).toBe('app-language');
      expect(press('#refresh-data', 'right')).toBe('clear-cache');
      expect(press('#clear-cache', 'right')).toBe('clear-cache');
      expect(press('#cancel-settings', 'right')).toBe('save-settings');
      expect(press('#save-settings', 'right')).toBe('save-settings');
    });
  });

  it('keeps Left on the line, and leaves its start for the category', () => {
    onLines((press) => {
      expect(press('#clear-cache', 'left')).toBe('refresh-data');
      expect(press('#refresh-data', 'left')).toBe('category');
      expect(press('#save-settings', 'left')).toBe('cancel-settings');
      expect(press('#cancel-settings', 'left')).toBe('category');
    });
  });

  // The pane's scroll position picks the highlighted category, which a
  // control the pointer left focus on may lie below.
  it('leaves a line for the category of the control, not the one highlighted', () => {
    onLines((press) => {
      expect(container.querySelector<HTMLElement>('.settings-nav-item.active')!.dataset.settingsTarget).toBe('general');
      expect(press('#refresh-data', 'left')).toBe('category');
      expect(container.querySelector<HTMLElement>('.settings-nav-item.focused')!.dataset.settingsTarget).toBe('data');
    });
  });

  // A wide control far up the column of Cancel must not beat the line just
  // above it.
  it('takes Up from the actions bar to the nearest line above', () => {
    onLines((press) => {
      expect(press('#cancel-settings', 'up')).toBe('clear-cache');
    }, {
      '#app-language .dropdown-trigger': [1200, 500, 600, 60],
      '#refresh-data': [400, 800, 200, 60],
      '#clear-cache': [620, 800, 200, 60],
      '#reset-app': [1800, 300, 100, 60],
    });
  });

  it('walks Down the pane line by line, and from its last line to Cancel', () => {
    onLines((press) => {
      expect(press('#app-language .dropdown-trigger', 'down')).toBe('refresh-data');
      expect(press('#clear-cache', 'down')).toBe('reset-app');
      expect(press('#reset-app', 'down')).toBe('cancel-settings');
    }, { '#reset-app': [720, 700, 200, 60] });
  });

  // Clear Cache shares the last line, straight above Cancel: geometry alone
  // would take Up there.
  it('takes Up from Cancel back to the pane control Down left', () => {
    onLines((press) => {
      expect(press('#reset-app', 'down')).toBe('cancel-settings');
      settings.handleAction('up');
      expect(container.querySelector('[data-focusable].focused')?.id).toBe('reset-app');
    }, { '#reset-app': [720, 700, 200, 60], '#clear-cache': [1300, 700, 200, 60] });
  });

  // Mirrors Left from Cancel: the last category has nothing below it in its
  // column, and the pane line beside or below it is not where Down goes.
  it('takes Down from the last category to Cancel and Up back, and Down from any other to the next', () => {
    onLines((press) => {
      const focusedCategory = () => container.querySelector<HTMLElement>('.settings-nav-item.focused')!.dataset.settingsTarget;
      const items = Array.from(container.querySelectorAll<HTMLElement>('.settings-nav-item'));
      for (let i = 0; i < items.length - 1; i++) {
        expect(press(`.settings-nav-item[data-settings-target="${items[i].dataset.settingsTarget}"]`, 'down')).toBe('category');
        expect(focusedCategory()).toBe(items[i + 1].dataset.settingsTarget);
      }
      expect(press(`.settings-nav-item[data-settings-target="${items[items.length - 1].dataset.settingsTarget}"]`, 'down'))
        .toBe('cancel-settings');
      // Up undoes that Down rather than landing in some category's pane.
      settings.handleAction('up');
      expect(focusedCategory()).toBe(items[items.length - 1].dataset.settingsTarget);
    }, {
      '#refresh-data': [400, 590, 200, 60],
      '#clear-cache': [620, 660, 200, 60],
    });
  });

  it('shows and restores the empty hint for manual EPG sources', () => {
    settings.render();

    const entries = container.querySelector('.manual-epg-sources')!;
    expect(entries.querySelector('.empty-hint')?.textContent)
      .toBe('No EPG sources added yet');

    click('#add-epg-source');
    expect(entries.querySelector('.empty-hint')).toBeNull();
    expect(entries.querySelectorAll('[data-manual-epg-source]')).toHaveLength(1);

    click('.remove-epg-source');
    expect(entries.querySelector('[data-manual-epg-source]')).toBeNull();
    expect(entries.querySelector('.empty-hint')?.textContent)
      .toBe('No EPG sources added yet');
  });

  it('adjusts and resets a manual EPG source offset with remote actions', () => {
    state.manualEpgSources = [{ url: 'http://host/epg.xml', playlistIds: [] }];
    settings.render();

    const plus = container.querySelector<HTMLElement>('[data-offset-delta="15"]')!;
    plus.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    settings.handleAction('select');
    expect(container.querySelector('.epg-offset-value')?.textContent?.trim()).toBe('+15 min');
    expect(container.querySelector('.epg-offset-preview')?.textContent).toContain('20:15');

    const value = container.querySelector<HTMLElement>('.epg-offset-value')!;
    value.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    settings.handleAction('select');
    expect(container.querySelector('.epg-offset-value')?.textContent?.trim()).toBe('0 min');

    value.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    settings.handleAction('left');
    expect(container.querySelector('.epg-offset-value')?.textContent?.trim()).toBe('0 min');

    const minus = container.querySelector<HTMLElement>('[data-offset-delta="-15"]')!;
    minus.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    settings.handleAction('select');
    click('#save-settings');
    expect(storageMock.setEpgOffsets).toHaveBeenCalledWith({
      'http://host/epg.xml': -15,
    });
    expect(onSave).toHaveBeenCalledWith('reload');
  });

  it('rebinds time correction when the manual XMLTV URL is edited', () => {
    state.manualEpgSources = [{ url: 'http://host/old.xml', playlistIds: [] }];
    state.epgOffsets = { 'http://host/old.xml': 30 };
    settings.render();

    const input = container.querySelector<HTMLInputElement>('.manual-epg-url')!;
    input.value = 'http://host/new.xml';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    expect(container.querySelector<HTMLElement>('#epg-offset-source')?.dataset.value)
      .toBe('http://host/new.xml');
    expect(container.querySelector('.epg-offset-value')?.textContent?.trim()).toBe('0 min');
    click('[data-offset-delta="15"]');
    click('#save-settings');
    expect(storageMock.setEpgOffsets).toHaveBeenCalledWith({
      'http://host/new.xml': 15,
    });
  });

  it('orders manual EPG sources and binds each one to selected playlists', () => {
    state.playlists = [
      { id: 'p1', name: 'Alpha', url: 'http://host/a' },
      { id: 'p2', name: 'Bravo', url: 'http://host/b' },
    ];
    state.manualEpgSources = [
      { url: 'http://host/a.xml', playlistIds: ['p1'] },
      { url: 'http://host/b.xml', playlistIds: [] },
    ];
    settings.render();

    const rows = container.querySelectorAll<HTMLElement>('[data-manual-epg-source]');
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector('[data-scope-all]')?.textContent?.trim())
      .toBe('All playlists');
    expect(rows[0].querySelector('[data-playlist-id="p1"]')?.classList)
      .toContain('active');
    expect(rows[0].querySelector('[data-scope-all]')?.classList)
      .not.toContain('active');
    expect(rows[1].querySelector('[data-scope-all]')?.classList)
      .toContain('active');
    expect(rows[0].querySelector<HTMLButtonElement>('.move-epg-earlier')?.disabled)
      .toBe(true);
    expect(rows[0].querySelector('.move-epg-earlier')?.hasAttribute('data-focusable'))
      .toBe(false);
    expect(rows[1].querySelector<HTMLButtonElement>('.move-epg-later')?.disabled)
      .toBe(true);
    expect(rows[1].querySelector('.move-epg-later')?.hasAttribute('data-focusable'))
      .toBe(false);

    rows[1].querySelector<HTMLElement>('[data-playlist-id="p2"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const moveEarlier = rows[1].querySelector<HTMLElement>('.move-epg-earlier')!;
    moveEarlier.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    moveEarlier.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const reordered = container.querySelectorAll<HTMLElement>('[data-manual-epg-source]');
    expect(reordered[0].querySelector<HTMLButtonElement>('.move-epg-earlier')?.disabled)
      .toBe(true);
    expect(reordered[0].querySelector('.move-epg-earlier')?.hasAttribute('data-focusable'))
      .toBe(false);
    expect(reordered[0].querySelector('.move-epg-later')?.hasAttribute('data-focusable'))
      .toBe(true);
    expect(reordered[0].querySelector('.manual-epg-url')?.classList)
      .toContain('focused');
    click('#save-settings');

    expect(storageMock.setManualEpgSources).toHaveBeenCalledWith([
      { url: 'http://host/b.xml', playlistIds: ['p2'] },
      { url: 'http://host/a.xml', playlistIds: ['p1'] },
    ]);
    expect(onSave).toHaveBeenCalledWith('reload');
  });

  it('keeps manual EPG scopes synchronized with playlist edits', () => {
    state.playlists = [
      { id: 'p1', name: 'Alpha', url: 'http://host/a' },
    ];
    state.manualEpgSources = [
      { url: 'http://host/a.xml', playlistIds: ['p1'] },
    ];
    settings.render();

    click('#add-playlist');
    const addedPlaylist = Array.from(
      container.querySelectorAll<HTMLElement>(
        '#playlist-entries .settings-row:not(.playlist-header-row)',
      ),
    ).at(-1)!;
    const addedId = addedPlaylist.dataset.id!;
    const name = addedPlaylist.querySelector<HTMLInputElement>('.playlist-name')!;
    name.value = 'Bravo';
    name.dispatchEvent(new Event('input', { bubbles: true }));

    expect(container.querySelector(
      `[data-manual-epg-source] [data-playlist-id="${addedId}"]`,
    )?.textContent?.trim()).toBe('Bravo');
    // The refresh fills the options row; it never nests a second one inside.
    expect(container.querySelector('.manual-epg-scope-options .manual-epg-scope-options')).toBeNull();

    const originalPlaylist = container.querySelector<HTMLElement>(
      '#playlist-entries .settings-row[data-id="p1"]',
    )!;
    originalPlaylist.querySelector<HTMLElement>('.remove-playlist')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));

    const source = container.querySelector<HTMLElement>('[data-manual-epg-source]')!;
    expect(source.querySelector('[data-playlist-id="p1"]')).toBeNull();
    expect(source.querySelector('[data-scope-all]')?.classList).toContain('active');

    click('#add-epg-source');
    const addedSource = Array.from(
      container.querySelectorAll<HTMLElement>('[data-manual-epg-source]'),
    ).at(-1)!;
    expect(addedSource.querySelector(`[data-playlist-id="${addedId}"]`)).not.toBeNull();
  });

  it('rejects duplicate manual EPG URLs before saving any settings', () => {
    state.manualEpgSources = [
      { url: 'http://host/a.xml', playlistIds: [] },
      { url: 'http://host/b.xml', playlistIds: [] },
    ];
    settings.render();
    const inputs = container.querySelectorAll<HTMLInputElement>('.manual-epg-url');
    inputs[1].value = inputs[0].value;

    click('#save-settings');

    expect(storageMock.setPlaylists).not.toHaveBeenCalled();
    expect(storageMock.setManualEpgSources).not.toHaveBeenCalled();
    expect(toastMock.showToast).toHaveBeenCalledWith(
      'Each EPG source must use a unique URL.',
    );
    expect(inputs[1].classList).toContain('focused');
  });

  it('maps each channel to its EPG source by channel key', () => {
    const first = {
      id: 'ch1',
      name: 'Alpha',
      logo: '',
      group: '',
      url: 'http://host/live?id=1',
      extras: null,
      playlistIds: ['p1'],
      catchup: '',
      catchupSource: '',
      catchupDays: 0,
    };
    const second = {
      ...first,
      id: 'ch2',
      name: 'Bravo',
      url: 'http://host/live?id=2',
      playlistIds: ['p2'],
    };
    PlaylistService.channels = [first, second];
    const sourceUrl = vi.spyOn(EpgService, 'getSourceUrl')
      .mockImplementation(channel =>
        channel === first ? 'http://host/a.xml' : 'http://host/b.xml');
    settings.render();

    click('#save-settings');

    const sourceMap = storageMock.migrateCatchupEpgOffsets.mock.calls[0][2];
    expect(sourceMap).toEqual({
      [channelKey(first)]: 'http://host/a.xml',
      [channelKey(second)]: 'http://host/b.xml',
    });
    sourceUrl.mockRestore();
  });

  it('switches between discovered EPG sources without mixing their offsets', () => {
    state.playlists = [
      { id: 'p1', name: 'Alpha', url: 'http://host/a' },
      { id: 'p2', name: 'Bravo', url: 'http://host/b' },
    ];
    state.epgOffsets = { 'http://host/b.xml': 60 };
    PlaylistService.epgSources = [
      { url: 'http://host/a.xml', playlistIds: ['p1'], kind: 'm3u' },
      { url: 'http://host/b.xml', playlistIds: ['p2'], kind: 'm3u' },
    ];
    settings.render();

    click('#epg-offset-source [data-dropdown-trigger]');
    click('#epg-offset-source [data-dropdown-value="http://host/b.xml"]');

    expect(container.querySelector('#epg-offset-source .dropdown-current')?.textContent)
      .toBe('Bravo');
    expect(container.querySelector('.epg-offset-value')?.textContent?.trim()).toBe('+1 h');
  });

  it('keeps the guide of an unselected Xtream account in the offset sources', () => {
    const account = (id: string, name: string, username: string): PlaylistEntry => ({
      id, name, url: 'http://host:8080', source: 'xtream', xtream: { username, password: 'p' },
    });
    state.playlists = [account('a1', 'Alpha', 'u1'), account('a2', 'Bravo', 'u2')];
    storageMock.getSelectedXtreamAccountId.mockReturnValue('a1');
    const bravoGuide = xtreamEpgUrl({ baseUrl: 'http://host:8080', username: 'u2', password: 'p' });
    state.epgOffsets = { [bravoGuide]: 60 };
    PlaylistService.epgSources = [{
      url: xtreamEpgUrl({ baseUrl: 'http://host:8080', username: 'u1', password: 'p' }),
      playlistIds: ['a1'],
      kind: 'xtream',
    }];
    settings.render();

    click('#epg-offset-source [data-dropdown-trigger]');
    click(`#epg-offset-source [data-dropdown-value="${bravoGuide}"]`);

    expect(container.querySelector('#epg-offset-source .dropdown-current')?.textContent)
      .toBe('Bravo');
    expect(container.querySelector('.epg-offset-value')?.textContent?.trim()).toBe('+1 h');
  });

  it('uses XMLTV names and numbers unnamed EPG feeds from one playlist', () => {
    state.playlists = [{ id: 'p1', name: 'Alpha', url: 'http://host/a' }];
    PlaylistService.epgSources = [
      { url: 'http://host/a.xml', playlistIds: ['p1'], kind: 'm3u' },
      { url: 'http://host/b.xml', playlistIds: ['p1'], kind: 'm3u' },
      { url: 'http://host/c.xml', playlistIds: ['p1'], kind: 'm3u' },
    ];
    const sourceName = vi.spyOn(EpgService, 'getSourceName')
      .mockImplementation(url => url.endsWith('/a.xml') ? 'Guide Alpha' : null);

    settings.render();

    expect(Array.from(container.querySelectorAll('#epg-offset-source .dropdown-option'))
      .map(option => option.textContent?.trim()))
      .toEqual(['Guide Alpha', 'Alpha — EPG 1', 'Alpha — EPG 2']);
    sourceName.mockRestore();
  });

  it('qualifies duplicate XMLTV names with playlist names', () => {
    state.playlists = [
      { id: 'p1', name: 'Alpha', url: 'http://host/a' },
      { id: 'p2', name: 'Bravo', url: 'http://host/b' },
    ];
    PlaylistService.epgSources = [
      { url: 'http://host/a.xml', playlistIds: ['p1'], kind: 'm3u' },
      { url: 'http://host/b.xml', playlistIds: ['p2'], kind: 'm3u' },
    ];
    const sourceName = vi.spyOn(EpgService, 'getSourceName')
      .mockReturnValue('Shared Guide');

    settings.render();

    expect(Array.from(container.querySelectorAll('#epg-offset-source .dropdown-option'))
      .map(option => option.textContent?.trim()))
      .toEqual(['Shared Guide — Alpha', 'Shared Guide — Bravo']);
    sourceName.mockRestore();
  });

  it('shows total and per-category cache usage', async () => {
    settings.render();
    await vi.waitFor(() => {
      expect(container.querySelector('.cache-usage-total')?.textContent)
        .toContain('438 MiB');
    });
    expect(container.querySelector('.cache-usage-total')?.textContent).toContain('1.00 GiB');
    expect(container.querySelector('.cache-usage-ring-used')
      ?.getAttribute('stroke-dasharray')).toBe('42.8 100');
    expect(container.querySelector('.cache-usage-ring-used')
      ?.getAttribute('transform')).toBe('rotate(-90 60 60)');
    const breakdown = container.querySelector('.cache-usage-breakdown')!;
    expect(breakdown.previousElementSibling?.classList.contains('cache-usage-total')).toBe(true);
    expect(breakdown.children).toHaveLength(7);
    expect(breakdown.lastElementChild?.previousElementSibling?.textContent).toBe('Search Index 3.00 MiB');
    expect(breakdown.lastElementChild?.textContent).toBe('AI Results 0 B');
    expect(breakdown.textContent).toContain('286 MiB');
    expect(breakdown.textContent).toContain('92.0 MiB');
    expect(breakdown.textContent).toContain('Channel Health');
  });

  it('shows a dash for the budget when no quota is known', async () => {
    const usage = await cacheMock.getCacheUsage();
    cacheMock.getCacheUsage.mockResolvedValueOnce({ ...usage, budgetBytes: null });
    settings.render();
    await vi.waitFor(() => {
      expect(container.querySelector('.cache-usage-value')?.textContent?.replace(/\s+/g, ' ').trim())
        .toBe('438 MiB / —');
    });
    expect(container.querySelector('.cache-usage-ring-used')
      ?.getAttribute('stroke-dasharray')).toBe('0.0 100');
  });

  it('scrolls a partially clipped input into view when clicked', () => {
    settings.render();
    const main = container.querySelector<HTMLElement>('.settings-scroll')!;
    const input = container.querySelector<HTMLInputElement>('#subdl-key')!;
    Object.defineProperty(main, 'clientHeight', { configurable: true, value: 800 });
    Object.defineProperty(main, 'scrollHeight', { configurable: true, value: 2000 });
    main.scrollTop = 200;
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function stub(this: Element): DOMRect {
      if (this === main) return new DOMRect(333, 136, 1527, 812);
      if (this === input) return new DOMRect(360, 908, 1473, 54);
      return new DOMRect(0, 0, 0, 0);
    };
    try {
      input.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(main.scrollTop).toBeGreaterThan(200);
      // Typing or pasting into a scrolled-away input reveals it again.
      main.scrollTop = 200;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(main.scrollTop).toBeGreaterThan(200);
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });
});

describe('Settings theme picker', () => {
  beforeEach(() => settings.render());

  it('renders a swatch per registered theme with the saved theme active', () => {
    expect(container.querySelectorAll('.theme-swatch[data-theme-id]')).toHaveLength(17);
    expect(container.querySelector('.theme-swatch.active')!.getAttribute('data-theme-id')).toBe('midnight');
  });

  it('marks the saved theme active on open', () => {
    state.theme = 'plum-night';
    settings.render();
    const active = container.querySelectorAll('.theme-swatch.active');
    expect(active).toHaveLength(1);
    expect(active[0].getAttribute('data-theme-id')).toBe('plum-night');
  });

  it('selecting a swatch previews it and moves the active marker', () => {
    click('.theme-swatch[data-theme-id="arctic"]');
    expect(themeMock.previewTheme).toHaveBeenCalledWith('arctic');
    const active = container.querySelectorAll('.theme-swatch.active');
    expect(active).toHaveLength(1);
    expect(active[0].getAttribute('data-theme-id')).toBe('arctic');
  });

  it('previews on pointer hover and restores the selected theme when the pointer leaves', async () => {
    // Select Arctic (pending), then hover a different swatch and move the pointer off.
    click('.theme-swatch[data-theme-id="arctic"]');
    const amber = container.querySelector<HTMLElement>('.theme-swatch[data-theme-id="vintage-amber"]')!;
    amber.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    expect(themeMock.previewTheme).toHaveBeenLastCalledWith('vintage-amber');
    // Leaving to a non-swatch restores the selected (Arctic), not the saved (midnight).
    amber.dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));
    await Promise.resolve();
    expect(themeMock.previewTheme).toHaveBeenLastCalledWith('arctic');
  });

  it('keeps previewing when the pointer moves between swatches', async () => {
    const arctic = container.querySelector<HTMLElement>('.theme-swatch[data-theme-id="arctic"]')!;
    const amber = container.querySelector<HTMLElement>('.theme-swatch[data-theme-id="vintage-amber"]')!;
    arctic.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    themeMock.previewTheme.mockClear();
    arctic.dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));
    amber.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    await Promise.resolve();
    // Each theme change restyles the whole document, so swatch→swatch must
    // not restore the selected theme in between.
    expect(themeMock.previewTheme.mock.calls).toEqual([['vintage-amber']]);
  });

  it('persists the selected theme only on Save & Apply', () => {
    click('.theme-swatch[data-theme-id="vintage-amber"]');
    expect(storageMock.setTheme).not.toHaveBeenCalled();
    click('#save-settings');
    expect(storageMock.setTheme).toHaveBeenCalledWith('vintage-amber');
  });

  const customTheme = (n: number, base = 'ember'): CustomTheme => ({
    id: `custom-t${n}`,
    name: `Theme ${n}`,
    base,
    seeds: {
      mode: 'dark', accent: '#336699', background: '#101010', elevation: 1, highContrast: false,
      focus: 'accent', glow: 1, radius: 8, font: 'default', weight: 'regular', overlayOpacity: 75, overlayBlur: true,
      past: '#5fc99a', live: '#5fc99a', future: '#8c9cf0',
    },
    vars: { '--accent': '#336699' },
  });
  const bodyClick = (selector: string) => document.querySelector<HTMLElement>(selector)!
    .dispatchEvent(new MouseEvent('click', { bubbles: true }));

  it('lists custom themes after the presets, then a New theme tile', () => {
    state.customThemes = [customTheme(1)];
    settings.render();
    const keys = Array.from(container.querySelectorAll<HTMLElement>('.theme-swatch')).map(el => el.dataset.key);
    expect(keys.slice(-2)).toEqual(['theme:custom-t1', 'theme:new']);
    expect(container.querySelector('[data-theme-id="custom-t1"]')!.getAttribute('data-theme')).toBe('custom-t1');
    expect(container.querySelector('[data-theme-action="customize"]')!.hasAttribute('disabled')).toBe(false);
  });

  it('keeps Customize visible but disabled with the limit explained once three themes exist', () => {
    state.customThemes = [customTheme(1), customTheme(2), customTheme(3)];
    settings.render();
    expect(container.querySelector('[data-theme-new]')).toBeNull();
    const customize = container.querySelector<HTMLButtonElement>('[data-theme-action="customize"]')!;
    expect(customize.disabled).toBe(true);
    expect(customize.hasAttribute('data-focusable')).toBe(false);
    expect(container.querySelector('[data-theme-picker] .settings-item-hint')!.textContent)
      .toBe('You can keep up to 3 custom themes. Delete one to make another.');
  });

  it('offers Edit and Delete for a selected custom theme', () => {
    state.customThemes = [customTheme(1)];
    settings.render();
    click('.theme-swatch[data-theme-id="custom-t1"]');
    expect(themeMock.previewTheme).toHaveBeenLastCalledWith('custom-t1');
    const actions = Array.from(container.querySelectorAll<HTMLElement>('[data-theme-action]')).map(el => el.dataset.themeAction);
    expect(actions).toEqual(['edit', 'delete']);
  });

  it('saves a customized preset as a new theme and selects it pending Save Changes', () => {
    click('.theme-swatch[data-theme-id="arctic"]');
    click('[data-theme-action="customize"]');
    expect(themeMock.readPresetVars).toHaveBeenCalledWith('arctic');
    expect(document.querySelector<HTMLInputElement>('[data-theme-name]')!.value).toBe('My theme 1');
    bodyClick('#te-radius [data-value="16"]');
    expect(themeMock.setDraftTheme).toHaveBeenLastCalledWith(expect.objectContaining({ '--radius': '16px' }));
    bodyClick('[data-theme-save]');
    expect(state.customThemes).toHaveLength(1);
    const [saved] = state.customThemes;
    expect(saved).toMatchObject({ name: 'My theme 1', base: 'arctic', seeds: { radius: 16 } });
    expect(saved.vars['--radius']).toBe('16px');
    expect(themeMock.installCustomThemes).toHaveBeenCalled();
    expect(themeMock.previewTheme).toHaveBeenLastCalledWith(saved.id);
    expect(container.querySelector('.theme-swatch.active')!.getAttribute('data-theme-id')).toBe(saved.id);
    expect(storageMock.setTheme).not.toHaveBeenCalled();
    expect(document.querySelector('.theme-editor')!.classList.contains('hidden')).toBe(true);
  });

  it('asks before discarding an edited theme', () => {
    state.customThemes = [customTheme(1)];
    settings.render();
    click('.theme-swatch[data-theme-id="custom-t1"]');
    click('[data-theme-action="edit"]');
    bodyClick('#te-glow [data-value="2"]');
    Focus.owner()!.handle('back');
    expect(document.querySelector('.confirmation-title')?.textContent).toBe('Discard changes?');
    bodyClick('.confirmation-btn.danger');
    expect(document.querySelector('.theme-editor')!.classList.contains('hidden')).toBe(true);
    expect(state.customThemes[0].seeds.glow).toBe(1);
  });

  const typeInto = (selector: string, text: string) => {
    const input = document.querySelector<HTMLInputElement>(selector)!;
    input.focus();
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input;
  };
  const press = (input: HTMLElement, key: string) =>
    input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));

  it('shows the next default name after a typed name was saved', () => {
    click('[data-theme-action="customize"]');
    press(typeInto('[data-theme-name]', 'Alpha'), 'Enter');
    bodyClick('[data-theme-save]');
    expect(state.customThemes[0].name).toBe('Alpha');
    click('[data-theme-new]');
    expect(document.querySelector<HTMLInputElement>('[data-theme-name]')!.value).toBe('My theme 1');
    bodyClick('[data-theme-save]');
    expect(state.customThemes[1].name).toBe('My theme 1');
  });

  it('reverts a typed color code on Back and shows each picked color in the field', () => {
    click('[data-theme-action="customize"]');
    bodyClick('[data-color-seed="accent"]');
    const before = document.querySelector<HTMLElement>('[data-color-seed="accent"] .theme-editor-hex')!.textContent;
    press(typeInto('[data-theme-hex]', '00ff00'), 'Escape');
    expect(document.querySelector<HTMLElement>('[data-color-seed="accent"] .theme-editor-hex')!.textContent).toBe(before);
    expect(document.querySelector<HTMLInputElement>('[data-theme-hex]')!.value).toBe(before);

    press(typeInto('[data-theme-hex]', '00ff00'), 'Enter');
    expect(document.querySelector<HTMLElement>('[data-color-seed="accent"] .theme-editor-hex')!.textContent).toBe('#00FF00');
    const cell = document.querySelector<HTMLElement>('.theme-picker-cell')!;
    bodyClick('.theme-picker-cell');
    expect(document.querySelector<HTMLInputElement>('[data-theme-hex]')!.value).toBe(cell.dataset.color!.toUpperCase());
  });

  it('keeps the editor open and the selection unchanged when the theme cannot be stored', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    storageMock.setCustomThemes.mockReturnValueOnce(false);
    click('[data-theme-action="customize"]');
    bodyClick('[data-theme-save]');
    expect(toastMock.showToast).toHaveBeenCalledWith('The theme could not be saved because storage is full.');
    expect(toastMock.showToast).not.toHaveBeenCalledWith('Theme saved');
    expect(themeMock.installCustomThemes).not.toHaveBeenCalled();
    expect(container.querySelector('.theme-swatch.active')!.getAttribute('data-theme-id')).toBe('midnight');
    expect(document.querySelector('.theme-editor')!.classList.contains('hidden')).toBe(false);
    expect(warn.mock.calls.some(call => call.includes('event=theme.custom.save_failed'))).toBe(true);
    warn.mockRestore();
  });

  it('previews the overlay blur choice', () => {
    click('[data-theme-action="customize"]');
    expect(document.querySelector('.theme-editor-glass')!.classList.contains('no-blur')).toBe(false);
    bodyClick('#te-overlayBlur [data-value="false"]');
    expect(document.querySelector('.theme-editor-glass')!.classList.contains('no-blur')).toBe(true);
  });

  it('asks before a new base replaces edited choices, and keeps them on Cancel', () => {
    click('[data-theme-action="customize"]');
    bodyClick('#te-radius [data-value="16"]');
    bodyClick('#te-base [data-dropdown-trigger]');
    bodyClick('#te-base [data-dropdown-value="ember"]');
    expect(document.querySelector('.confirmation-title')?.textContent).toBe('Discard changes?');
    bodyClick('.confirmation-btn:not(.danger)');
    expect(document.querySelector<HTMLElement>('#te-base')!.dataset.value).toBe('midnight');
    expect(document.querySelector('#te-radius .toggle-option.active')!.getAttribute('data-value')).toBe('16');

    bodyClick('#te-base [data-dropdown-trigger]');
    bodyClick('#te-base [data-dropdown-value="ember"]');
    bodyClick('.confirmation-btn.danger');
    expect(themeMock.readPresetVars).toHaveBeenLastCalledWith('ember');
    expect(document.querySelector('#te-radius .toggle-option.active')!.getAttribute('data-value')).toBe('8');
  });

  it('keeps an edited theme\'s own name when its name is cleared', () => {
    state.customThemes = [customTheme(1)];
    settings.render();
    click('.theme-swatch[data-theme-id="custom-t1"]');
    click('[data-theme-action="edit"]');
    press(typeInto('[data-theme-name]', '  '), 'Enter');
    bodyClick('[data-theme-save]');
    expect(state.customThemes[0].name).toBe('Theme 1');
  });

  it('does nothing to the draft preview while the editor was never opened', () => {
    settings.dismissPrompt();
    expect(themeMock.setDraftTheme).not.toHaveBeenCalled();
  });

  it('falls back to the base preset when the applied custom theme is deleted', () => {
    state.customThemes = [customTheme(1, 'ember'), customTheme(2)];
    state.theme = 'custom-t1';
    settings.render();
    click('[data-theme-action="delete"]');
    expect(document.querySelector('.confirmation-title')?.textContent).toBe('Delete "Theme 1"?');
    bodyClick('.confirmation-btn.danger');
    expect(state.customThemes.map(theme => theme.id)).toEqual(['custom-t2']);
    expect(storageMock.setTheme).toHaveBeenCalledWith('ember');
    expect(themeMock.previewTheme).toHaveBeenLastCalledWith('ember');
    expect(container.querySelector('.theme-swatch.active')!.getAttribute('data-theme-id')).toBe('ember');
  });

  it('reflects the saved overlay style on the toggle', () => {
    state.overlayStyle = 'frosted';
    settings.render();
    expect(container.querySelector('#overlay-style .toggle-option.active')!.getAttribute('data-value')).toBe('frosted');
  });

  it('labels the theme swatches as a child setting', () => {
    settings.render();
    expect(container.querySelector('#settings-appearance .settings-item-title')?.textContent)
      .toBe('Theme');
  });

  it('renders preferred subtitles as a child setting', () => {
    settings.render();
    const item = container.querySelector('#os-pref-lang')?.closest('.settings-item');
    expect(item?.querySelector('.settings-item-title')?.textContent)
      .toBe('Preferred subtitle language');
    expect(item?.closest('.settings-row')).toBeNull();
  });

  it('persists the overlay style on Save & Apply', () => {
    click('#overlay-style .toggle-option[data-value="frosted"]');
    click('#save-settings');
    expect(storageMock.setOverlayStyle).toHaveBeenCalledWith('frosted');
  });

  it('reflects the saved text size on the dropdown', () => {
    state.textSize = '120';
    settings.render();
    const dd = container.querySelector('#text-size')!;
    expect(dd.getAttribute('data-value')).toBe('120');
    expect(dd.querySelector('.dropdown-current')!.textContent).toBe('120%');
  });

  it('offers every percentage step and marks 100% as the default', () => {
    settings.render();
    const labels = Array.from(container.querySelectorAll('#text-size .dropdown-option'))
      .map(o => o.getAttribute('data-dropdown-value'));
    expect(labels).toEqual(['80', '90', '100', '110', '120', '130', '140', '150']);
    expect(container.querySelector('#text-size .dropdown-option[data-dropdown-value="100"]')!.textContent)
      .toBe('100% (Default)');
  });

  it('previews the text size immediately and persists it on Save & Apply', () => {
    click('#text-size .dropdown-option[data-dropdown-value="130"]');
    expect(themeMock.applyTextSize).toHaveBeenCalledWith('130');
    expect(storageMock.setTextSize).not.toHaveBeenCalled();
    click('#save-settings');
    expect(storageMock.setTextSize).toHaveBeenCalledWith('130');
  });
});

describe('Settings editing', () => {
  beforeEach(() => settings.render());

  it('adds a playlist row and removes the empty hint', () => {
    click('#add-playlist');
    expect(container.querySelectorAll('#playlist-entries .settings-row:not(.playlist-header-row)')).toHaveLength(1);
    expect(container.querySelector('#playlist-entries .empty-hint')).toBeNull();
  });

  it('removes a playlist row', () => {
    state.playlists = [{ name: 'P1', url: 'http://a' }];
    settings.render();
    expect(container.querySelectorAll('#playlist-entries .settings-row:not(.playlist-header-row)')).toHaveLength(1);
    click('.remove-playlist');
    expect(container.querySelectorAll('#playlist-entries .settings-row:not(.playlist-header-row)')).toHaveLength(0);
  });

  it('keeps each survivor\'s name and stable id when a middle row is removed', () => {
    // Reproduces: add 5 with blank names, delete the 3rd, save. The 5th must
    // keep its "Playlist 5" name AND its original id — no positional renumber,
    // no re-id — so its tab/channels stay put.
    const urls = ['http://a', 'http://b', 'http://c', 'http://d', 'http://e'];
    for (let i = 0; i < 5; i++) {
      click('#add-playlist');
      const urlInputs = container.querySelectorAll<HTMLInputElement>('.playlist-url');
      urlInputs[urlInputs.length - 1].value = urls[i];
    }
    const rows = () => Array.from(container.querySelectorAll<HTMLElement>(
      '#playlist-entries .settings-row:not(.playlist-header-row)'));
    const idBefore = rows().map(r => r.dataset.id);
    expect(rows().map(r => r.querySelector<HTMLInputElement>('.playlist-name')!.value))
      .toEqual(['Playlist 1', 'Playlist 2', 'Playlist 3', 'Playlist 4', 'Playlist 5']);

    container.querySelectorAll<HTMLElement>('.remove-playlist')[2]
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    click('#save-settings');

    const saved = storageMock.setPlaylists.mock.calls.at(-1)![0] as { id: string; name: string }[];
    expect(saved.map(p => p.name)).toEqual(['Playlist 1', 'Playlist 2', 'Playlist 4', 'Playlist 5']);
    expect(saved.map(p => p.id)).toEqual([idBefore[0], idBefore[1], idBefore[3], idBefore[4]]);
  });

  it('removes the row whose button was clicked, even after edits churn the row order', () => {
    // Regression: removal used to key off a positional data-index that went
    // stale/duplicate after an add-following-a-remove, so clicking one row's
    // Remove could delete a different row. It now deletes the row the button
    // sits in (closest), independent of ordering.
    const addRow = (name: string) => {
      click('#add-playlist');
      const last = Array.from(container.querySelectorAll<HTMLElement>(
        '#playlist-entries .settings-row:not(.playlist-header-row)')).at(-1)!;
      last.querySelector<HTMLInputElement>('.playlist-name')!.value = name;
      last.querySelector<HTMLInputElement>('.playlist-url')!.value = 'http://' + name;
    };
    const rowNames = () =>
      Array.from(container.querySelectorAll<HTMLInputElement>('.playlist-name')).map(n => n.value);
    const removeByName = (name: string) =>
      Array.from(container.querySelectorAll<HTMLElement>('.settings-row'))
        .find(r => r.querySelector<HTMLInputElement>('.playlist-name')?.value === name)!
        .querySelector<HTMLElement>('.remove-playlist')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));

    addRow('A'); addRow('B'); addRow('C');
    removeByName('B');   // churn the middle
    addRow('D');         // re-add: under the old scheme D reused C's stale index
    expect(rowNames()).toEqual(['A', 'C', 'D']);

    removeByName('C');   // the old positional logic deleted D here instead
    expect(rowNames()).toEqual(['A', 'D']);
  });

  it("seeds the next-add name past the highest existing 'Playlist N'", () => {
    const urls = ['http://a', 'http://b', 'http://c', 'http://d'];
    for (let i = 0; i < 4; i++) {
      click('#add-playlist');
      container.querySelectorAll<HTMLInputElement>('.playlist-url')[i].value = urls[i];
    }
    container.querySelectorAll<HTMLElement>('.remove-playlist')[2] // remove 'Playlist 3'
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    click('#add-playlist');
    const names = Array.from(container.querySelectorAll<HTMLInputElement>('.playlist-name')).map(n => n.value);
    expect(names).toEqual(['Playlist 1', 'Playlist 2', 'Playlist 4', 'Playlist 5']);
  });

  it('shows Name/URL labels only once as column headers, not on every row', () => {
    state.playlists = [
      { name: 'P1', url: 'http://a' },
      { name: 'P2', url: 'http://b' },
      { name: 'P3', url: 'http://c' },
    ];
    settings.render();
    // Exactly two labels in #playlist-entries: one "Name", one "URL".
    const labels = Array.from(container.querySelectorAll<HTMLLabelElement>('#playlist-entries label'))
      .map((l) => l.textContent?.trim());
    expect(labels).toEqual(['Name', 'URL']);
    // The data rows themselves contain no labels (just inputs + Remove button).
    const dataRows = container.querySelectorAll('#playlist-entries .settings-row:not(.playlist-header-row)');
    for (const row of dataRows) {
      expect(row.querySelectorAll('label')).toHaveLength(0);
    }
  });

  it('removing the last playlist row also removes the column-header row', () => {
    state.playlists = [{ name: 'P1', url: 'http://a' }];
    settings.render();
    expect(container.querySelector('#playlist-entries .playlist-header-row')).not.toBeNull();
    click('.remove-playlist');
    expect(container.querySelector('#playlist-entries .playlist-header-row')).toBeNull();
    expect(container.querySelector('#playlist-entries .empty-hint')?.textContent).toBe('No playlists added yet');
  });

  it('add-playlist on an empty list inserts the header row first', () => {
    expect(container.querySelector('#playlist-entries .playlist-header-row')).toBeNull();
    click('#add-playlist');
    expect(container.querySelector('#playlist-entries .playlist-header-row')).not.toBeNull();
    expect(container.querySelectorAll('#playlist-entries .settings-row:not(.playlist-header-row)')).toHaveLength(1);
  });

  it('selecting On activates auto-play', () => {
    const activeVal = () => container.querySelector('#auto-play .toggle-option.active')!.getAttribute('data-value');
    expect(activeVal()).toBe('off');
    click('#auto-play [data-value="on"]');
    expect(activeVal()).toBe('on');
  });

  it('stops AI program genres before it clears the cache, so a finishing batch writes nothing back', async () => {
    const cancel = vi.spyOn(ProgramGenres, 'cancel');
    click('#clear-cache');
    settings.handleAction('left');
    settings.handleAction('select');
    await vi.waitFor(() => expect(cacheMock.clearAllCachedData).toHaveBeenCalled());
    expect(cancel).toHaveBeenCalled();
    expect(cancel.mock.invocationCallOrder[0])
      .toBeLessThan(cacheMock.clearAllCachedData.mock.invocationCallOrder[0]);
    cancel.mockRestore();
  });

  it('asks before turning on AI program genres, counting in the prompt', async () => {
    let finish: (value: { programs: number; requests: number }) => void = () => undefined;
    const estimate = vi.spyOn(ProgramGenres, 'estimate')
      .mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const active = () => container.querySelector('#ai-program-genres .toggle-option.active')!.getAttribute('data-value');
    click('#ai-program-genres [data-value="on"]');
    expect(document.querySelector('.confirmation-title')?.textContent).toBe('AI program genres');
    expect(document.querySelector('.confirmation-message')?.textContent).toBe('Checking…');
    const confirm = document.querySelector<HTMLButtonElement>('[data-confirm-action="confirm"]')!;
    expect(confirm.disabled).toBe(true);
    settings.handleAction('left');
    settings.handleAction('select');
    expect(active()).toBe('off');

    click('#ai-program-genres [data-value="on"]');
    finish({ programs: 1234, requests: 3 });
    await vi.waitFor(() => expect(document.querySelector('.confirmation-message')?.textContent)
      .toBe('Programs without a genre in the next 24\u00a0hours:\u00a01,234\nAbout 3\u00a0requests will be sent to your AI server.'));
    expect(document.querySelector<HTMLButtonElement>('[data-confirm-action="confirm"]')!.disabled).toBe(false);
    settings.handleAction('left');
    settings.handleAction('select');
    expect(active()).toBe('on');
    estimate.mockRestore();
  });

  it('explains the cache scope and requires confirmation before clearing', async () => {
    click('#clear-cache');
    expect(document.querySelector('.confirmation-title')?.textContent).toBe('Clear cache?');
    expect(document.querySelector('.confirmation-message')?.textContent)
      .toContain('channel health results');
    expect(document.querySelector('.confirmation-message')?.textContent)
      .toContain('Accounts, settings, favorites, and viewing history are kept.');
    expect(cacheMock.clearAllCachedData).not.toHaveBeenCalled();

    settings.handleAction('left');
    settings.handleAction('select');

    await vi.waitFor(() => {
      expect(cacheMock.clearAllCachedData).toHaveBeenCalled();
      expect(healthMock.reset).toHaveBeenCalled();
      expect(onChannelsChanged).toHaveBeenCalled();
      expect(toastMock.showToast).toHaveBeenCalledWith('Cache cleared');
    });
  });

  it('waits for an active health check to stop before clearing cache', async () => {
    PlaylistService.allChannels = [{
      id: 'ch1',
      name: 'Alpha',
      logo: '',
      group: '',
      url: 'http://host/a',
      extras: null,
      playlistIds: [],
      catchup: '',
      catchupSource: '',
      catchupDays: 0,
    }];
    let signal: AbortSignal | undefined;
    let finish = (): void => {};
    healthMock.checkAll.mockImplementationOnce(async (_channels, options) => {
      signal = options?.signal;
      await new Promise<void>(resolve => { finish = resolve; });
      return {
        total: 1,
        unknown: 1,
        healthy: 0,
        suspect: 0,
        unavailable: 0,
      };
    });
    settings.render();
    click('#check-channel-health');
    await vi.waitFor(() => expect(signal).toBeDefined());

    click('#clear-cache');
    settings.handleAction('left');
    settings.handleAction('select');

    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    expect(cacheMock.clearAllCachedData).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(cacheMock.clearAllCachedData).toHaveBeenCalled());
  });

  it('requires confirmation before requesting a full app reset', () => {
    click('#reset-app');
    expect(document.querySelector('.confirmation-title')?.textContent).toBe('Reset the app?');
    expect(onSave).not.toHaveBeenCalledWith('reset');

    settings.handleAction('left');
    settings.handleAction('select');

    expect(onSave).toHaveBeenCalledWith('reset');
  });

  it('reports a reset failure instead of leaving an unhandled rejection', async () => {
    onSave.mockRejectedValueOnce(new Error('clear failed'));
    click('#reset-app');

    settings.handleAction('left');
    settings.handleAction('select');

    await vi.waitFor(() => {
      expect(toastMock.showToast).toHaveBeenCalledWith(
        'Reset could not be completed. Restart the app and try again.',
      );
    });
  });

  it('cancel discards; refresh reloads', () => {
    click('#cancel-settings');
    expect(onSave).toHaveBeenLastCalledWith('cancel');
    click('#refresh-data');
    expect(onSave).toHaveBeenLastCalledWith('reload');
  });
});

describe('Settings Recently Watched clearing', () => {
  beforeEach(() => settings.render());

  it('groups the scope explanation and clear action in one setting', () => {
    const action = container.querySelector('#settings-data .settings-item--action');
    expect(action?.textContent).toContain('Recently Watched');
    expect(action?.textContent).toContain('Clear recent live channels and catch-up progress');
    expect(action?.querySelector('#clear-recently-watched')).not.toBeNull();
    expect(Array.from(action?.children ?? []).map(child => child.className)).toEqual([
      'settings-item-title',
      'btn btn-danger',
      'settings-item-hint',
    ]);
  });

  it('places maintenance actions after history settings', () => {
    const section = container.querySelector('#settings-data .settings-section')!;
    const recent = section.querySelector('.settings-item--action')!;
    const maintenance = section.querySelector('.settings-maintenance')!;
    expect(recent.compareDocumentPosition(maintenance) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBeTruthy();
  });

  describe('Settings Watchlist clearing', () => {
    beforeEach(() => {
      state.playlists = [
        {
          id: 'x1',
          name: 'Account Alpha',
          url: 'http://host',
          source: 'xtream',
          xtream: { username: 'u', password: 'p' },
        },
        {
          id: 'x2',
          name: 'Account Bravo',
          url: 'http://host',
          source: 'xtream',
          xtream: { username: 'u2', password: 'p2' },
        },
      ];
      storageMock.getSelectedXtreamAccountId.mockReturnValue('x2');
      settings.render();
    });

    it('hides both collection clear settings without an enabled Xtream account', () => {
      const collections = (): Element[] => ['#clear-continue-watching', '#clear-watchlist']
        .map(id => container.querySelector(id)).filter((el): el is Element => !!el);
      expect(collections()).toHaveLength(2);

      state.playlists = [{ id: 'p1', name: 'P1', url: 'http://host/a', source: 'url' }];
      settings.render();
      expect(collections()).toEqual([]);

      state.playlists = [{
        id: 'x1', name: 'Account Alpha', url: 'http://host', source: 'xtream', enabled: false,
        xtream: { username: 'u', password: 'p' },
      }];
      settings.render();
      expect(collections()).toEqual([]);
    });

    it('shows the selected account in the Watchlist clear setting', () => {
      const action = container.querySelector('#clear-watchlist')?.closest('.settings-item--action');
      expect(action?.textContent).toContain('Watchlist');
      expect(action?.textContent).toContain('Account Bravo');
    });

    it('shows counts for the selected account in both collection settings', () => {
      storageMock.getResumeList.mockReturnValueOnce([{}, {}, {}]);
      storageMock.getWatchlist.mockReturnValueOnce([{}, {}]).mockReturnValueOnce([{}]);
      settings.render();
      const resume = container.querySelector('#clear-continue-watching')?.closest('.settings-item--action');
      const watchlist = container.querySelector('#clear-watchlist')?.closest('.settings-item--action');
      expect(resume?.textContent).toContain('Account Bravo');
      expect(resume?.textContent).toContain('Clear saved playback progress for movies and series in "Account Bravo" (3).');
      expect(resume?.textContent).toContain('(3)');
      expect(watchlist?.textContent).toContain('(3)');
      expect(storageMock.getResumeList).toHaveBeenLastCalledWith('x2');
      expect(storageMock.getWatchlist).toHaveBeenCalledWith('x2', 'vod');
      expect(storageMock.getWatchlist).toHaveBeenCalledWith('x2', 'series');
    });

    it('omits only concealed collection counts and retains account-wide clearing', () => {
      const concealed = vi.spyOn(ParentalControlService, 'isConcealed')
        .mockImplementation(request => request.target.kind === 'vod-item'
          && request.target.itemId === 'hidden1');
      const hiddenResume = {
        accountId: 'x2', kind: 'vod', itemId: 'hidden1', name: 'Title 1', poster: '',
        ext: 'mp4', position: 100, duration: 600, updatedAt: 1,
      };
      const hiddenWatchlist = {
        accountId: 'x2', kind: 'vod', itemId: 'hidden1', name: 'Title 1', poster: '',
        categoryId: '1', addedAt: 1,
      };
      try {
        storageMock.getResumeList.mockReturnValue([hiddenResume]);
        storageMock.getWatchlist.mockImplementation((_accountId, kind) => kind === 'vod' ? [hiddenWatchlist] : []);
        settings.render();
        const resumeHint = () => container.querySelector('#continue-watching-count-hint')?.textContent;
        const watchlistHint = () => container.querySelector('#watchlist-count-hint')?.textContent;
        expect(resumeHint()).toContain('Account Bravo');
        expect(resumeHint()).toContain('Clear saved playback progress for movies and series in "Account Bravo".');
        expect(watchlistHint()).toContain('Account Bravo');
        expect(resumeHint()).not.toMatch(/\(\d+\)/);
        expect(watchlistHint()).not.toMatch(/\(\d+\)/);

        storageMock.getResumeList.mockReturnValue([]);
        click('#clear-continue-watching');
        settings.handleAction('left');
        settings.handleAction('select');
        expect(storageMock.clearResumeList).toHaveBeenCalledExactlyOnceWith('x2');
        expect(resumeHint()).toContain('(0)');
        expect(watchlistHint()).not.toMatch(/\(\d+\)/);

        click('#clear-watchlist');
        settings.handleAction('left');
        settings.handleAction('select');
        expect(storageMock.clearWatchlist).toHaveBeenCalledExactlyOnceWith('x2');
      } finally {
        concealed.mockRestore();
        storageMock.getResumeList.mockReturnValue([]);
        storageMock.getWatchlist.mockReturnValue([]);
      }
    });

    it('confirms clearing movie and episode progress for only the selected account', () => {
      click('#clear-continue-watching');
      expect(document.querySelector('.confirmation-title')?.textContent).toBe('Clear Continue Watching?');
      expect(document.querySelector('.confirmation-message')?.textContent).toContain('Account Bravo');
      expect(document.querySelector('.confirmation-message')?.textContent).toBe(
        'Clear all saved playback progress for movies and series in "Account Bravo"? Watchlist is not affected.',
      );
      expect(storageMock.clearResumeList).not.toHaveBeenCalled();
      settings.handleAction('left');
      settings.handleAction('select');
      expect(storageMock.clearResumeList).toHaveBeenCalledExactlyOnceWith('x2');
      expect(storageMock.clearWatchlist).not.toHaveBeenCalled();
      expect(toastMock.showToast).toHaveBeenCalledWith('Continue Watching cleared for "Account Bravo"');
      expect(container.querySelector('#continue-watching-count-hint')?.textContent).toContain('(0)');
    });

    it('requires confirmation and clears only the selected account', () => {
      click('#clear-watchlist');
      expect(document.querySelector('.confirmation-title')?.textContent).toBe('Clear Watchlist?');
      expect(document.querySelector('.confirmation-message')?.textContent).toContain('Account Bravo');
      expect(storageMock.clearWatchlist).not.toHaveBeenCalled();

      settings.handleAction('left');
      settings.handleAction('select');

      expect(storageMock.clearWatchlist).toHaveBeenCalledWith('x2');
      expect(toastMock.showToast).toHaveBeenCalledWith('Watchlist cleared for "Account Bravo"');
    });
  });

  it('requires confirmation before clearing Recently Watched', () => {
    click('#clear-recently-watched');
    expect(settings.isPromptVisible).toBe(true);
    expect(document.querySelector('.confirmation-title')?.textContent).toBe('Clear Recently Watched?');
    expect(storageMock.clearRecentlyWatched).not.toHaveBeenCalled();

    settings.handleAction('left');
    settings.handleAction('select');

    expect(storageMock.clearRecentlyWatched).toHaveBeenCalledTimes(1);
    expect(toastMock.showToast).toHaveBeenCalledWith('Recently Watched cleared');
    expect(settings.isPromptVisible).toBe(false);
  });

  it('notifies playback after resetting channel customization', () => {
    settings.render();
    click('#reset-customization');
    settings.handleAction('left');
    settings.handleAction('select');

    expect(onChannelsChanged).toHaveBeenCalledTimes(1);
  });

  it('notifies playback when changing hidden-channel visibility', () => {
    state.showHidden = true;
    settings.render();
    click('#show-hidden [data-value="off"]');
    click('#edit-channel-list');

    expect(state.showHidden).toBe(false);
    expect(onChannelsChanged).toHaveBeenCalledTimes(1);
  });

  it('cancels without clearing', () => {
    click('#clear-recently-watched');
    settings.handleAction('back');
    expect(storageMock.clearRecentlyWatched).not.toHaveBeenCalled();
    expect(settings.isPromptVisible).toBe(false);
  });
});

describe('Settings.save', () => {
  beforeEach(() => {
    state.playlists = [{ name: '', url: '' }, { name: '', url: '' }];
    settings.render();
  });

  it('defaults live preview to Off under Playback with its help text', () => {
    const item = container.querySelector('#live-preview-setting')!.closest('.settings-item')!;
    expect(item.closest('[data-settings-category]')?.getAttribute('data-settings-category'))
      .toBe('playback');
    expect(item.querySelector('.settings-item-title')?.textContent).toBe('Live preview');
    expect(item.querySelector('.settings-item-hint')?.textContent)
      .toBe('Watch live channels in a small window while you browse.');
    expect(item.querySelector('.toggle-option.active')?.getAttribute('data-value')).toBe('off');
    expect(storageMock.setLivePreview).not.toHaveBeenCalled();
  });

  it.each([false, true])('saves live preview from %s without reloading sources', (enabled) => {
    state.playlists = [];
    state.livePreview = enabled;
    settings.render();
    const activeValue = () => container.querySelector('#live-preview-setting .toggle-option.active')
      ?.getAttribute('data-value');
    expect(activeValue()).toBe(enabled ? 'on' : 'off');

    click(`#live-preview-setting [data-value="${enabled ? 'off' : 'on'}"]`);
    expect(activeValue()).toBe(enabled ? 'off' : 'on');
    expect(state.livePreview).toBe(enabled);
    expect(storageMock.setLivePreview).not.toHaveBeenCalled();

    click('#save-settings');
    expect(storageMock.setLivePreview).toHaveBeenCalledExactlyOnceWith(!enabled);
    expect(state.livePreview).toBe(!enabled);
    expect(onSave).toHaveBeenCalledWith('apply');
    expect(storageMock.setAutoPlay).toHaveBeenCalledWith(false);
    settings.render();
    expect(activeValue()).toBe(enabled ? 'off' : 'on');
  });

  it.each([false, true])('discards an unsaved live preview change from %s on Cancel', (enabled) => {
    state.livePreview = enabled;
    settings.render();
    click(`#live-preview-setting [data-value="${enabled ? 'off' : 'on'}"]`);
    click('#cancel-settings');
    expect(onSave).toHaveBeenCalledWith('cancel');
    expect(storageMock.setLivePreview).not.toHaveBeenCalled();
    expect(state.livePreview).toBe(enabled);
    settings.render();
    expect(container.querySelector('#live-preview-setting .toggle-option.active')?.getAttribute('data-value'))
      .toBe(enabled ? 'on' : 'off');
  });

  it('persists trimmed playlists, EPG and auto-play, then reloads', () => {
    const names = container.querySelectorAll<HTMLInputElement>('.playlist-name');
    const urls = container.querySelectorAll<HTMLInputElement>('.playlist-url');
    names[0].value = 'My';
    urls[0].value = '  http://x  ';
    names[1].value = 'Unnamed';
    urls[1].value = '   '; // blank URL -> dropped
    click('#add-epg-source');
    container.querySelector<HTMLInputElement>('.manual-epg-url')!.value = ' http://epg ';
    click('#auto-play [data-value="on"]');

    click('#save-settings');

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([{ id: expect.any(String), name: 'My', url: 'http://x', source: 'url' }]);
    expect(storageMock.setManualEpgSources).toHaveBeenCalledWith([
      { url: 'http://epg', playlistIds: [] },
    ]);
    expect(storageMock.setAutoPlay).toHaveBeenCalledWith(true);
    expect(onSave).toHaveBeenCalledWith('reload'); // playlist + EPG changed
  });

  it("reloads when a playlist is re-id'd (same name+url, new id)", () => {
    // Delete + re-add of the same name/url gives the row a fresh id; the
    // signature must notice the id changed (else cache keeps the old id).
    state.playlists = [{ id: 'a', name: 'P', url: 'http://p' }];
    settings.render();
    container.querySelector<HTMLElement>(
      '#playlist-entries .settings-row:not(.playlist-header-row)')!.dataset.id = 'b';
    click('#save-settings');
    expect(onSave).toHaveBeenCalledWith('reload');
  });

  it('applies a display-only change without a full reload', () => {
    state.playlists = [{ id: 'p1', name: 'P', url: 'http://p' }]; // unchanged by the form
    settings.render();
    click('#tz-mode [data-value="feed"]'); // only the time zone changes
    click('#save-settings');
    expect(storageMock.setTzMode).toHaveBeenCalledWith('feed');
    expect(onSave).toHaveBeenCalledWith('apply'); // no re-fetch
  });

  it('saves the guide layout as a display-only change', () => {
    state.playlists = [{ id: 'p1', name: 'P', url: 'http://p' }];
    settings.render();
    click('#guide-layout [data-value="timeline"]');
    click('#save-settings');
    expect(storageMock.setGuideLayout).toHaveBeenCalledWith('timeline');
    expect(onSave).toHaveBeenCalledWith('apply');
  });

  it('persists the selected app language as a display-only change', () => {
    state.playlists = [{ id: 'p1', name: 'P', url: 'http://p' }];
    settings.render();
    click('#app-language [data-dropdown-trigger]');
    click('#app-language [data-dropdown-value="zh-CN"]');
    click('#save-settings');
    expect(storageMock.setLocalePreference).toHaveBeenCalledWith('zh-CN');
    expect(onSave).toHaveBeenCalledWith('apply');
  });

  it('saves reconnect attempts without forcing a full data reload', () => {
    state.playlists = [];
    settings.render();

    click('#live-reconnect-attempts [data-dropdown-value="5"]');
    click('#save-settings');

    expect(storageMock.setLiveReconnectAttempts).toHaveBeenCalledWith(5);
    expect(onSave).toHaveBeenCalledWith('apply');
  });

  it.each(['max1080', 'max1440'])('saves the Video quality %s under Playback', quality => {
    state.playlists = [];
    settings.render();
    const dropdown = container.querySelector('#settings-playback #video-quality');
    expect(dropdown).not.toBeNull();

    click('#video-quality [data-dropdown-trigger]');
    click(`#video-quality [data-dropdown-value="${quality}"]`);
    click('#save-settings');

    expect(storageMock.setVideoQuality).toHaveBeenCalledWith(quality);
    expect(onSave).toHaveBeenCalledWith('apply');
  });

  it('saves the HTTP headers mode, Local proxy included', () => {
    state.playlists = [];
    settings.render();
    const option = (value: string) => container.querySelector<HTMLButtonElement>(`#header-playback [data-value="${value}"]`)!;
    expect(option('luna').classList.contains('active')).toBe(true);
    expect(option('proxy').disabled).toBe(false);
    expect(option('proxy').hasAttribute('data-focusable')).toBe(true);

    click('#header-playback [data-value="off"]');
    click('#save-settings');

    expect(storageMock.setHeaderPlayback).toHaveBeenCalledWith('off');
    expect(onSave).toHaveBeenCalledWith('apply');

    click('#header-playback [data-value="proxy"]');
    click('#save-settings');

    expect(storageMock.setHeaderPlayback).toHaveBeenLastCalledWith('proxy');
    expect(state.headerPlayback).toBe('proxy');
  });

  it('saves playlist and guide refresh intervals without forcing a data reload', () => {
    settings.render();

    click('#playlist-refresh-interval [data-dropdown-value="12"]');
    click('#epg-refresh-interval [data-dropdown-value="0"]');
    state.playlists = [];
    click('#save-settings');

    expect(storageMock.setPlaylistRefreshIntervalHours).toHaveBeenCalledWith(12);
    expect(storageMock.setEpgRefreshIntervalHours).toHaveBeenCalledWith(0);
    expect(storageMock.setXtreamCatalogRefreshIntervalHours).not.toHaveBeenCalled();
    expect(onSave).toHaveBeenCalledWith('apply');
  });

  it('saves the Xtream catalog refresh interval when the control is available', () => {
    state.playlists = [{
      id: 'x1',
      name: 'Account',
      url: 'http://host',
      source: 'xtream',
      xtream: { username: 'u', password: 'p' },
    }];
    settings.render();

    click('#xtream-catalog-refresh-interval [data-dropdown-value="12"]');
    click('#save-settings');

    expect(storageMock.setXtreamCatalogRefreshIntervalHours).toHaveBeenCalledWith(12);
  });

  it('renders the Settings title in Simplified Chinese', () => {
    setLocale('zh-CN');
    settings.render();
    expect(container.querySelector('.settings-title')?.textContent).toBe('设置');
    expect(container.querySelector('#app-language')?.closest('.settings-section')
      ?.querySelector('h3')?.textContent).toBe('语言 / Language');
    expect(container.querySelector('#app-language .dropdown-current')?.textContent).toBe('跟随系统');
  });

  it('defaults a missing name to "Playlist N"', () => {
    const urls = container.querySelectorAll<HTMLInputElement>('.playlist-url');
    urls[0].value = 'http://only';
    click('#save-settings');
    expect(storageMock.setPlaylists).toHaveBeenCalledWith([{ id: expect.any(String), name: 'Playlist 1', url: 'http://only', source: 'url' }]);
  });

  it('selecting the Feed option persists the feed mode', () => {
    const activeTz = () => container.querySelector('#tz-mode .toggle-option.active')!.getAttribute('data-value');
    expect(activeTz()).toBe('device'); // default
    click('#tz-mode [data-value="feed"]');
    expect(activeTz()).toBe('feed');
    click('#save-settings');
    expect(storageMock.setTzMode).toHaveBeenCalledWith('feed');
  });

  it('selecting Active persists the channel cycle mode, defaulting to Global', () => {
    const activeMode = () => container.querySelector('#channel-cycle-mode .toggle-option.active')!.getAttribute('data-value');
    expect(activeMode()).toBe('global'); // default — preserves pre-scoping behavior
    click('#channel-cycle-mode [data-value="active"]');
    expect(activeMode()).toBe('active');
    click('#save-settings');
    expect(storageMock.setChannelCycleMode).toHaveBeenCalledWith('active');
  });

  it('shows native names in More languages and finds them by native or English name', () => {
    settings.render();
    const presets = new Set(Array.from(container.querySelectorAll<HTMLElement>('#os-pref-lang [data-dropdown-value]'),
      item => item.dataset.dropdownValue));
    click('#os-pref-lang [data-dropdown-value="more"]');
    const choices = Array.from(container.querySelectorAll<HTMLElement>('[data-language-choice]'));
    expect(choices.some(row => presets.has(row.dataset.languageChoice))).toBe(false);
    const input = container.querySelector<HTMLInputElement>('#os-language-search')!;
    const search = (query: string) => {
      input.value = query;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return container.querySelector('[data-language-choice]')?.textContent;
    };
    for (const [native, fallback] of [['ᱥᱟᱱᱛᱟᱲᱤ', 'Santali'], ['ܣܘܪܝܝܐ', 'Syriac']]) {
      expect(search(native)).toBe(fallback);
    }
    expect(search('Brazilian Portuguese')).toBeUndefined();
    expect(container.querySelector('#os-language-results')?.textContent).toContain('No results found.');

    const code = ISO6391.getCode('Dutch');
    const name = ISO6391.getNativeName(code);
    expect(search(name.toUpperCase())).toBe(name);
    expect(search('Dut')).toBe(name);
    click(`[data-language-choice="${code}"]`);
    click('#save-settings');
    expect(state.onlineSubtitles.preferredLanguage).toBe(code);
    settings.render();
    expect(container.querySelector('#os-pref-lang .dropdown-current')?.textContent).toBe(name);
    expect(container.querySelector('#os-language-search')).toBeNull();
  });

  it('adds a non-preset language received from the phone without closing the menu', () => {
    settings.render();
    click('#os-pref-lang [data-dropdown-trigger]');
    const code = ISO6391.getCode('Dutch');
    state.onlineSubtitles.preferredLanguage = code;
    settings.applyExternalChanges({ subtitles: true, ai: false });
    expect(container.querySelector('#os-pref-lang.open .active')?.textContent).toBe(ISO6391.getNativeName(code));
  });

  it('saves online subtitle credentials', () => {
    settings.render();
    (container.querySelector('#subdl-key') as HTMLInputElement).value = 'SK';
    (container.querySelector('#os-key') as HTMLInputElement).value = 'OK';
    (container.querySelector('#os-user') as HTMLInputElement).value = 'u';
    (container.querySelector('#os-pass') as HTMLInputElement).value = 'p';
    click('#os-pref-lang [data-dropdown-value="zh-CN"]');
    click('#save-settings');
    const cfg = storageMock.getOnlineSubtitleConfig();
    expect(cfg.subdl.apiKey).toBe('SK');
    expect(cfg.opensubtitles).toMatchObject({ apiKey: 'OK', username: 'u', password: 'p' });
    expect(cfg.preferredLanguage).toBe('zh-CN');
  });

  it('saves the audio language, the subtitle display, and the TMDB key', () => {
    settings.render();
    expect(container.querySelector('#os-pref-lang .dropdown-current')?.textContent).toBe('Off');
    expect(container.querySelector('#audio-pref-lang .dropdown-current')?.textContent).toBe('Default track');
    click('#audio-pref-lang [data-dropdown-value="original"]');
    click('#show-subtitles [data-value="always"]');
    (container.querySelector('#tmdb-key') as HTMLInputElement).value = ' k1 ';
    click('#save-settings');
    expect(state.trackLanguages).toEqual({ audioLanguage: 'original', hideSameLanguageSubtitles: false, tmdbApiKey: 'k1' });
  });

  it('offers spoken Chinese for audio and written Chinese for subtitles', () => {
    settings.render();
    const values = (id: string) => Array.from(container.querySelectorAll<HTMLElement>(`#${id} [data-dropdown-value]`),
      item => item.dataset.dropdownValue);
    expect(values('audio-pref-lang')).toEqual(expect.arrayContaining(['zh', 'yue']));
    expect(values('audio-pref-lang')).not.toContain('zh-CN');
    expect(values('os-pref-lang')).toEqual(expect.arrayContaining(['zh-CN', 'zh-TW']));
    expect(values('os-pref-lang')).not.toContain('yue');
  });

  it('finds an audio language in More languages', () => {
    settings.render();
    click('#audio-pref-lang [data-dropdown-value="more"]');
    const input = container.querySelector<HTMLInputElement>('#os-language-search')!;
    const code = ISO6391.getCode('Dutch');
    input.value = 'Dutch';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    click(`[data-language-choice="${code}"]`);
    expect(container.querySelector('#audio-pref-lang .dropdown-current')?.textContent).toBe(ISO6391.getNativeName(code));
    expect(container.querySelector('#os-pref-lang .dropdown-current')?.textContent).toBe('Off');
    click('#save-settings');
    expect(state.trackLanguages.audioLanguage).toBe(code);
  });

  it('shows track settings saved on the phone, keeping a choice made here', () => {
    settings.render();
    click('#show-subtitles [data-value="always"]');
    state.trackLanguages = { audioLanguage: 'original', hideSameLanguageSubtitles: true, tmdbApiKey: 'k2' };
    settings.applyExternalChanges({ subtitles: true, ai: false });
    expect(container.querySelector('#audio-pref-lang .dropdown-current')?.textContent).toBe('Original language');
    expect((container.querySelector('#tmdb-key') as HTMLInputElement).value).toBe('k2');
    expect(container.querySelector('#show-subtitles .toggle-option.active')?.getAttribute('data-value')).toBe('always');

    settings.render();
    state.trackLanguages = { ...state.trackLanguages, hideSameLanguageSubtitles: false };
    settings.applyExternalChanges({ subtitles: true, ai: false });
    expect(container.querySelector('#show-subtitles .toggle-option.active')?.getAttribute('data-value')).toBe('always');
  });

  it('keeps a phone-saved audio language that arrives while the audio menu is open or searching', () => {
    settings.render();
    click('#audio-pref-lang [data-dropdown-trigger]');
    state.trackLanguages = { ...state.trackLanguages, audioLanguage: 'original' };
    settings.applyExternalChanges({ subtitles: true, ai: false });
    expect(container.querySelector('#audio-pref-lang.open .active')?.textContent).toBe('Original language');

    click('#audio-pref-lang [data-dropdown-value="more"]');
    state.trackLanguages = { ...state.trackLanguages, audioLanguage: 'fr' };
    settings.applyExternalChanges({ subtitles: true, ai: false });
    click('#save-settings');
    expect(state.trackLanguages.audioLanguage).toBe('fr');
  });

  it('saves the Assrt token', () => {
    settings.render();
    (container.querySelector('#assrt-key') as HTMLInputElement).value = 'AZ';
    click('#save-settings');
    expect(storageMock.getOnlineSubtitleConfig().assrt.apiKey).toBe('AZ');
  });

  it('saves the AI endpoint and limits, and forgets detected capabilities for a new model', () => {
    state.llm = {
      ...defaultLlmConfig(),
      capabilities: { signature: 'x', structured: 'json_schema', effort: '', thinkingFields: false, maxCompletionTokens: false, maxOutputTokens: 0, checkedAt: 1 },
    };
    settings.render();
    click('#ai-enabled [data-value="on"]');
    const field = (id: string) => container.querySelector<HTMLInputElement>(`#${id}`)!;
    field('ai-base-url').value = ' http://host:8080/v1 ';
    field('ai-api-key').value = 'k1';
    field('ai-model').value = 'm1';
    field('ai-extra-headers').value = 'api-key: k2';
    click('#ai-context-size [data-dropdown-value="8192"]');
    click('#ai-daily-requests [data-dropdown-value="500"]');
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenCalledWith(expect.objectContaining({
      enabled: true,
      baseUrl: 'http://host:8080/v1',
      apiKey: 'k1',
      model: 'm1',
      extraHeaders: 'api-key: k2',
      contextTokens: 8192,
      dailyRequestCap: 500,
      dailyTokenCap: 0,
      capabilities: null,
    }));
  });

  it('shows today\'s AI usage', () => {
    settings.render();
    expect(container.querySelector('#ai-usage')?.textContent).toBe('Today: Requests 3 · Tokens 1,234');
  });

  it('tests the AI connection with the unsaved form values', async () => {
    llmMock.testConnection.mockResolvedValue({ models: ['m0', 'm1'], capabilities: {} });
    settings.render();
    container.querySelector<HTMLInputElement>('#ai-base-url')!.value = 'http://host:8080/v1';
    container.querySelector<HTMLInputElement>('#ai-model')!.value = 'm1';
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Connected · 2 models'));
    expect(llmMock.testConnection).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'http://host:8080/v1', model: 'm1' }));
    expect(container.querySelector('#ai-status')?.classList.contains('ok')).toBe(true);
    expect(storageMock.setLlmConfig).not.toHaveBeenCalled();
  });

  it('fits Context size to what the server reports, keeping a smaller choice', async () => {
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://host:8080/v1' };
    settings.render();
    const size = (): string | undefined => container.querySelector<HTMLElement>('#ai-context-size')?.dataset.value;
    const test = async (contextTokens: number, expected: string): Promise<void> => {
      llmMock.testConnection.mockResolvedValueOnce({ models: ['m1'], capabilities: {}, contextTokens });
      const calls = llmMock.testConnection.mock.calls.length;
      click('#ai-test-connection');
      await vi.waitFor(() => expect(llmMock.testConnection).toHaveBeenCalledTimes(calls + 1));
      await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Connected · 1 model'));
      expect(size()).toBe(expected);
    };
    container.querySelector<HTMLInputElement>('#ai-model')!.value = 'm1';
    // A LAN server that reported nothing starts at the LAN default.
    expect(size()).toBe('8192');

    await test(262144, '128000');
    await test(8192, '8192');
    // A size Test connection set may rise again for a larger server.
    await test(40960, '32000');
    // Below every preset, the smallest one is closest.
    await test(1024, '2048');

    // A size the user picks stays when a server reports more.
    container.querySelector<HTMLElement>('#ai-context-size [data-dropdown-value="4096"]')!.click();
    expect(size()).toBe('4096');
    await test(40960, '4096');

    // The detected size is saved, so a later session may raise it too.
    await test(2048, '2048');
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenLastCalledWith(expect.objectContaining({
      contextTokens: 2048,
      detectedContextTokens: 2048,
    }));
  });

  it('shows 8192 as the default Context size for a LAN server and 16000 online, until one is picked', () => {
    settings.render();
    const size = (): string | undefined => container.querySelector<HTMLElement>('#ai-context-size')?.dataset.value;
    const address = (url: string): void => {
      const input = container.querySelector<HTMLInputElement>('#ai-base-url')!;
      input.value = url;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    expect(size()).toBe('16000');
    address('192.168.1.10:8080/v1');
    expect(size()).toBe('8192');
    address('https://api.host.test/v1');
    expect(size()).toBe('16000');
    address('http://127.0.0.1:8080/v1');
    expect(size()).toBe('8192');
    // Saved as the default, so it keeps following the server.
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenLastCalledWith(expect.objectContaining({ contextTokens: 0 }));

    // A size picked in the form stays whatever the address.
    container.querySelector<HTMLElement>('#ai-context-size [data-dropdown-value="16000"]')!.click();
    address('http://192.168.1.11:8080/v1');
    expect(size()).toBe('16000');
  });

  it('shows the LAN default for a saved LAN server that reported no context', () => {
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://192.168.1.10:8080/v1' };
    settings.render();
    expect(container.querySelector<HTMLElement>('#ai-context-size')?.dataset.value).toBe('8192');
  });

  it('drops a Context size learned from one server when the address moves to another', () => {
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://192.168.1.10:8080/v1', model: 'm1', contextTokens: 32000, detectedContextTokens: 32000 };
    settings.render();
    const size = (): string | undefined => container.querySelector<HTMLElement>('#ai-context-size')?.dataset.value;
    const address = (url: string): void => {
      const input = container.querySelector<HTMLInputElement>('#ai-base-url')!;
      input.value = url;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    expect(size()).toBe('32000');
    address('https://api.host.test/v1');
    expect(size()).toBe('16000');
    address('192.168.1.10:8080/v1');
    expect(size()).toBe('32000');
    address('http://192.168.1.11:8080/v1');
    expect(size()).toBe('8192');
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenLastCalledWith(expect.objectContaining({ contextTokens: 0, detectedContextTokens: 0 }));
  });

  it('does not keep a size Test connection read once the address or model changes', async () => {
    const size = (): string | undefined => container.querySelector<HTMLElement>('#ai-context-size')?.dataset.value;
    const type = (id: string, value: string): void => {
      const input = container.querySelector<HTMLInputElement>(id)!;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const test = async (): Promise<void> => {
      llmMock.testConnection.mockResolvedValueOnce({ models: ['m1'], capabilities: {}, contextTokens: 32768 });
      click('#ai-test-connection');
      await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Connected · 1 model'));
      expect(size()).toBe('32000');
    };
    state.llm = { ...defaultLlmConfig(), baseUrl: 'https://api.host.test/v1', model: 'm1' };
    settings.render();
    await test();
    type('#ai-base-url', 'http://192.168.1.20:8080/v1');
    expect(size()).toBe('8192');
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenLastCalledWith(expect.objectContaining({ contextTokens: 0, detectedContextTokens: 0 }));

    state.llm = { ...defaultLlmConfig(), baseUrl: 'https://api.host.test/v1', model: 'm1' };
    settings.render();
    await test();
    type('#ai-model', 'm2');
    expect(size()).toBe('16000');
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'm2', contextTokens: 0, detectedContextTokens: 0 }));
  });

  it('shows and saves the default for another model on the server a size was learned from, and the learned size again for its model', () => {
    const size = (): string | undefined => container.querySelector<HTMLElement>('#ai-context-size')?.dataset.value;
    const model = (value: string): void => {
      const input = container.querySelector<HTMLInputElement>('#ai-model')!;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://192.168.1.10:8080/v1', model: 'm1', contextTokens: 32000, detectedContextTokens: 32000 };
    settings.render();
    expect(size()).toBe('32000');
    model('m2');
    expect(size()).toBe('8192');
    model('m1');
    expect(size()).toBe('32000');
    model('m2');
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'm2', contextTokens: 0, detectedContextTokens: 0 }));

  });

  it('drops a test\'s size for another model to the default, not to a size learned for the first model', async () => {
    const size = (): string | undefined => container.querySelector<HTMLElement>('#ai-context-size')?.dataset.value;
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://192.168.1.10:8080/v1', model: 'm1', contextTokens: 32000, detectedContextTokens: 32000 };
    settings.render();
    llmMock.testConnection.mockResolvedValueOnce({ models: ['m1'], capabilities: {}, contextTokens: 16384 });
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Connected · 1 model'));
    expect(size()).toBe('16000');
    const input = container.querySelector<HTMLInputElement>('#ai-model')!;
    input.value = 'm2';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(size()).toBe('8192');
  });

  it('keeps a picked size for another model on the server', () => {
    const size = (): string | undefined => container.querySelector<HTMLElement>('#ai-context-size')?.dataset.value;
    const model = (value: string): void => {
      const input = container.querySelector<HTMLInputElement>('#ai-model')!;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://192.168.1.10:8080/v1', model: 'm1', contextTokens: 4096, detectedContextTokens: 32000 };
    settings.render();
    model('m2');
    expect(size()).toBe('4096');
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'm2', contextTokens: 4096 }));
  });

  it('keeps 16000 picked for a LAN server, shown and saved, whatever the address', () => {
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://192.168.1.10:8080/v1', contextTokens: 16000 };
    settings.render();
    const size = (): string | undefined => container.querySelector<HTMLElement>('#ai-context-size')?.dataset.value;
    expect(size()).toBe('16000');
    const input = container.querySelector<HTMLInputElement>('#ai-base-url')!;
    input.value = 'http://192.168.1.11:8080/v1';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(size()).toBe('16000');
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenLastCalledWith(expect.objectContaining({ contextTokens: 16000 }));
  });

  it('names the AI connection failure', async () => {
    settings.render();
    container.querySelector<HTMLInputElement>('#ai-model')!.value = 'm1';
    llmMock.testConnection.mockRejectedValueOnce(new LlmError('auth', 'HTTP 401', 401));
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Invalid API key'));
    expect(container.querySelector('#ai-status')?.classList.contains('err')).toBe(true);

    llmMock.testConnection.mockRejectedValueOnce(new LlmError('config', 'HTTP 404', 404, 0, 'address'));
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent)
      .toBe('Check the server URL. It usually ends in /v1.'));

    llmMock.testConnection.mockRejectedValueOnce(new LlmError('config', 'HTTP 404', 404));
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Model not found'));

    llmMock.testConnection.mockRejectedValueOnce(new LlmError('config', 'HTTP 400', 400, 0, 'model'));
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Model not found'));

    // A working key the account may not use for this model is not "Invalid API key".
    llmMock.testConnection.mockRejectedValueOnce(new LlmError('config', 'HTTP 403', 403, 0, 'permission'));
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Server error (403)'));

    llmMock.testConnection.mockRejectedValueOnce(new LlmError('rate', 'HTTP 429', 429));
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent)
      .toBe('Rate limit or quota reached. Try again later.'));

    container.querySelector<HTMLInputElement>('#ai-base-url')!.value = 'http://host:8080/v1';
    container.querySelector<HTMLInputElement>('#ai-model')!.value = '';
    llmMock.listModels.mockResolvedValueOnce([]);
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent)
      .toBe('Enter the server URL and model first.'));
  });

  it('reports a working model as connected even when the server lists it under another name', async () => {
    llmMock.testConnection.mockResolvedValue({ models: ['m1:latest'], capabilities: {} });
    settings.render();
    container.querySelector<HTMLInputElement>('#ai-model')!.value = 'm1';
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Connected · 1 model'));
  });

  it('fills in the model when a server with an empty model serves exactly one', async () => {
    llmMock.listModels.mockResolvedValueOnce(['m1']);
    llmMock.testConnection.mockResolvedValueOnce({ models: ['m1'], capabilities: {} });
    settings.render();
    container.querySelector<HTMLInputElement>('#ai-base-url')!.value = 'http://host:8080/v1';
    container.querySelector<HTMLInputElement>('#ai-model')!.value = '';
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Connected · 1 model'));
    expect(container.querySelector<HTMLInputElement>('#ai-model')!.value).toBe('m1');
    expect(llmMock.testConnection).toHaveBeenCalledWith(expect.objectContaining({ model: 'm1' }));
  });

  it('still asks for a model when the server serves several, or none can be listed', async () => {
    settings.render();
    container.querySelector<HTMLInputElement>('#ai-base-url')!.value = 'http://host:8080/v1';
    container.querySelector<HTMLInputElement>('#ai-model')!.value = '';
    llmMock.listModels.mockResolvedValueOnce(['m1', 'm2']);
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Enter the server URL and model first.'));
    expect(container.querySelector<HTMLInputElement>('#ai-model')!.value).toBe('');
    expect(llmMock.testConnection).not.toHaveBeenCalled();

    llmMock.listModels.mockRejectedValueOnce(new LlmError('network', 'Request failed'));
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Can’t reach the server'));
  });

  it('runs one connection test at a time', async () => {
    let finish!: () => void;
    llmMock.testConnection.mockImplementation(() => new Promise((resolve) => {
      finish = () => resolve({ models: [], capabilities: {} });
    }));
    settings.render();
    click('#ai-test-connection');
    click('#ai-test-connection');
    expect(llmMock.testConnection).toHaveBeenCalledTimes(1);
    const button = container.querySelector('#ai-test-connection')!;
    expect(button.classList.contains('is-busy')).toBe(true);
    expect(button.hasAttribute('data-focusable')).toBe(true);
    finish();
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Connected'));
    expect(button.classList.contains('is-busy')).toBe(false);
  });

  it('keeps the D-pad on Test connection while it checks and after', async () => {
    let finish: (value: { models: string[]; capabilities: object }) => void = () => undefined;
    llmMock.testConnection.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    settings.render();
    container.querySelector<HTMLInputElement>('#ai-model')!.value = 'm1';
    const focused = () => container.querySelector<HTMLElement>('[data-focusable].focused')?.id;
    container.querySelector('#ai-test-connection')!.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    settings.handleAction('select');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Checking…'));
    expect(focused()).toBe('ai-test-connection');
    // OK while it checks starts no second test.
    settings.handleAction('select');
    expect(llmMock.testConnection).toHaveBeenCalledTimes(1);
    finish({ models: ['m1'], capabilities: {} });
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Connected · 1 model'));
    expect(focused()).toBe('ai-test-connection');
  });

  it('adds a missing http:// and saves what the connection test detected', async () => {
    const signature = capabilitySignature({ ...defaultLlmConfig(), baseUrl: 'http://192.168.1.5:11434/v1', model: 'm1' });
    const tested: LlmCapabilities = { signature, structured: 'json_object', effort: '', thinkingFields: true, maxCompletionTokens: false, maxOutputTokens: 0, checkedAt: 2 };
    llmMock.testConnection.mockResolvedValue({ models: [], capabilities: tested });
    state.llm = {
      ...defaultLlmConfig(),
      baseUrl: 'http://192.168.1.5:11434/v1',
      model: 'm1',
      capabilities: { ...tested, structured: 'prompt', checkedAt: 1 },
    };
    settings.render();
    container.querySelector<HTMLInputElement>('#ai-base-url')!.value = '192.168.1.5:11434/v1';
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Connected'));
    expect(llmMock.testConnection).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'http://192.168.1.5:11434/v1' }));
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: 'http://192.168.1.5:11434/v1',
      capabilities: tested,
    }));

    // A later save must not bring the old test back over what requests learned since.
    const learned = { ...tested, maxCompletionTokens: true, checkedAt: 3 };
    state.llm = { ...state.llm, capabilities: learned };
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenLastCalledWith(expect.objectContaining({ capabilities: learned }));
  });

  it('clears a saved key from the form when the address moves to another server, and restores it on return', () => {
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://host:8080/v1', model: 'm1', apiKey: 'k1', extraHeaders: 'api-key: k2' };
    settings.render();
    const url = container.querySelector<HTMLInputElement>('#ai-base-url')!;
    const key = container.querySelector<HTMLInputElement>('#ai-api-key')!;
    const headers = container.querySelector<HTMLInputElement>('#ai-extra-headers')!;
    const type = (value: string) => {
      url.value = value;
      url.dispatchEvent(new Event('input', { bubbles: true }));
    };
    type('http://host:8080/v1/');
    expect(key.value).toBe('k1');
    type('other.lan:8080/v1');
    expect([key.value, headers.value]).toEqual(['', '']);
    type('host:8080/v1');
    expect([key.value, headers.value]).toEqual(['k1', 'api-key: k2']);
    type('other.lan:8080/v1');
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenCalledWith(expect.objectContaining({ apiKey: '', extraHeaders: '' }));
  });

  it('keeps the saved key from a new server even when the headers were edited first', () => {
    state.llm = { ...defaultLlmConfig(), baseUrl: 'https://api.host.test/v1', model: 'm1', apiKey: 'k1', extraHeaders: '' };
    settings.render();
    const url = container.querySelector<HTMLInputElement>('#ai-base-url')!;
    const headers = container.querySelector<HTMLInputElement>('#ai-extra-headers')!;
    headers.value = 'X-Org: o1';
    url.value = 'http://192.168.1.5:8080/v1';
    url.dispatchEvent(new Event('input', { bubbles: true }));
    expect(container.querySelector<HTMLInputElement>('#ai-api-key')!.value).toBe('');
    expect(headers.value).toBe('X-Org: o1');
  });

  it('shows phone-saved AI and subtitle values without discarding edits made on the TV', () => {
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://host:8080/v1', model: 'm1', apiKey: 'k1' };
    settings.render();
    const field = (id: string) => container.querySelector<HTMLInputElement>(`#${id}`)!;
    field('subdl-key').value = 'typed-on-tv';
    click('#ai-enabled [data-value="on"]');

    state.llm = { ...state.llm, model: 'm2', apiKey: 'k2' };
    state.onlineSubtitles = { ...state.onlineSubtitles, preferredLanguage: 'zh-CN', subdl: { apiKey: 'from-phone' } };
    settings.applyExternalChanges({ subtitles: true, ai: true });

    expect(field('ai-model').value).toBe('m2');
    expect(field('ai-api-key').value).toBe('k2');
    expect(field('subdl-key').value).toBe('typed-on-tv');
    expect(container.querySelector<HTMLElement>('#os-pref-lang')!.dataset.value).toBe('zh-CN');
    expect(container.querySelector('#ai-enabled .toggle-option.active')?.getAttribute('data-value')).toBe('on');
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenCalledWith(expect.objectContaining({ model: 'm2', apiKey: 'k2', enabled: true }));
  });

  it('keeps a cleared key restorable across a phone change on the same server', () => {
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://host:8080/v1', model: 'm1', apiKey: 'k1' };
    settings.render();
    const field = (id: string) => container.querySelector<HTMLInputElement>(`#${id}`)!;
    const typeUrl = (value: string) => {
      field('ai-base-url').value = value;
      field('ai-base-url').dispatchEvent(new Event('input', { bubbles: true }));
    };
    typeUrl('http://other.lan:8080/v1');
    expect(field('ai-api-key').value).toBe('');
    // The phone changes only the model, on the same server.
    state.llm = { ...state.llm, model: 'm2' };
    settings.applyExternalChanges({ subtitles: false, ai: true });
    typeUrl('http://host:8080/v1');
    expect(field('ai-api-key').value).toBe('k1');
  });

  it('drops a key typed on the TV when the phone moves the endpoint to another server', () => {
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://host:8080/v1', model: 'm1', apiKey: 'k1' };
    settings.render();
    const field = (id: string) => container.querySelector<HTMLInputElement>(`#${id}`)!;
    field('ai-api-key').value = 'typed-on-tv';
    state.llm = { ...state.llm, baseUrl: 'http://other.lan:8080/v1', apiKey: '' };
    settings.applyExternalChanges({ subtitles: false, ai: true });
    expect(field('ai-base-url').value).toBe('http://other.lan:8080/v1');
    expect(field('ai-api-key').value).toBe('');
  });

  it('keeps a phone key out of a form whose address was typed for another server', () => {
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://host-a:8080/v1', model: 'm1', apiKey: 'kA' };
    settings.render();
    const field = (id: string) => container.querySelector<HTMLInputElement>(`#${id}`)!;
    const typeUrl = (value: string) => {
      field('ai-base-url').value = value;
      field('ai-base-url').dispatchEvent(new Event('input', { bubbles: true }));
    };
    typeUrl('http://host-b:8080/v1');
    // The phone moves the endpoint to C with a new key.
    state.llm = { ...state.llm, baseUrl: 'http://host-c:8080/v1', apiKey: 'kC', extraHeaders: 'api-key: hC' };
    settings.applyExternalChanges({ subtitles: false, ai: true });
    expect(field('ai-base-url').value).toBe('http://host-b:8080/v1');
    expect([field('ai-api-key').value, field('ai-extra-headers').value]).toEqual(['', '']);
    // Typing the phone's server brings its key back; leaving it clears it again.
    typeUrl('host-c:8080/v1');
    expect([field('ai-api-key').value, field('ai-extra-headers').value]).toEqual(['kC', 'api-key: hC']);
    typeUrl('http://host-b:8080/v1');
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenLastCalledWith(expect.objectContaining({
      baseUrl: 'http://host-b:8080/v1', apiKey: '', extraHeaders: '',
    }));
  });

  it('keeps a key the phone adds for the saved server out of an address typed for another', () => {
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://host-a:8080/v1', model: 'm1', apiKey: '' };
    settings.render();
    const field = (id: string) => container.querySelector<HTMLInputElement>(`#${id}`)!;
    field('ai-base-url').value = 'http://host-b:8080/v1';
    field('ai-base-url').dispatchEvent(new Event('input', { bubbles: true }));
    state.llm = { ...state.llm, apiKey: 'kA2' };
    settings.applyExternalChanges({ subtitles: false, ai: true });
    expect(field('ai-api-key').value).toBe('');
  });

  it('keeps a key typed beside an address also typed here when the phone saves that same server', () => {
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://host-a:8080/v1', model: 'm1', apiKey: 'kA' };
    settings.render();
    const field = (id: string) => container.querySelector<HTMLInputElement>(`#${id}`)!;
    field('ai-base-url').value = 'http://host-c:8080/v1';
    field('ai-base-url').dispatchEvent(new Event('input', { bubbles: true }));
    field('ai-api-key').value = 'kC';
    state.llm = { ...state.llm, baseUrl: 'http://host-c:8080/v1', apiKey: '' };
    settings.applyExternalChanges({ subtitles: false, ai: true });
    expect(field('ai-api-key').value).toBe('kC');
  });

  it('keeps an open subtitle-language menu open with focus in it when the phone changes the language', () => {
    settings.render();
    const dd = container.querySelector<HTMLElement>('#os-pref-lang')!;
    click('#os-pref-lang [data-dropdown-trigger]');
    expect(dd.classList.contains('open')).toBe(true);
    state.onlineSubtitles = { ...state.onlineSubtitles, preferredLanguage: 'zh-CN' };
    settings.applyExternalChanges({ subtitles: true, ai: false });
    expect(dd.classList.contains('open')).toBe(true);
    expect(dd.dataset.value).toBe('zh-CN');
    expect(dd.querySelector('.dropdown-option.active')?.getAttribute('data-dropdown-value')).toBe('zh-CN');
  });

  it('keeps the AI connection result when the phone changes only subtitles', async () => {
    llmMock.testConnection.mockResolvedValueOnce({ models: [], capabilities: {} });
    settings.render();
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Connected'));
    settings.applyExternalChanges({ subtitles: true, ai: false });
    expect(container.querySelector('#ai-status')?.textContent).toBe('Connected');
    settings.applyExternalChanges({ subtitles: false, ai: true });
    expect(container.querySelector('#ai-status')?.textContent).toBe('');
  });

  it('puts the extra headers before Test connection, so a test uses them', () => {
    settings.render();
    const headers = container.querySelector('#ai-extra-headers')!;
    const test = container.querySelector('#ai-test-connection')!;
    expect(headers.compareDocumentPosition(test) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('ignores a connection test that outlives the form it ran on', async () => {
    let finish!: () => void;
    const tested = { signature: 'x', structured: 'json_object' as const, effort: '', thinkingFields: false, maxCompletionTokens: false, maxOutputTokens: 0, checkedAt: 2 };
    llmMock.testConnection.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ models: [], capabilities: tested });
    }));
    state.llm = { ...state.llm, capabilities: null };
    settings.render();
    click('#ai-test-connection');
    settings.render();
    const button = container.querySelector('#ai-test-connection')!;
    expect(button.hasAttribute('disabled')).toBe(false);
    finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(container.querySelector('#ai-status')?.textContent).toBe('');
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenCalledWith(expect.objectContaining({ capabilities: null }));
  });

  it('forgets a finished connection test when the form is rendered again', async () => {
    const config = { ...defaultLlmConfig(), baseUrl: 'http://ai.test/v1', model: 'm1' };
    const tested = { signature: `${config.baseUrl}|${config.model}`, structured: 'json_object' as const, effort: '', thinkingFields: false, maxCompletionTokens: false, maxOutputTokens: 0, checkedAt: 2 };
    llmMock.testConnection.mockResolvedValueOnce({ models: [], capabilities: tested });
    state.llm = config;
    settings.render();
    click('#ai-test-connection');
    await vi.waitFor(() => expect(container.querySelector('#ai-status')?.textContent).toBe('Connected'));
    settings.render();
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenCalledWith(expect.objectContaining({ capabilities: null }));
  });

  it('saves a cleared server URL and model as not configured', () => {
    state.llm = { ...defaultLlmConfig(), baseUrl: 'http://host:8080/v1', model: 'm1' };
    settings.render();
    container.querySelector<HTMLInputElement>('#ai-base-url')!.value = '';
    container.querySelector<HTMLInputElement>('#ai-model')!.value = '';
    click('#save-settings');
    expect(storageMock.setLlmConfig).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: '', model: '' }));
  });
});

describe('Settings.handleAction', () => {
  const hover = (el: Element) => el.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  const unhover = (el: Element) => el.dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));
  const rings = () => Array.from(container.querySelectorAll('.focused'));
  const key = (el: Element, init: KeyboardEventInit) =>
    el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));

  it('tints the Advanced row of the focused control only', () => {
    settings.render();
    const trigger = container.querySelector('#number-entry-osd-timeout .dropdown-trigger')!;
    hover(trigger);
    expect(rings()).toEqual([trigger]);
    expect(trigger.closest('.settings-advanced-row')?.classList.contains('is-current')).toBe(true);
    unhover(trigger);
    expect(rings()).toEqual([]);
    expect(container.querySelector('.settings-advanced-row.is-current')).toBeNull();
  });

  it('only shows a field the pointer left on the next OK, without taking the caret', () => {
    settings.render();
    const field = container.querySelector<HTMLInputElement>('#subdl-key')!;
    hover(field);
    unhover(field);
    expect(rings()).toEqual([]);

    expect(settings.handleAction('select')).toBe(true);
    expect(rings()).toEqual([field]);
    expect(document.activeElement).not.toBe(field);

    settings.handleAction('select');
    expect(document.activeElement).toBe(field);
  });

  it('keeps the ring on a field with the caret and hands it to the hovered control after', () => {
    settings.render();
    const field = container.querySelector<HTMLInputElement>('#subdl-key')!;
    const other = container.querySelector<HTMLInputElement>('#assrt-key')!;
    hover(field);
    settings.handleAction('select');
    expect(document.activeElement).toBe(field);

    hover(other);
    expect(rings()).toEqual([field]);
    unhover(field);
    expect(rings()).toEqual([field]);

    field.blur();
    expect(rings()).toEqual([other]);
  });

  it('lets Back and Up take the caret out of a field', () => {
    settings.render();
    const field = container.querySelector<HTMLInputElement>('#assrt-key')!;
    hover(field);
    settings.handleAction('select');
    expect(document.activeElement).toBe(field);

    key(field, { key: 'Escape', keyCode: 27 });
    expect(document.activeElement).not.toBe(field);
    expect(rings()).toEqual([field]);

    settings.handleAction('select');
    key(field, { key: 'ArrowUp', keyCode: 38 });
    expect(document.activeElement).not.toBe(field);
    expect(rings()).toHaveLength(1);
  });

  it('takes the caret out of a field on a remote arrow that names only its key code', () => {
    settings.render();
    const field = container.querySelector<HTMLInputElement>('#assrt-key')!;
    hover(field);
    settings.handleAction('select');
    expect(document.activeElement).toBe(field);

    expect(key(field, { keyCode: CONFIG.KEYS.UP })).toBe(false);
    expect(document.activeElement).not.toBe(field);
    expect(rings()).toHaveLength(1);

    hover(field);
    settings.handleAction('select');
    expect(document.activeElement).toBe(field);
    expect(key(field, { keyCode: CONFIG.KEYS.DOWN })).toBe(false);
    expect(document.activeElement).not.toBe(field);
    expect(rings()).toHaveLength(1);
  });

  it('takes the caret out of a field when something above Settings takes the keys', () => {
    settings.render();
    const field = container.querySelector<HTMLInputElement>('#subdl-key')!;
    hover(field);
    settings.handleAction('select');
    const elsewhere = Focus.register({ id: scopeId('test.elsewhere'), root: document.body });
    Focus.push(elsewhere);
    Focus.flush();
    expect(document.activeElement).not.toBe(field);
    Focus.pop(elsewhere);
  });

  it('does not preview the hovered swatch when Settings gives the keys away from a field', () => {
    settings.render();
    const field = container.querySelector<HTMLInputElement>('#subdl-key')!;
    const swatch = container.querySelector<HTMLElement>('.theme-swatch[data-theme-id="arctic"]')!;
    hover(field);
    settings.handleAction('select');
    const before = settings.focusScope.focusKey;
    hover(swatch);
    themeMock.previewTheme.mockClear();
    const elsewhere = Focus.register({ id: scopeId('test.elsewhere'), root: document.body });
    Focus.push(elsewhere);
    Focus.flush();
    expect(document.activeElement).not.toBe(field);
    expect(themeMock.previewTheme).not.toHaveBeenCalledWith('arctic');
    expect(settings.focusScope.focusKey).toBe(before);
    Focus.pop(elsewhere);
  });

  it('leaves Up from the first category to the host', () => {
    settings.render();
    const general = container.querySelector('[data-settings-target="general"]');
    expect(general?.classList.contains('focused')).toBe(true);
    expect(settings.handleAction('up')).toBe(false);
    expect(general?.classList.contains('focused')).toBe(true);
  });

  it('returns to the trigger of a dropdown that closed while Settings was away', () => {
    settings.render();
    click('#app-language [data-dropdown-trigger]');
    settings.handleAction('down');
    const option = container.querySelector('#app-language .dropdown-option.focused');
    expect(option).not.toBeNull();

    settings.render();
    const trigger = container.querySelector('#app-language .dropdown-trigger');
    expect(container.querySelector('#app-language')?.classList.contains('open')).toBe(false);
    expect(rings()).toEqual([trigger]);
    settings.handleAction('select');
    expect(container.querySelector('#app-language')?.classList.contains('open')).toBe(true);
  });

  it('marks the category of the control it returns to', () => {
    settings.render();
    const control = container.querySelector<HTMLElement>('#settings-guide [data-focusable]')!;
    hover(control);
    expect(rings()).toEqual([control]);

    settings.render();
    expect(rings()).toEqual([container.querySelector('#settings-guide [data-focusable]')]);
    expect(Array.from(container.querySelectorAll<HTMLElement>('.settings-nav-item.active'))
      .map(item => item.dataset.settingsTarget)).toEqual(['guide']);
  });

  it('returns to the same playlist option after a playlist is added before it', () => {
    state.playlists = [
      { id: 'p1', name: 'Alpha', url: 'http://host/a' },
      { id: 'p2', name: 'Bravo', url: 'http://host/b' },
    ];
    state.manualEpgSources = [{ url: 'http://host/a.xml', playlistIds: [] }];
    settings.render();
    hover(container.querySelector('[data-manual-epg-source] [data-playlist-id="p2"]')!);

    state.playlists = [{ id: 'p0', name: 'Charlie', url: 'http://host/c' }, ...state.playlists];
    settings.render();
    expect(rings().map(el => (el as HTMLElement).dataset.playlistId)).toEqual(['p2']);
  });

  it('returns to the same EPG source button after another source is added', () => {
    state.manualEpgSources = [
      { url: 'http://host/a.xml', playlistIds: [] },
      { url: 'http://host/b.xml', playlistIds: [] },
    ];
    settings.render();
    const second = () => container.querySelectorAll('[data-manual-epg-source]')[1];
    hover(second().querySelector('.remove-epg-source')!);

    state.manualEpgSources = [...state.manualEpgSources, { url: 'http://host/c.xml', playlistIds: [] }];
    settings.render();
    expect(rings()).toEqual([second().querySelector('.remove-epg-source')]);
  });

  it('keeps Up inside an open dropdown', () => {
    settings.render();
    click('#app-language [data-dropdown-trigger]');
    expect(settings.handleAction('up')).toBe(true);
    expect(container.querySelector('#app-language')?.classList.contains('open')).toBe(true);
  });

  it('dismisses an open dropdown and restores focus to its trigger', () => {
    settings.render();
    click('#app-language [data-dropdown-trigger]');
    expect(container.querySelector('#app-language')?.classList.contains('open')).toBe(true);

    expect(settings.dismissDropdown()).toBe(true);
    expect(container.querySelector('#app-language')?.classList.contains('open')).toBe(false);
    expect(container.querySelector('#app-language .dropdown-trigger')?.classList.contains('focused'))
      .toBe(true);
    expect(settings.dismissDropdown()).toBe(false);
  });

  it('closes an open dropdown when clicking elsewhere in Settings', () => {
    settings.render();
    click('#app-language [data-dropdown-trigger]');
    click('.settings-title');
    expect(container.querySelector('#app-language')?.classList.contains('open')).toBe(false);
  });

  it('closes an open dropdown before moving left to the category sidebar', () => {
    settings.render();
    click('#app-language [data-dropdown-trigger]');

    settings.handleAction('left');

    expect(container.querySelector('#app-language')?.classList.contains('open')).toBe(false);
    expect(container.querySelector('[data-settings-target="general"]')
      ?.classList.contains('focused')).toBe(true);
    expect(settings.dismissDropdown()).toBe(false);
  });

  it('keeps remote actions in an open dropdown after pointer focus escapes', () => {
    settings.render();
    click('#app-language [data-dropdown-trigger]');
    const save = container.querySelector<HTMLElement>('#save-settings')!;
    save.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));

    settings.handleAction('down');

    expect(container.querySelector('#app-language')?.classList.contains('open')).toBe(true);
    expect(container.querySelector('#app-language .dropdown-option.focused')).not.toBeNull();
    expect(storageMock.setPlaylists).not.toHaveBeenCalled();

    save.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    settings.handleAction('select');

    expect(container.querySelector('#app-language .dropdown-option.active')
      ?.classList.contains('focused')).toBe(true);
    expect(storageMock.setPlaylists).not.toHaveBeenCalled();
  });

  it('select activates the focused control (remote OK)', () => {
    state.playlists = [{ name: 'P1', url: 'http://a' }];
    settings.render();
    container.querySelector<HTMLElement>('#save-settings')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    settings.handleAction('select');
    expect(storageMock.setPlaylists).toHaveBeenCalled();
  });

  it('moves right from a category to its first control', () => {
    settings.render();
    const appearance = container.querySelector<HTMLElement>(
      '[data-settings-target="appearance"]',
    )!;
    appearance
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    settings.handleAction('right');
    expect(container.querySelector('.theme-swatch.focused')).not.toBeNull();
    container.querySelector('.settings-scroll')!
      .dispatchEvent(new Event('scroll', { bubbles: true }));
    expect(appearance.classList.contains('active')).toBe(true);
  });

  it('moves left from a content boundary back to the active category', () => {
    settings.render();
    click('[data-settings-target="guide"]');
    container.querySelector<HTMLElement>('#add-epg-source')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    settings.handleAction('left');
    expect(container.querySelector('[data-settings-target="guide"]')?.classList.contains('focused'))
      .toBe(true);
  });

  it('brings a picked category to the top of the pane and marks it', () => {
    settings.render();
    const main = container.querySelector<HTMLElement>('.settings-scroll')!;
    const target = container.querySelector<HTMLElement>('#settings-subtitles')!;
    let scrolled = 0;
    Object.defineProperty(main, 'scrollTop', {
      configurable: true, get: () => scrolled, set: (v: number) => { scrolled = v; },
    });
    Object.defineProperty(main, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(main, 'clientHeight', { value: 800, configurable: true });
    main.getBoundingClientRect = () => ({ top: 0 } as DOMRect);
    target.getBoundingClientRect = () => ({ top: 300 - scrolled } as DOMRect);

    click('[data-settings-target="subtitles"]');

    expect(target.getBoundingClientRect().top).toBe(main.getBoundingClientRect().top);
    expect(container.querySelector('.settings-nav-item.active')?.getAttribute('data-settings-target'))
      .toBe('subtitles');
  });

  it('leaves room for the focus glow when revealing a control in the settings scroller', () => {
    settings.render();
    Focus.setBase(() => settings.focusScope);
    const main = container.querySelector<HTMLElement>('.settings-scroll')!;
    const subdl = container.querySelector<HTMLElement>('#subdl-key')!;
    let scrolled = 0;
    Object.defineProperty(main, 'scrollTop', {
      configurable: true, get: () => scrolled, set: (v: number) => { scrolled = v; },
    });
    Object.defineProperty(main, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(main, 'clientHeight', { value: 600, configurable: true });
    main.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 } as DOMRect);
    subdl.getBoundingClientRect = () => ({
      top: 570 - scrolled,
      bottom: 620 - scrolled,
      height: 50,
    } as DOMRect);

    settings.focusScope.focus('=subdl-key', 'key');
    Focus.flush();

    // Scrolled past the input's bottom edge by at least 24px so the 20px glow clears the scroller.
    expect(scrolled).toBeGreaterThanOrEqual(44);
    expect(subdl.getBoundingClientRect().bottom).toBeLessThanOrEqual(600 - 24);
  });

  it('does not log a clipped repair when nudging a control inside the glow margin only', () => {
    settings.render();
    Focus.setBase(() => settings.focusScope);
    const main = container.querySelector<HTMLElement>('.settings-scroll')!;
    const subdl = container.querySelector<HTMLElement>('#subdl-key')!;
    let scrolled = 0;
    Object.defineProperty(main, 'scrollTop', {
      configurable: true, get: () => scrolled, set: (v: number) => { scrolled = v; },
    });
    Object.defineProperty(main, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(main, 'clientHeight', { value: 600, configurable: true });
    main.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 } as DOMRect);
    // Fully inside viewport (bottom 590 <= 600) but within the 24px glow margin.
    subdl.getBoundingClientRect = () => ({
      top: 540 - scrolled,
      bottom: 590 - scrolled,
      height: 50,
    } as DOMRect);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      settings.focusScope.focus('=subdl-key', 'key');
      Focus.flush();
      expect(scrolled).toBe(14);
      // Scroll back into the 24px margin (still unclipped) so the second pass reaches the return line.
      scrolled = 0;
      settings.focusScope.focus('=subdl-key', 'key');
      Focus.flush();
      expect(scrolled).toBe(14);
      const clippedLogs = logSpy.mock.calls.filter(args => args.join(' ').includes('reason=clipped'));
      expect(clippedLogs).toHaveLength(0);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('uses instant scroll-behavior=auto when revealing repeated key moves in settings', () => {
    settings.render();
    Focus.setBase(() => settings.focusScope);
    const main = container.querySelector<HTMLElement>('.settings-scroll')!;
    const subdl = container.querySelector<HTMLElement>('#subdl-key')!;
    const assrt = container.querySelector<HTMLElement>('#assrt-key')!;
    let scrolled = 0;
    const behaviors: string[] = [];
    Object.defineProperty(main, 'scrollTop', {
      configurable: true,
      get: () => scrolled,
      set: (v: number) => {
        behaviors.push(main.style.getPropertyValue('scroll-behavior'));
        scrolled = v;
      },
    });
    Object.defineProperty(main, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(main, 'clientHeight', { value: 600, configurable: true });
    main.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 } as DOMRect);
    subdl.getBoundingClientRect = () => ({ top: 610 - scrolled, bottom: 660 - scrolled, height: 50 } as DOMRect);
    assrt.getBoundingClientRect = () => ({ top: 720 - scrolled, bottom: 770 - scrolled, height: 50 } as DOMRect);

    settings.focusScope.focus('=subdl-key', 'key');
    Focus.flush();
    settings.focusScope.focus('=assrt-key', 'key');
    Focus.flush();

    expect(behaviors).toEqual(['', 'auto']);
    expect(main.style.getPropertyValue('scroll-behavior')).toBe('');
  });

  it('updates the weak active category when content scrolling reaches the bottom', async () => {
    settings.render();
    const main = container.querySelector<HTMLElement>('.settings-scroll')!;
    Object.defineProperties(main, {
      scrollTop: { value: 900, configurable: true },
      clientHeight: { value: 100, configurable: true },
      scrollHeight: { value: 1000, configurable: true },
    });
    main.dispatchEvent(new Event('scroll'));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(container.querySelector('.settings-nav-item.active')?.getAttribute('data-settings-target'))
      .toBe('data');
  });

  it('keeps the active category while Magic Remote hover moves elsewhere', () => {
    settings.render();
    click('[data-settings-target="appearance"]');
    container.querySelector<HTMLElement>('[data-settings-target="playback"]')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    expect(container.querySelector('.settings-nav-item.active')?.getAttribute('data-settings-target'))
      .toBe('appearance');
    expect(container.querySelector('[data-settings-target="playback"]')?.classList.contains('focused'))
      .toBe(true);
  });
});

describe('Settings uploads section', () => {
  beforeEach(() => {
    state.playlists = [
      { name: 'Manual', url: 'http://manual', source: 'url' },
      { name: 'From Phone', url: 'http://127.0.0.1:8890/uploads/from-phone.m3u', source: 'upload' },
    ];
  });

  it('renders uploaded playlists in the upload section, not the URL editor', () => {
    settings.render();
    expect(container.querySelectorAll('#playlist-entries .settings-row:not(.playlist-header-row)')).toHaveLength(1);
    expect(container.querySelector('#playlist-entries input.playlist-name')!).toHaveProperty('value', 'Manual');
    const uploadRows = container.querySelectorAll('#upload-entries .settings-row');
    expect(uploadRows).toHaveLength(1);
    expect(uploadRows[0].querySelector('label')!.textContent).toBe('From Phone');
    expect(uploadRows[0].querySelector<HTMLElement>('.remove-upload')!.dataset.url)
      .toBe('http://127.0.0.1:8890/uploads/from-phone.m3u');
  });

  it('appends the channel count to the upload label when stored', () => {
    state.playlists = [
      { name: 'My Phone List', url: 'http://127.0.0.1:8890/uploads/p.m3u', source: 'upload', count: 12 },
    ];
    settings.render();
    expect(container.querySelector('#upload-entries label')!.textContent)
      .toBe('My Phone List — 12 channels');
  });

  it('uses singular "channel" when the count is exactly 1', () => {
    state.playlists = [
      { name: 'Solo', url: 'http://127.0.0.1:8890/uploads/solo.m3u', source: 'upload', count: 1 },
    ];
    settings.render();
    expect(container.querySelector('#upload-entries label')!.textContent)
      .toBe('Solo — 1 channel');
  });

  it('falls back to the bare name when no count is available (offline / pre-reconcile storage)', () => {
    state.playlists = [
      { name: 'Anon', url: 'http://127.0.0.1:8890/uploads/anon.m3u', source: 'upload' },
    ];
    settings.render();
    expect(container.querySelector('#upload-entries label')!.textContent).toBe('Anon');
  });

  it('shows the empty-hint when there are no uploaded playlists', () => {
    state.playlists = [];
    settings.render();
    expect(container.querySelector('#upload-entries .empty-hint')?.textContent)
      .toBe('No uploaded playlists');
  });

  it('escapes a malicious upload name (no live element injected)', () => {
    state.playlists = [
      { name: '<img src=x onerror=alert(1)>', url: 'http://127.0.0.1:8890/uploads/x.m3u', source: 'upload' },
    ];
    settings.render();
    expect(container.querySelector('#upload-entries img')).toBeNull();
    expect(container.querySelector('#upload-entries label')!.textContent)
      .toContain('<img src=x onerror=');
  });

  it('keeps the uploaded playlist when the service does not confirm deletion', async () => {
    uploadMock.remove.mockResolvedValueOnce(false);
    settings.render();
    click('.remove-upload');
    await vi.waitFor(() => expect(toastMock.showToast).toHaveBeenCalled());
    expect(storageMock.setPlaylists).not.toHaveBeenCalled();
    expect(toastMock.showToast).toHaveBeenCalledWith('The setup service is currently unavailable.');
    expect(toastMock.showToast).not.toHaveBeenCalledWith('Uploaded playlist removed');
  });

  it('removeUpload calls the service, drops the entry from storage, and toasts', async () => {
    settings.render();
    container.querySelector<HTMLElement>('.remove-upload')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    // settings.removeUpload is async (awaits UploadClient.remove); flush microtasks.
    await new Promise((r) => setTimeout(r, 0));

    expect(uploadMock.remove).toHaveBeenCalledWith('from-phone');
    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      { name: 'Manual', url: 'http://manual', source: 'url' },
    ]);
    expect(toastMock.showToast).toHaveBeenCalledWith('Uploaded playlist removed');
  });

  it('save() preserves uploaded playlists alongside the edited URL list', () => {
    settings.render();
    const urls = container.querySelectorAll<HTMLInputElement>('.playlist-url');
    urls[0].value = 'http://renamed';
    container.querySelector<HTMLElement>('#save-settings')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      { id: expect.any(String), name: 'Manual', url: 'http://renamed', source: 'url' },
      { name: 'From Phone', url: 'http://127.0.0.1:8890/uploads/from-phone.m3u', source: 'upload' },
    ]);
  });

  it('renders the QR + URL when the setup service is reachable', async () => {
    setupMock.getInfo.mockResolvedValueOnce({
      ip: '192.168.1.2',
      port: 8890,
      setupUrl: 'http://192.168.1.2:8890/?token=abc123',
      manualUrl: 'http://192.168.1.2:8890',
      pairingCode: '1234',
    });
    settings.render();
    await new Promise((r) => setTimeout(r, 0));
    const info = container.querySelector('#setup-info')!;
    expect(info.closest('#settings-general')).not.toBeNull();
    expect(info.querySelector('.setup-url')!.textContent).toBe('http://192.168.1.2:8890');
    expect(info.querySelector('.setup-pairing-code')!.textContent).toContain('1234');
    const img = info.querySelector<HTMLImageElement>('img.setup-qr');
    expect(img).not.toBeNull();
    expect(img!.src.startsWith('data:image/')).toBe(true);
  });

  it('shows an unavailable message when the setup service is unreachable', async () => {
    // Default mock returns null -> service unreachable.
    settings.render();
    await new Promise((r) => setTimeout(r, 0));
    expect(container.querySelector('#setup-info')!.textContent)
      .toContain('The setup service is currently unavailable.');
  });

  it('replaces the early unavailable state when the service becomes ready', async () => {
    settings.render();
    await new Promise((r) => setTimeout(r, 0));
    setupMock.getInfo.mockResolvedValueOnce({
      ip: '192.168.1.2',
      port: 8890,
      setupUrl: 'http://192.168.1.2:8890/?token=abc123',
      manualUrl: 'http://192.168.1.2:8890',
      pairingCode: '1234',
    });

    await settings.refreshSetupInfo();

    expect(container.querySelector('#setup-info .setup-url')?.textContent)
      .toBe('http://192.168.1.2:8890');
    expect(container.querySelector('#setup-info .setup-qr')).not.toBeNull();
  });

  it('shows the current code after a reset the service could not save', async () => {
    settings.render();
    await new Promise((r) => setTimeout(r, 0));
    setupMock.resetPairing.mockResolvedValueOnce(false);
    setupMock.getInfo.mockResolvedValueOnce({
      ip: '192.0.2.10', port: 16888, pairingCode: '5678',
      setupUrl: 'http://192.0.2.10:16888/?token=t2', manualUrl: 'http://192.0.2.10:16888',
    });

    click('#reset-pairing');
    document.querySelector<HTMLElement>('.confirmation-btn[data-confirm-action="confirm"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));

    expect(toastMock.showToast).toHaveBeenCalledWith('The setup service is currently unavailable.');
    expect(container.querySelector('#setup-info .setup-pairing-code')?.textContent).toBe('5678');
  });

  it('keeps the newest pairing code when an earlier answer arrives last', async () => {
    settings.render();
    await new Promise((r) => setTimeout(r, 0));
    const info = (pairingCode: string): ServiceInfo => ({
      ip: '192.0.2.10', port: 16888, pairingCode,
      setupUrl: `http://192.0.2.10:16888/?token=t${pairingCode}`, manualUrl: 'http://192.0.2.10:16888',
    });
    let answerOld: (value: ServiceInfo) => void = () => {};
    setupMock.getInfo
      .mockImplementationOnce(() => new Promise((resolve) => { answerOld = resolve; }))
      .mockResolvedValueOnce(info('5678'));

    const older = settings.refreshSetupInfo();
    await settings.refreshSetupInfo();
    answerOld(info('1234'));
    await older;

    expect(container.querySelector('#setup-info .setup-pairing-code')?.textContent).toBe('5678');
  });
});

describe('Settings uploads auto-refresh', () => {
  // Settings reconciles + morphs the upload list on open. While the view is
  // open, app.ts subscribes to the LAN service's Luna `serviceEvents` push
  // channel and calls settings.refreshUploads() on each push (event-driven,
  // no polling).

  beforeEach(() => {
    // Open Settings with no uploads visible.
    state.playlists = [];
  });

  it('reconciles on render so an upload that arrived before opening shows up', async () => {
    // Simulate reconcile pulling in a new upload from the service.
    uploadMock.reconcile.mockImplementationOnce(async () => {
      state.playlists = [
        { name: 'Channel One', url: 'http://127.0.0.1:8890/uploads/channel-one.m3u', source: 'upload' },
      ];
    });

    settings.render();
    // First render reads empty storage → empty hint
    expect(container.querySelector('#upload-entries .empty-hint')).not.toBeNull();

    // Flush refreshUploads (reconcile resolves, then morph applies)
    await Promise.resolve();
    await Promise.resolve();

    expect(uploadMock.reconcile).toHaveBeenCalled();
    const rows = container.querySelectorAll('#upload-entries .settings-row');
    expect(rows).toHaveLength(1);
    expect(rows[0].querySelector('label')!.textContent).toBe('Channel One');
    expect(container.querySelector('#upload-entries .empty-hint')).toBeNull();
  });

  it('refreshUploads() (the public hook fired by app.ts on each Luna push) reconciles + morphs in place', async () => {
    settings.render();
    await Promise.resolve(); await Promise.resolve();
    uploadMock.reconcile.mockClear();

    // Simulate a LAN service push: a new uploaded file arrived.
    uploadMock.reconcile.mockImplementationOnce(async () => {
      state.playlists = [
        { name: 'Pushed', url: 'http://127.0.0.1:8890/uploads/pushed.m3u', source: 'upload' },
      ];
    });

    await settings.refreshUploads();

    expect(uploadMock.reconcile).toHaveBeenCalledTimes(1);
    const rows = container.querySelectorAll('#upload-entries .settings-row');
    expect(rows).toHaveLength(1);
    expect(rows[0].querySelector('label')!.textContent).toBe('Pushed');
  });

  it.each(['before', 'during'])('keeps upload toggles changed %s a refresh', async when => {
    state.playlists = [{
      id: 'upload-source',
      name: 'Pushed',
      url: 'http://127.0.0.1:8890/uploads/pushed.m3u',
      source: 'upload',
      enabled: false,
    }];
    settings.render();
    await Promise.resolve(); await Promise.resolve();
    const toggle = container.querySelector<HTMLElement>('#upload-entries .source-toggle')!;
    expect(toggle.dataset.enabled).toBe('false');

    if (when === 'before') toggle.click();
    const refresh = settings.refreshUploads();
    if (when === 'during') toggle.click();
    await refresh;

    expect(container.querySelector<HTMLElement>('#upload-entries .source-toggle')
      ?.dataset.enabled).toBe('true');
    click('#save-settings');
    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'upload-source', source: 'upload' }),
    ]);
    const calls = storageMock.setPlaylists.mock.calls;
    expect(calls[calls.length - 1][0][0]).not.toHaveProperty('enabled');
  });

  it('refreshUploads() can be called when settings has never rendered (event arrives early) without throwing', async () => {
    // No render() yet — #upload-entries doesn't exist in the DOM.
    uploadMock.reconcile.mockImplementationOnce(async () => {
      state.playlists = [
        { name: 'Early', url: 'http://127.0.0.1:8890/uploads/early.m3u', source: 'upload' },
      ];
    });

    await expect(settings.refreshUploads()).resolves.toBeUndefined();
    // Reconcile still runs (storage gets updated), only the morph is skipped.
    expect(uploadMock.reconcile).toHaveBeenCalledTimes(1);
  });

  it('removes the empty-hint and replaces with rows in a single morph (no flicker)', async () => {
    uploadMock.reconcile.mockImplementationOnce(async () => {
      state.playlists = [
        { name: 'A', url: 'http://127.0.0.1:8890/uploads/a.m3u', source: 'upload' },
        { name: 'B', url: 'http://127.0.0.1:8890/uploads/b.m3u', source: 'upload' },
      ];
    });

    settings.render();
    await Promise.resolve(); await Promise.resolve();

    const labels = Array.from(container.querySelectorAll('#upload-entries label'))
      .map((l) => l.textContent);
    expect(labels).toEqual(['A', 'B']);
    // Each row has a stable data-key for morph identity.
    const keys = Array.from(container.querySelectorAll<HTMLElement>('#upload-entries .settings-row'))
      .map((r) => r.getAttribute('data-key'));
    expect(keys).toEqual([
      'http://127.0.0.1:8890/uploads/a.m3u',
      'http://127.0.0.1:8890/uploads/b.m3u',
    ]);
  });
});

describe('Settings listener lifecycle', () => {
  it('binds persistent-container listeners once, not per render', () => {
    const c = document.createElement('div');
    document.body.appendChild(c);
    const spy = vi.spyOn(c, 'addEventListener');
    settings.focusScope.dispose();
    const s = new Settings(c, vi.fn());
    s.render();
    s.render();
    s.render();
    const count = (type: string) =>
      spy.mock.calls.filter(([t]) => t === type).length;
    expect(count('nav:hover')).toBe(1);
    expect(count('keydown')).toBe(1);
    expect(count('click')).toBe(1);
  });
});

describe('Settings Xtream section', () => {
  it('renders credential fields with stored values for an xtream account', () => {
    state.playlists = [{
      id: 'x1', name: 'My Provider', url: 'http://host:8080',
      source: 'xtream', xtream: { username: 'user1', password: 'pass1' },
    }];
    settings.render();
    const card = container.querySelector('#xtream-entries .xtream-card')!;
    expect(card).not.toBeNull();
    expect(card.querySelector<HTMLInputElement>('.xtream-name')!.value).toBe('My Provider');
    expect(card.querySelector<HTMLInputElement>('.xtream-url')!.value).toBe('http://host:8080');
    expect(card.querySelector<HTMLInputElement>('.xtream-username')!.value).toBe('user1');
    expect(card.querySelector<HTMLElement>('.xtream-output .dropdown')!.dataset.value).toBe('ts');
    const pw = card.querySelector<HTMLInputElement>('.xtream-password')!;
    expect(pw.value).toBe('pass1');
    expect(pw.type).toBe('password');
  });

  it('renders and preserves a disabled Xtream account', () => {
    state.playlists = [{
      id: 'x1', name: 'My Provider', url: 'http://host:8080', source: 'xtream',
      enabled: false, xtream: { username: 'user1', password: 'pass1' },
    }];
    settings.render();
    const card = container.querySelector<HTMLElement>('#xtream-entries .xtream-card')!;
    expect(card.classList.contains('source-disabled')).toBe(true);
    expect(card.querySelector<HTMLElement>('.source-toggle')?.dataset.enabled).toBe('false');

    click('#save-settings');

    const saved = storageMock.setPlaylists.mock.calls.at(-1)![0] as PlaylistEntry[];
    expect(saved[0].enabled).toBe(false);
  });

  it('keeps xtream accounts out of the M3U Playlists list', () => {
    state.playlists = [
      { id: 'p1', name: 'M3U', url: 'http://m3u', source: 'url' },
      { id: 'x1', name: 'Acct', url: 'http://host:8080', source: 'xtream', xtream: { username: 'u', password: 'p' } },
    ];
    settings.render();
    const rows = container.querySelectorAll('#playlist-entries .settings-row:not(.playlist-header-row)');
    expect(rows).toHaveLength(1);
    expect(rows[0].querySelector<HTMLInputElement>('.playlist-url')!.value).toBe('http://m3u');
    expect(container.querySelectorAll('#xtream-entries .xtream-card')).toHaveLength(1);
  });

  it('shows the empty hint when no xtream accounts are configured', () => {
    state.playlists = [];
    settings.render();
    expect(container.querySelector('#xtream-entries .xtream-card')).toBeNull();
    expect(container.querySelector('#xtream-entries .empty-hint')?.textContent)
      .toBe('No Xtream accounts added yet');
    expect(container.querySelector<HTMLElement>('#add-xtream')).not.toBeNull();
  });

  it('places phone setup beside Language and keeps Xtream Accounts above Playlists', () => {
    settings.render();
    const heads = Array.from(container.querySelectorAll('.settings-section-title'))
      .map((h) => h.textContent);
    expect(heads[0]).toBe('Language');
    expect(heads[1]).toBe('Remote and setup from your phone or computer');
    expect(container.querySelector('#app-language')?.closest('.settings-general-row'))
      .toBe(container.querySelector('#setup-info')?.closest('.settings-general-row'));
    expect(heads.indexOf('Language')).toBeLessThan(heads.indexOf('Xtream Accounts'));
    expect(heads.indexOf('Xtream Accounts')).toBeLessThan(heads.indexOf('Playlists'));
  });

  it('shows the phone setup QR panel without an extra action', () => {
    settings.render();
    const panel = container.querySelector<HTMLElement>('#setup-info')!;
    expect(panel.classList.contains('hidden')).toBe(false);
    expect(container.querySelector('#phone-setup-toggle')).toBeNull();
  });

  it('adds a blank xtream card and drops the empty hint', () => {
    state.playlists = [];
    settings.render();
    expect(container.querySelector<HTMLElement>('#add-xtream')).not.toBeNull();
    click('#add-xtream');
    expect(container.querySelectorAll('#xtream-entries .xtream-card')).toHaveLength(1);
    expect(container.querySelector('#xtream-entries .empty-hint')).toBeNull();
    const card = container.querySelector('#xtream-entries .xtream-card')!;
    expect(card.querySelector<HTMLElement>('.xtream-card')).toBeNull(); // one card, not nested
    expect(card.getAttribute('data-id')).toBeTruthy(); // seeded a stable id
  });

  it('removes an xtream card and restores the empty hint when the last one goes', () => {
    state.playlists = [
      { id: 'x1', name: 'Acct', url: 'http://host:8080', source: 'xtream', xtream: { username: 'u', password: 'p' } },
    ];
    settings.render();
    expect(container.querySelectorAll('#xtream-entries .xtream-card')).toHaveLength(1);
    click('#xtream-entries .remove-xtream');
    expect(container.querySelectorAll('#xtream-entries .xtream-card')).toHaveLength(0);
    expect(container.querySelector('#xtream-entries .empty-hint')?.textContent)
      .toBe('No Xtream accounts added yet');
  });

  it('removes only the card whose button was clicked', () => {
    state.playlists = [
      { id: 'x1', name: 'A', url: 'http://a:8080', source: 'xtream', xtream: { username: 'u', password: 'p' } },
      { id: 'x2', name: 'B', url: 'http://b:8080', source: 'xtream', xtream: { username: 'u', password: 'p' } },
    ];
    settings.render();
    const cardB = Array.from(container.querySelectorAll<HTMLElement>('#xtream-entries .xtream-card'))
      .find(c => c.dataset.id === 'x1')!; // remove the first
    cardB.querySelector<HTMLElement>('.remove-xtream')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const remaining = Array.from(container.querySelectorAll<HTMLElement>('#xtream-entries .xtream-card'));
    expect(remaining).toHaveLength(1);
    expect(remaining[0].dataset.id).toBe('x2');
  });

  function fillCard(card: HTMLElement, v: { name?: string; url?: string; user?: string; pass?: string }): void {
    if (v.name !== undefined) card.querySelector<HTMLInputElement>('.xtream-name')!.value = v.name;
    if (v.url !== undefined) card.querySelector<HTMLInputElement>('.xtream-url')!.value = v.url;
    if (v.user !== undefined) card.querySelector<HTMLInputElement>('.xtream-username')!.value = v.user;
    if (v.pass !== undefined) card.querySelector<HTMLInputElement>('.xtream-password')!.value = v.pass;
  }

  it('saves a complete card as a source:xtream entry (normalized url) and reloads', () => {
    state.playlists = [{ id: 'p1', name: 'M3U', url: 'http://m3u', source: 'url' }];
    settings.render();
    click('#add-xtream');
    const card = container.querySelector<HTMLElement>('#xtream-entries .xtream-card')!;
    fillCard(card, { name: 'My Provider', url: 'host:8080/', user: 'user1', pass: 'pass1' });
    const id = card.dataset.id!;

    click('#save-settings');

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      { id: 'p1', name: 'M3U', url: 'http://m3u', source: 'url' },
      {
        id,
        name: 'My Provider',
        url: 'http://host:8080',
        source: 'xtream',
        xtream: { username: 'user1', password: 'pass1', liveOutput: 'ts' },
      },
    ]);
    expect(onSave).toHaveBeenCalledWith('reload');
  });

  it('persists an explicit HLS preference', () => {
    state.playlists = [{
      id: 'x1', name: 'Acct', url: 'http://host:8080',
      source: 'xtream', xtream: { username: 'u', password: 'p' },
    }];
    settings.render();
    click('#xtream-output-x1 [data-dropdown-value="m3u8"]');
    click('#save-settings');
    const saved = storageMock.setPlaylists.mock.calls.at(-1)![0] as PlaylistEntry[];
    expect(saved[0].xtream?.liveOutput).toBe('m3u8');
    expect(onSave).toHaveBeenCalledWith('reload');
  });

  it('falls back to the host as the label when none is given', () => {
    state.playlists = [];
    settings.render();
    click('#add-xtream');
    const card = container.querySelector<HTMLElement>('#xtream-entries .xtream-card')!;
    fillCard(card, { url: 'http://host:8080', user: 'u', pass: 'p' });
    click('#save-settings');
    const saved = storageMock.setPlaylists.mock.calls.at(-1)![0] as { name: string }[];
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toBe('host:8080');
  });

  it('skips an incomplete card (missing a credential) rather than persist a broken account', () => {
    state.playlists = [];
    settings.render();
    click('#add-xtream'); // complete
    click('#add-xtream'); // missing password
    const cards = container.querySelectorAll<HTMLElement>('#xtream-entries .xtream-card');
    fillCard(cards[0], { name: 'A', url: 'http://a:8080', user: 'u', pass: 'p' });
    fillCard(cards[1], { name: 'B', url: 'http://b:8080', user: 'u', pass: '' });
    click('#save-settings');
    const saved = storageMock.setPlaylists.mock.calls.at(-1)![0] as { name: string; source?: string }[];
    const xtream = saved.filter(p => p.source === 'xtream');
    expect(xtream).toHaveLength(1);
    expect(xtream[0].name).toBe('A');
  });

  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('Check shows status, expiry and connections for a verified account', async () => {
    state.playlists = [
      { id: 'x1', name: 'Acct', url: 'http://host:8080', source: 'xtream', xtream: { username: 'u', password: 'p' } },
    ];
    settings.render();
    xtreamMock.getAccountInfo.mockResolvedValueOnce({
      auth: true, status: 'Active', expiresAt: 1786000000, maxConnections: 2, activeConnections: 1,
      allowedOutputFormats: ['ts', 'm3u8'],
    });
    click('#xtream-entries .check-xtream');
    await flush();
    const status = container.querySelector('#xtream-entries .xtream-status')!;
    expect(status.classList.contains('ok')).toBe(true);
    expect(status.textContent).toContain('Active');
    expect(status.textContent).toMatch(/expires \d{4}-\d{2}-\d{2}/);
    expect(status.textContent).toContain('1/2');
  });

  it('Check reports a login failure for auth:0', async () => {
    state.playlists = [
      { id: 'x1', name: 'Acct', url: 'http://host:8080', source: 'xtream', xtream: { username: 'u', password: 'p' } },
    ];
    settings.render();
    xtreamMock.getAccountInfo.mockResolvedValueOnce({
      auth: false, status: '', expiresAt: null, maxConnections: 0, activeConnections: 0,
      allowedOutputFormats: [],
    });
    click('#xtream-entries .check-xtream');
    await flush();
    const status = container.querySelector('#xtream-entries .xtream-status')!;
    expect(status.classList.contains('err')).toBe(true);
    expect(status.textContent).toContain('Login failed');
  });

  it('Check prompts to complete the fields when a credential is missing, without a lookup', async () => {
    state.playlists = [];
    settings.render();
    click('#add-xtream');
    const card = container.querySelector<HTMLElement>('#xtream-entries .xtream-card')!;
    fillCard(card, { url: 'http://host:8080', user: 'u', pass: '' }); // no password
    card.querySelector<HTMLElement>('.check-xtream')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flush();
    expect(xtreamMock.getAccountInfo).not.toHaveBeenCalled();
    const status = card.querySelector('.xtream-status')!;
    expect(status.classList.contains('err')).toBe(true);
    expect(status.textContent).toContain('server URL, username, and password');
  });

  it('Check reports a verify failure when the panel is unreachable (null)', async () => {
    state.playlists = [
      { id: 'x1', name: 'Acct', url: 'http://host:8080', source: 'xtream', xtream: { username: 'u', password: 'p' } },
    ];
    settings.render();
    xtreamMock.getAccountInfo.mockResolvedValueOnce(null);
    click('#xtream-entries .check-xtream');
    await flush();
    const status = container.querySelector('#xtream-entries .xtream-status')!;
    expect(status.classList.contains('err')).toBe(true);
    expect(status.textContent).toContain('verify');
  });
});

describe('Settings Xtream Live categories', () => {
  const snapshots = new Map<string, XtreamLiveCategorySnapshot>();
  const account = (over: Partial<PlaylistEntry['xtream']> = {}) => ({
    id: 'x1', name: 'Acct', url: 'http://host:8080', source: 'xtream' as const,
    xtream: { username: 'u', password: 'p', ...over },
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const picker = () => document.body.querySelector<HTMLElement>('.live-category-picker');
  const button = () => container.querySelector<HTMLElement>('#xtream-entries .xtream-live-categories')!;
  const savedXtream = () => (storageMock.setPlaylists.mock.calls.at(-1)![0] as PlaylistEntry[])
    .filter(pl => pl.source === 'xtream');

  beforeEach(() => {
    snapshots.clear();
    storageMock.getLiveCategorySnapshot.mockImplementation(
      ((id: string) => snapshots.get(id) ?? null) as () => null,
    );
    xtreamMock.getLiveCategories.mockResolvedValue([
      { id: 'c1', name: 'Alpha', parentId: '' },
      { id: 'c2', name: 'Bravo', parentId: '' },
      { id: 'c3', name: 'Charlie', parentId: '' },
    ]);
  });

  afterEach(() => {
    storageMock.getLiveCategorySnapshot.mockImplementation(() => null);
    xtreamMock.getLiveCategories.mockResolvedValue([]);
  });

  it('shows All on the card when the account has no filter', () => {
    state.playlists = [account()];
    settings.render();
    const btn = button();
    const foot = btn.parentElement!;
    expect(foot.querySelector('.check-xtream')!.nextElementSibling).toBe(btn);
    expect(btn.querySelector('.xtream-live-categories-value')?.textContent).toBe('All');
    expect(btn.querySelector('.xtream-live-categories-new')).toBeNull();
  });

  it('shows the kept share and a badge for unseen categories in include mode', () => {
    state.playlists = [account({ liveCategories: { mode: 'include', ids: ['c1'] } })];
    snapshots.set('x1', {
      knownIds: ['c1', 'c2'],
      announcedIds: ['c3', 'c4'],
      counts: { c1: 4, c2: 2, c3: 1, c4: 1 },
    });
    settings.render();
    expect(button().querySelector('.xtream-live-categories-value')?.textContent).toBe('1 of 4');
    expect(button().querySelector('.xtream-live-categories-new')?.textContent).toBe('2 new');
  });

  it('counts kept categories in exclude mode without a new badge', () => {
    state.playlists = [account({ liveCategories: { mode: 'exclude', ids: ['c2'] } })];
    snapshots.set('x1', {
      knownIds: ['c1', 'c2'],
      announcedIds: [],
      counts: { c1: 4, c2: 2, c3: 1 },
    });
    settings.render();
    expect(button().querySelector('.xtream-live-categories-value')?.textContent).toBe('2 of 3');
    expect(button().querySelector('.xtream-live-categories-new')).toBeNull();
  });

  it('omits the share while the catalog size is unknown', () => {
    const content = document.createElement('div');
    morph(content, liveCategoriesButtonContent({ mode: 'include', ids: ['c1'] }, null));
    expect(content.querySelector('.xtream-live-categories-value')).toBeNull();
    expect(content.textContent).toBe('Live categories');
  });

  it('keeps the stored filter on save while the server and username are unchanged', () => {
    const liveCategories = { mode: 'include' as const, ids: ['c1'] };
    state.playlists = [account({ liveCategories })];
    settings.render();
    const card = container.querySelector<HTMLElement>('#xtream-entries .xtream-card')!;
    card.querySelector<HTMLInputElement>('.xtream-url')!.value = 'host:8080/';
    card.querySelector<HTMLInputElement>('.xtream-password')!.value = 'p2';
    click('#save-settings');
    expect(savedXtream()[0].xtream).toEqual({
      username: 'u', password: 'p2', liveOutput: 'ts', liveCategories,
    });
  });

  it('drops the stored filter on save when the username changes', () => {
    state.playlists = [account({ liveCategories: { mode: 'include', ids: ['c1'] } })];
    settings.render();
    container.querySelector<HTMLInputElement>('#xtream-entries .xtream-username')!.value = 'u2';
    click('#save-settings');
    expect(storageMock.setPlaylists).not.toHaveBeenCalled();
    Focus.owner()!.handle('select');
    expect(savedXtream()[0].id).not.toBe('x1');
    expect(savedXtream()[0].xtream).toEqual({ username: 'u2', password: 'p', liveOutput: 'ts' });
  });

  it('lets Back abandon an address change and keeps the account only on explicit selection', () => {
    state.playlists = [account()];
    settings.render();
    container.querySelector<HTMLInputElement>('#xtream-entries .xtream-url')!.value = 'http://host2';
    click('#save-settings');
    Focus.owner()!.handle('back');
    expect(storageMock.setPlaylists).not.toHaveBeenCalled();
    click('#save-settings');
    Focus.owner()!.handle('left');
    Focus.owner()!.handle('select');
    expect(savedXtream()[0]).toMatchObject({ id: 'x1', url: 'http://host2' });
  });

  it('asks for credentials instead of opening the picker on an incomplete card', async () => {
    state.playlists = [];
    settings.render();
    click('#add-xtream');
    const card = container.querySelector<HTMLElement>('#xtream-entries .xtream-card')!;
    card.querySelector<HTMLInputElement>('.xtream-url')!.value = 'http://host:8080';
    card.querySelector<HTMLInputElement>('.xtream-username')!.value = 'u';
    card.querySelector<HTMLElement>('.xtream-live-categories')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flush();

    const status = card.querySelector('.xtream-status')!;
    expect(status.classList.contains('err')).toBe(true);
    expect(status.textContent).toContain('server URL, username, and password');
    expect(settings.isPromptVisible).toBe(false);
    expect(picker()?.classList.contains('hidden') ?? true).toBe(true);
    expect(xtreamMock.getLiveCategories).not.toHaveBeenCalled();
  });

  it('saves the picker result for the same account and records a reviewed snapshot', async () => {
    state.playlists = [account()];
    snapshots.set('x1', { knownIds: ['c1', 'c9'], announcedIds: ['c3'], counts: { c1: 5, c9: 2 } });
    settings.render();
    click('#xtream-entries .xtream-live-categories');
    await flush();

    expect(settings.isPromptVisible).toBe(true);
    expect(picker()!.classList.contains('hidden')).toBe(false);
    picker()!.querySelector<HTMLElement>('[data-category-id="c2"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    Focus.owner()!.handle('yellow');

    expect(settings.isPromptVisible).toBe(false);
    expect(storageMock.setLiveCategorySnapshot).toHaveBeenCalledWith('x1', {
      knownIds: ['c1', 'c2', 'c3'],
      announcedIds: [],
      counts: { c1: 5 },
    });
    expect(button().querySelector('.xtream-live-categories-value')?.textContent).toBe('2 of 3');

    click('#save-settings');
    expect(savedXtream()[0].xtream?.liveCategories).toEqual({ mode: 'include', ids: ['c1', 'c3'] });
    expect(onSave).toHaveBeenCalledWith('reload');
  });

  it('drops a picker result when the username changes before save', async () => {
    state.playlists = [account()];
    settings.render();
    click('#xtream-entries .xtream-live-categories');
    await flush();
    picker()!.querySelector<HTMLElement>('[data-category-id="c2"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    Focus.owner()!.handle('yellow');
    storageMock.setLiveCategorySnapshot.mockClear();
    container.querySelector<HTMLInputElement>('#xtream-entries .xtream-username')!.value = 'u2';

    click('#save-settings');

    Focus.owner()!.handle('select');
    expect(savedXtream()[0].xtream?.liveCategories).toBeUndefined();
    expect(storageMock.setLiveCategorySnapshot).not.toHaveBeenCalledWith('x1', expect.objectContaining({
      knownIds: ['c1', 'c2', 'c3'], announcedIds: [],
    }));
  });

  it('keeps the reviewed snapshot when the account is re-pointed before the picker opens', async () => {
    state.playlists = [account()];
    snapshots.set('x1', { knownIds: ['c1'], announcedIds: [], counts: {} });
    storageMock.setLiveCategorySnapshot.mockImplementation(
      ((id: string, snap: XtreamLiveCategorySnapshot) => { snapshots.set(id, snap); }) as () => void,
    );
    // Mirrors StorageService pruning the snapshot of a re-pointed account.
    storageMock.setPlaylists.mockImplementation((() => { snapshots.clear(); return true; }) as () => boolean);
    settings.render();
    container.querySelector<HTMLInputElement>('#xtream-entries .xtream-username')!.value = 'u2';
    click('#xtream-entries .xtream-live-categories');
    await flush();
    Focus.owner()!.handle('yellow');
    expect(storageMock.setLiveCategorySnapshot).not.toHaveBeenCalled();
    expect(snapshots.get('x1')).toEqual({ knownIds: ['c1'], announcedIds: [], counts: {} });

    click('#save-settings');

    Focus.owner()!.handle('left');
    Focus.owner()!.handle('select');
    expect(savedXtream()[0].xtream?.username).toBe('u2');
    expect(snapshots.get('x1')).toEqual({ knownIds: ['c1', 'c2', 'c3'], announcedIds: [], counts: {} });
    storageMock.setLiveCategorySnapshot.mockReset();
    storageMock.setPlaylists.mockReset();
  });

  it('does not write a re-pointed account snapshot when saving the playlists fails', async () => {
    state.playlists = [account()];
    storageMock.setPlaylists.mockReturnValue(false);
    settings.render();
    container.querySelector<HTMLInputElement>('#xtream-entries .xtream-username')!.value = 'u2';
    click('#xtream-entries .xtream-live-categories');
    await flush();
    Focus.owner()!.handle('yellow');

    click('#save-settings');

    Focus.owner()!.handle('select');
    expect(storageMock.setPlaylists).toHaveBeenCalled();
    expect(storageMock.setLiveCategorySnapshot).not.toHaveBeenCalled();
    storageMock.setPlaylists.mockReset();
  });

  it('routes actions to the open picker and hides it on dismissPrompt', async () => {
    state.playlists = [account({ liveCategories: { mode: 'include', ids: ['c1'] } })];
    settings.render();
    click('#xtream-entries .xtream-live-categories');
    await flush();
    expect(settings.isPromptVisible).toBe(true);

    settings.dismissPrompt();

    expect(settings.isPromptVisible).toBe(false);
    expect(picker()!.classList.contains('hidden')).toBe(true);
    expect(storageMock.setLiveCategorySnapshot).not.toHaveBeenCalled();
    click('#save-settings');
    expect(savedXtream()[0].xtream?.liveCategories).toEqual({ mode: 'include', ids: ['c1'] });
  });
});

describe('Settings re-render', () => {
  const XSS = '<img src=x onerror=alert(1)>';
  const hover = (el: Element) => el.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  const reopen = () => {
    container.classList.add('view');
    hide(container);
    settings.render();
    show(container);
  };

  beforeEach(() => {
    state.playlists = [
      { id: 'p1', name: 'Alpha', url: 'http://host/a', source: 'url' },
      { id: 'x1', name: 'Bravo', url: 'http://host/b', source: 'xtream', xtream: { username: 'u', password: 'p' } },
    ];
    state.manualEpgSources = [{ url: 'http://host/g.xml', playlistIds: [] }];
  });

  it('keeps every control node, so focus and listeners survive', () => {
    settings.render();
    const selectors = [
      '#save-settings', '.playlist-url', '.xtream-password', '.manual-epg-url',
      '.theme-swatch', '.settings-nav-item', '#app-language .dropdown-trigger',
      '#auto-play .toggle-option', '#playlist-entries .source-toggle', '.settings-scroll',
    ];
    const before = selectors.map(s => container.querySelector(s));
    expect(before.every(Boolean)).toBe(true);

    settings.render();
    expect(selectors.map(s => container.querySelector(s))).toEqual(before);
    selectors.forEach((s, i) => expect(container.querySelector(s), s).toBe(before[i]));
  });

  // A render reopens Settings: even the field being typed in shows what is stored.
  it('drops the text being typed when it renders', () => {
    settings.render();
    const url = container.querySelector<HTMLInputElement>('.playlist-url')!;
    hover(url);
    settings.handleAction('select');
    expect(document.activeElement).toBe(url);
    url.value = 'http://host/typing';

    settings.render();
    expect(container.querySelector('.playlist-url')).toBe(url);
    expect(url.value).toBe('http://host/a');
  });

  it('shows the stored values again when reopened, dropping unsaved edits', () => {
    settings.render();
    const name = container.querySelector<HTMLInputElement>('.playlist-name')!;
    name.value = 'Edited';
    click('#auto-play [data-value="on"]');
    click('#add-playlist');
    click('#add-xtream');
    expect(container.querySelectorAll('#playlist-entries [data-source-entry]')).toHaveLength(2);

    reopen();
    expect(container.querySelector('.playlist-name')).toBe(name);
    expect(name.value).toBe('Alpha');
    expect(container.querySelector('#auto-play .toggle-option.active')?.getAttribute('data-value'))
      .toBe('off');
    expect(container.querySelectorAll('#playlist-entries [data-source-entry]')).toHaveLength(1);
    expect(container.querySelectorAll('#xtream-entries .xtream-card')).toHaveLength(1);
  });

  it('follows a stored value that changed since the field was edited', () => {
    settings.render();
    const name = container.querySelector<HTMLInputElement>('.playlist-name')!;
    name.value = 'Edited';
    reopen();
    state.playlists = [{ ...state.playlists[0], name: 'Charlie' }, state.playlists[1]];
    reopen();
    expect(name.value).toBe('Charlie');
  });

  it('renders markup in source names and URLs as text everywhere', () => {
    state.playlists = [
      { id: 'p1', name: XSS, url: `http://host/a?${XSS}`, source: 'url' },
      { id: 'x1', name: XSS, url: `http://host/b?${XSS}`, source: 'xtream', xtream: { username: XSS, password: XSS } },
    ];
    state.manualEpgSources = [{ url: `http://host/g.xml?${XSS}`, playlistIds: ['p1'] }];
    settings.render();
    settings.render();
    click('#add-epg-source');
    click('#add-xtream');

    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('.playlist-name')!.value).toBe(XSS);
    expect(container.querySelector<HTMLInputElement>('.xtream-name')!.value).toBe(XSS);
    expect(container.querySelector<HTMLInputElement>('.manual-epg-url')!.value)
      .toBe(`http://host/g.xml?${XSS}`);
    const scopes = Array.from(container.querySelectorAll('.manual-epg-source'))
      .map(row => row.querySelector('[data-playlist-id="p1"]')!.textContent!.trim());
    expect(scopes).toEqual([XSS, XSS]);
  });

  it('builds an added playlist row and its header as text, not markup', () => {
    state.playlists = [];
    state.messages = { 'settings.name': XSS, 'settings.playlistDefault': XSS };
    settings.render();
    click('#add-playlist');

    expect(container.querySelector('#playlist-entries img')).toBeNull();
    expect(container.querySelector('.playlist-header-row label')!.textContent).toBe(XSS);
    expect(container.querySelector<HTMLInputElement>('.playlist-name')!.value).toBe(XSS);
  });
});
