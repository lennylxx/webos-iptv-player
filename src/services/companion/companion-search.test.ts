// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Channel, PlaylistEntry, Programme, SeriesItem, VodItem } from '../../types';

const { state, spies, genres, refreshListeners, rulesListeners } = vi.hoisted(() => ({
  state: {
    channels: [] as Channel[],
    // Whether the playlist finished loading, or still grows in place.
    complete: true,
    guide: {} as Record<string, Programme[]>,
    guarded: [] as string[],
    // Locked live groups, as playlist id and group key.
    lockedGroups: [] as string[],
    recent: [] as string[],
    showHidden: false,
    // The minutes the guide source is shifted by.
    sourceOffset: 0,
    movies: [] as VodItem[],
    series: [] as SeriesItem[],
  },
  spies: {
    loadAllVodStreams: vi.fn(async () => [] as unknown[]),
    loadAllSeries: vi.fn(async () => [] as unknown[]),
    getProgrammes: vi.fn((_id: string): Programme[] | null => null),
    scanProgrammes: vi.fn((_id: string): Programme[] | null => null),
    getUnshiftedProgrammes: vi.fn((_id: string): { programmes: Programme[]; offsetMs: number } | null => null),
    startingInRange: vi.fn((): Programme[] => []),
    syncAllVodStreams: vi.fn(),
    syncAllSeries: vi.fn(),
    forgetAdoptedList: vi.fn(),
    loadVodStreams: vi.fn(async () => [] as unknown[]),
    loadSeries: vi.fn(async () => [] as unknown[]),
    llm: vi.fn(),
  },
  // AI genres by raw title, as the page's genre store keys them.
  genres: { active: false, byTitle: {} as Record<string, string> },
  // Each search session's listener for a catalog list refreshed in the background.
  refreshListeners: [] as Array<(key: string, changed?: boolean) => void>,
  // Whoever listens for the parental rules to change.
  rulesListeners: [] as Array<() => void>,
}));

vi.mock('../playlist-service', async () => {
  const { harness } = await import('../../test/companion-worker');
  return {
    PlaylistService: {
      get channels() { return harness.channels(state.channels); },
      get complete() { return state.complete; },
      indexOf: (channel: Channel) => state.channels.indexOf(channel),
      getByIndex: (index: number) => state.channels[index] ?? null,
      // A walk of the whole list, which no phone request may take.
      indexOfKey: vi.fn((key: string) => state.channels.findIndex(channel => channel.id === key)),
      indicesOfKey: (key: string) => state.channels.flatMap((channel, index) => (channel.id === key ? [index] : [])),
      getChannelCacheSource: () => harness.channelSource(),
    },
  };
});
vi.mock('../../workers/app-worker-client', async () => {
  const { harness } = await import('../../test/companion-worker');
  return {
    runAppWorkerTask: (task: string, payload: unknown) => harness.run(task, payload),
    retainAppWorker: () => harness.retain(),
    appWorkerGeneration: () => (harness.running ? harness.generation : null),
  };
});
vi.mock('../search-index-store', () => ({
  persistSearchIndexes: async () => undefined,
  takeDeclinedIndexes: () => undefined,
}));
// The real service, so groups and shifts reach the worker as the app sets them.
vi.mock('../channel-customization', async importOriginal => importOriginal());
vi.mock('../../utils/channel', async importOriginal => ({
  ...await importOriginal<typeof import('../../utils/channel')>(),
  channelKey: (channel: Channel) => channel.id,
  channelExactStreamKey: (channel: Channel) => `cid:${channel.id}`,
}));
vi.mock('../epg-service', async () => {
  const { harness } = await import('../../test/companion-worker');
  return {
    EpgService: {
      get guideRevision() { return harness.guideRevision; },
      mappingRevision: 1,
      searchGuideSources: () => harness.guideSources(),
      searchMatchSample: (channel: Channel) => harness.matchSample(channel),
      programmeShiftMinutes: () => 0,
      programmeCacheOrigin: () => null,
      // A channel with its own shift lists a shifted copy, under an id of its own.
      findChannelId: (channel: Channel) => {
        const delta = shiftOf(channel);
        return delta ? `${channel.id}@${String(delta)}` : channel.id;
      },
      getProgrammes: spies.getProgrammes,
      scanProgrammes: spies.scanProgrammes,
      getUnshiftedProgrammes: spies.getUnshiftedProgrammes,
      getNowPlaying: () => null,
      getProgrammeAtStart: (id: string, start: number, ordinal = 0) => {
        const listed = shownGuide(id);
        const at = listed.findIndex(p => p.start.getTime() === start) + ordinal;
        return at >= ordinal && listed[at] && listed[at].start.getTime() === start ? listed[at] : null;
      },
      getProgrammesStartingInRange: spies.startingInRange,
      getSourceUrl: () => null,
    },
  };
});
vi.mock('../program-genres', async () => {
  const { titleKey, titleKeyHashes } = await import('../../utils/title-key');
  return {
    ProgramGenres: {
      get revision() { return Object.keys(genres.byTitle).length; },
      get active() { return genres.active; },
    },
    aiGenreTable: () => (genres.active
      ? Object.keys(genres.byTitle).map(title => [...titleKeyHashes(titleKey(title)), genres.byTitle[title]])
      : null),
    programGenreName: (programme: Programme) => programme.category.trim()
      || (genres.active ? genres.byTitle[programme.title] ?? '' : ''),
  };
});
vi.mock('../parental-control', () => ({
  ParentalControlService: {
    get enabled() { return state.guarded.length > 0 || state.lockedGroups.length > 0; },
    concealing: false,
    get rulesRevision() { return state.guarded.length + state.lockedGroups.length; },
    approvedSources: [],
    subscribe: (listener: () => void) => {
      rulesListeners.push(listener);
      return () => rulesListeners.splice(rulesListeners.indexOf(listener), 1);
    },
    protects: (request: { target: { channelKey?: string; itemId?: string }; parents: Array<{ groupKey?: string }> }) =>
      state.guarded.includes(request.target.channelKey ?? request.target.itemId ?? '')
      || request.parents.some(parent => state.lockedGroups.includes(`l1\u0001${parent.groupKey ?? ''}`)),
    liveProtection: () => (state.guarded.length || state.lockedGroups.length
      ? { allowedKeys: [], protectedKeys: state.guarded.slice(), lockedGroups: state.lockedGroups.slice(), approvedPlaylists: ['l1'] }
      : null),
    catalogProtection: () => (state.guarded.length
      ? {
        sourceApproved: true, lockedCategories: [], allowedItems: [], protectedItems: state.guarded.slice(),
        uncategorizedLocked: false,
      }
      : null),
    catalogConcealment: () => null,
  },
  liveParentalRequest: (channel: Channel) => ({
    target: { kind: 'live-channel', channelKey: channel.id },
    parents: [{ kind: 'live-group', playlistId: 'l1', groupKey: channel.groupKey ?? channel.group }],
  }),
  catalogParentalRequest: (_kind: string, item: { id: string }) => ({ target: { kind: 'vod-item', itemId: item.id }, parents: [] }),
  isVodConcealed: () => false,
  isSeriesConcealed: () => false,
}));
vi.mock('../xtream-archive', () => ({ XtreamArchiveService: { isAvailable: () => false, load: async () => null } }));
vi.mock('../reminder-service', () => ({ ReminderService: { has: () => false } }));
vi.mock('../storage-service', () => ({
  StorageService: {
    getRecentlyWatchedLive: () => state.recent.map(channelKey => ({ channelKey, updatedAt: 1 })),
    getFavorites: () => [],
    isWatchlisted: () => false,
    getShowHiddenChannels: () => state.showHidden,
    getChannelCustomization: () => null,
    setChannelCustomization: () => undefined,
    clearChannelCustomization: () => undefined,
  },
}));
vi.mock('../xtream-catalog', () => ({
  loadAllVodStreams: spies.loadAllVodStreams,
  loadAllSeries: spies.loadAllSeries,
  syncAllVodStreams: spies.syncAllVodStreams,
  syncAllSeries: spies.syncAllSeries,
  getSearchCatalogExpiresAt: async () => Date.now() + 60 * 60 * 1000,
  onCatalogListRefreshed: (listener: (key: string, changed?: boolean) => void) => {
    refreshListeners.push(listener);
    return () => undefined;
  },
  forgetAdoptedList: spies.forgetAdoptedList,
  isPartialCatalogList: () => false,
  loadVodStreams: spies.loadVodStreams,
  loadSeries: spies.loadSeries,
  WholeCatalogUnavailable: class extends Error {},
}));
vi.mock('../ask-search/catalog-source', async importOriginal => ({
  ...await importOriginal<typeof import('../ask-search/catalog-source')>(),
  askCatalogCategories: async () => ({ names: ['Comedy'], movies: new Map([['Comedy', ['c2']]]), series: new Map() }),
}));
vi.mock('../llm/llm-service', () => ({
  LlmService: { run: spies.llm, contextTokens: () => 16000, isReady: () => true },
}));
// The main thread's own search work, which the phone remote must not do.
vi.mock('../../utils/channel-search', async importOriginal => {
  const actual = await importOriginal<typeof import('../../utils/channel-search')>();
  return {
    ...actual,
    prepareNameSearchItems: vi.fn(actual.prepareNameSearchItems),
    rankChannels: vi.fn(actual.rankChannels),
  };
});
vi.mock('../ask-search/execute', async importOriginal => {
  const actual = await importOriginal<typeof import('../ask-search/execute')>();
  return { ...actual, collectPrograms: vi.fn(actual.collectPrograms) };
});
vi.mock('../../utils/frame-slices', async importOriginal => {
  const actual = await importOriginal<typeof import('../../utils/frame-slices')>();
  return { ...actual, runInFrameSlices: vi.fn(actual.runInFrameSlices) };
});

import { CompanionSearch } from './companion-search';
import { PlaylistService } from '../playlist-service';
import { ChannelCustomizationService } from '../channel-customization';
import { CompanionAsk, type CompanionAskHost } from './companion-intent';
import { SearchSession } from '../search/search-engine';
import { harness } from '../../test/companion-worker';
import { prepareNameSearchItems, rankChannels } from '../../utils/channel-search';
import { askPrograms } from '../../test/ask-programs';
import { collectPrograms } from '../ask-search/execute';
import { runInFrameSlices } from '../../utils/frame-slices';
import { CONFIG } from '../../config';
import type { AskFilter } from '../ask-search/ask-query';
import type { TimeWindow } from '../ask-search/time-window';
import type { SearchCatalogOp, SearchReleaseRequest } from '../../workers/tasks';
import type { LiveProtection } from '../../utils/live-protection';
import type { CompanionResults } from '../../../shared/companion';

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 0, 1, 12);
const account = { id: 'a1', name: 'Alpha', url: 'http://host', source: 'xtream' } as PlaylistEntry;

const channel = (id: string, name: string, group: string): Channel => ({
  id, name, logo: '', group, url: `http://host/${id}`, extras: null, playlistIds: ['l1'],
  catchup: '', catchupSource: '', catchupDays: 0,
});
const programme = (title: string, start: number, stop: number, category = ''): Programme => ({
  title, category, description: '', icon: '', start: new Date(start), stop: new Date(stop),
});
const movie = (id: string, name: string, patch: Partial<VodItem> = {}): VodItem => ({
  accountId: 'a1', streamId: id, name, poster: '', rating: '5', categoryId: 'c1', containerExtension: 'mp4', year: 2020,
  ...patch,
});
const show = (id: string, name: string): SeriesItem => ({
  accountId: 'a1', seriesId: id, name, poster: '', rating: '6', categoryId: 'c1',
});

// A plain search's lists, which the phone shows.
function lists(answer: Awaited<ReturnType<CompanionSearch['search']>>): CompanionResults {
  if (!answer || answer === 'unavailable') throw new Error(`no lists: ${String(answer)}`);
  return answer;
}

// A channel's own guide shift, as the customization holds it.
function shiftOf(channel: Channel): number {
  return ChannelCustomizationService.overrideFor(channel.id)?.epgOffsetDeltaMinutes ?? 0;
}

// The guide the page shows under a channel id: shifted by its source and the
// channel's own shift, sorted by start as the guide's time index keeps it.
function shownGuide(id: string): Programme[] {
  const [base, delta] = id.split('@');
  const shift = (state.sourceOffset + Number(delta ?? 0)) * 60_000;
  return (state.guide[base] ?? [])
    .map((p, at) => ({ p: { ...p, start: new Date(p.start.getTime() + shift), stop: new Date(p.stop.getTime() + shift) }, at }))
    .sort((a, b) => a.p.start.getTime() - b.p.start.getTime() || a.at - b.at)
    .map(entry => entry.p);
}

function filterOf(patch: Partial<AskFilter>): AskFilter {
  return { types: [], keywords: [], groups: [], categories: [], genres: [], time: 'any', fromHour: -1, toHour: -1, ...patch };
}

function reply(patch: Record<string, unknown>) {
  return {
    value: {
      action: 'search', track: -1, seconds: 0, channel: -1, types: [], keywords: [], groups: [], categories: [], genres: [],
      time: 'any', from_hour: -1, to_hour: -1, ...patch,
    },
    dropped: 0,
    cached: false,
  };
}

function askHost(patch: Partial<CompanionAskHost> = {}): CompanionAskHost {
  const ok = () => ({ ok: true as const });
  return {
    account: () => account,
    playing: () => null,
    previousChannel: () => null,
    audioTracks: () => [],
    selectAudioTrack: vi.fn(),
    subtitleTracks: () => [],
    selectSubtitleTrack: vi.fn(),
    setPaused: vi.fn(),
    playChannel: vi.fn(ok),
    playChannelAt: vi.fn(ok),
    stepChannel: vi.fn(ok),
    openSection: vi.fn(ok),
    setFavorite: vi.fn(ok),
    skipEpisode: vi.fn(ok),
    seekState: () => null,
    seekTo: vi.fn(ok),
    setWatchlist: vi.fn(ok),
    volume: async () => ({ available: true, volume: 1, muted: false }),
    program: vi.fn(ok),
    replay: vi.fn(async () => ({ ok: true })),
    openTitle: vi.fn(ok),
    ...patch,
  };
}

// Answers an AI request: the model's reply, then each pick it is asked for.
function asker(host = askHost()) {
  const search = new CompanionSearch();
  const ask = new CompanionAsk(host, search);
  const run = (patch: Record<string, unknown>, text = 'request') => {
    spies.llm.mockResolvedValueOnce(reply(patch));
    return ask.ask(text, 'en', new AbortController().signal);
  };
  return { host, search, ask, run };
}

// Every movie and series the worker sent the page.
function titlesSent(): string[] {
  const ids: string[] = [];
  for (const { task, reply: answer } of harness.replies) {
    if (!answer) continue;
    if (task === 'search.query') {
      const items = (answer as { items?: { movies: Array<[number, VodItem]>; series: Array<[number, SeriesItem]> } }).items;
      for (const [, item] of items?.movies ?? []) ids.push(item.streamId);
      for (const [, item] of items?.series ?? []) ids.push(item.seriesId);
    }
    if (task === 'search.catalog') {
      const lists = answer as { movies: VodItem[][]; series: SeriesItem[][] };
      for (const list of lists.movies) for (const item of list) ids.push(item.streamId);
      for (const list of lists.series) for (const item of list) ids.push(item.seriesId);
    }
  }
  return ids;
}

// The post the page last sent the worker its channels in.
function channelsPostOf(): number {
  const chunks = (harness.sent('search.index') as Array<{ chunk?: { source: string; post?: number } }>)
    .map(payload => payload.chunk).filter(chunk => chunk?.source === 'channels');
  return chunks[chunks.length - 1]!.post!;
}

// The parental rules changed, as the service tells its listeners.
function rulesChanged(): void {
  for (const listener of rulesListeners.slice()) listener();
}

// A worker task that waits for `release` before the worker answers it.
function holdTask(task: string): () => void {
  let release = (): void => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  harness.overrides.set(task, async (payload) => {
    await gate;
    harness.overrides.delete(task);
    return harness.run(task, payload);
  });
  return release;
}

function expectNoPageSearchWork(): void {
  expect(spies.loadAllVodStreams).not.toHaveBeenCalled();
  expect(spies.loadAllSeries).not.toHaveBeenCalled();
  expect(prepareNameSearchItems).not.toHaveBeenCalled();
  expect(rankChannels).not.toHaveBeenCalled();
  expect(collectPrograms).not.toHaveBeenCalled();
  expect(spies.getProgrammes).not.toHaveBeenCalled();
  expect(spies.scanProgrammes).not.toHaveBeenCalled();
  expect(spies.getUnshiftedProgrammes).not.toHaveBeenCalled();
  expect(runInFrameSlices).not.toHaveBeenCalled();
  expect(PlaylistService.indexOfKey).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.clearAllMocks();
  // A model reply a cancelled request never took is none for the next test.
  spies.llm.mockReset();
  state.channels = [
    channel('ch1', 'Alpha Sports', 'Sports'),
    channel('ch2', 'Bravo News', 'News'),
    channel('ch3', 'Alpha Locked', 'Sports'),
  ];
  state.guide = {
    ch1: [
      programme('Alpha match', NOW - HOUR, NOW + HOUR, 'Sports'),
      programme('Alpha replay', NOW + 2 * HOUR, NOW + 3 * HOUR, 'Sports'),
    ],
    ch2: [programme('Evening news', NOW + HOUR, NOW + 2 * HOUR, 'News')],
    ch3: [programme('Alpha secret', NOW + HOUR, NOW + 2 * HOUR, 'Sports')],
  };
  state.guarded = [];
  state.lockedGroups = [];
  state.complete = true;
  rulesListeners.length = 0;
  state.recent = [];
  state.showHidden = false;
  state.sourceOffset = 0;
  ChannelCustomizationService.reset();
  state.movies = [
    movie('m1', 'Alpha Movie'),
    movie('m2', 'Comedy Night', { categoryId: 'c2', rating: '9' }),
    movie('m3', 'Alpha Locked Movie'),
  ];
  state.series = [show('s1', 'Alpha Show')];
  genres.active = false;
  genres.byTitle = {};
  harness.reset(() => ({
    channels: state.channels, guide: state.guide, movies: state.movies, series: state.series, accountId: 'a1',
  }));
  spies.syncAllVodStreams.mockImplementation(async () => harness.catalogRef('movies'));
  spies.syncAllSeries.mockImplementation(async () => harness.catalogRef('series'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('CompanionSearch in the worker', () => {
  it('searches channels, programmes, and titles with no search work on the page, nothing guarded', async () => {
    state.guarded = ['ch3', 'm3'];
    const search = new CompanionSearch();
    const results = lists(await search.search('alpha', account));
    expect(results.channels.map(row => row.key)).toEqual(['ch1']);
    expect(results.programs.map(row => row.title)).toEqual(['Alpha match', 'Alpha replay']);
    expect(results.titles.map(row => row.id)).toEqual(['m1', 's1']);
    expectNoPageSearchWork();
    // Nothing guarded left the worker for the page to drop.
    const queries = harness.sent('search.query') as Array<{ guard: unknown }>;
    expect(queries[0].guard).toEqual(expect.objectContaining({ protected: [2] }));
  });

  it('leaves out a locked group\'s channels in the worker, but not one moved out of it', async () => {
    state.channels = [
      channel('ch1', 'Alpha Sports', 'Sports'),
      { ...channel('ch2', 'Alpha Kids', 'Kids'), sourceGroup: 'Adult' },
      channel('ch3', 'Alpha Late', 'Adult'),
    ];
    state.lockedGroups = ['l1\u0001Adult'];
    const search = new CompanionSearch();
    const results = lists(await search.search('alpha', account));
    expect(results.channels.map(row => row.key).sort()).toEqual(['ch1', 'ch2']);
    const vocabulary = await search.use(account, () => search.vocabulary());
    expect(vocabulary?.groups).toEqual(['Sports', 'Kids']);
  });

  it('answers AI finds, watchlist names, top rated, and category picks from the worker alone', async () => {
    const host = askHost();
    const search = new CompanionSearch();
    const ask = new CompanionAsk(host, search);
    const run = async (patch: Record<string, unknown>, pick?: number) => {
      spies.llm.mockResolvedValueOnce(reply(patch));
      if (pick !== undefined) spies.llm.mockResolvedValueOnce({ value: { picks: [{ index: pick, reason: 'Fun' }] } });
      return ask.ask('request', 'en', new AbortController().signal);
    };
    const found = await run({ keywords: ['Alpha'], genres: ['Sports'], time: 'today', types: ['program', 'channel'] });
    expect(found.results?.programs.map(row => row.title)).toEqual(['Alpha match', 'Alpha secret', 'Alpha replay']);
    expect(found.results?.channels.map(row => row.key)).toEqual(['ch1', 'ch3']);
    const added = await run({ action: 'watchlist_add', keywords: ['Alpha Movie'] });
    expect(added.done).toMatchObject({ kind: 'watchlist', title: 'Alpha Movie' });
    const top = await run({ types: ['movie'] }, 0);
    expect(top.results?.titles.map(row => row.id)).toEqual(['m2']);
    const picked = await run({ types: ['movie'], categories: ['Comedy'] });
    expect(picked.results?.titles.map(row => row.id)).toEqual(['m2']);
    expectNoPageSearchWork();
    // The genres the AI was offered came from the worker too.
    expect(JSON.parse(spies.llm.mock.calls[0][0].user as string)).toMatchObject({ genres: ['News', 'Sports'] });
  });

  it('leaves an open Search session and its results alone, sharing one copy of each record', async () => {
    const host = {
      expansion: { alternativesFor: () => undefined, settledOn: () => false },
      indexChanged: vi.fn(), catalogSettled: vi.fn(), catalogRefreshed: async () => undefined,
      programmesRefreshed: async () => undefined, channelsRefreshed: vi.fn(), reopen: async () => undefined,
      released: vi.fn(),
    };
    const tv = new SearchSession(host, 'search');
    tv.prepare(account);
    await tv.start('');
    await vi.waitFor(() => expect(tv.pendingIndex).toBeNull());
    const query = () => tv.queryOnce({ query: 'alpha', limit: 10, includeCatalog: true, includeProgrammes: true, guarded: false });
    const before = await query();
    expect(before?.movies.map(item => item.streamId)).toEqual(['m1', 'm3']);
    const companion = new CompanionSearch();
    expect(lists(await companion.search('bravo', account)).channels.map(row => row.key)).toEqual(['ch2']);
    expect(await query()).toEqual(before);
    const sessions = (harness.workerIndex as unknown as {
      sessions: Map<string, { movieItems: unknown[] | null }>;
      shared: { catalogRecords: Map<string, unknown> };
    });
    const tvItems = sessions.sessions.get('search')!.movieItems;
    expect(tvItems).not.toBeNull();
    expect(sessions.sessions.get('companion')!.movieItems).toBe(tvItems);
    expect(Array.from(sessions.shared.catalogRecords.keys()).filter(key => key.indexOf('vod_all') >= 0)).toHaveLength(1);
    tv.dispose();
  });

  it('stops the catalog download of an account switched away from', async () => {
    let signal: AbortSignal | null = null;
    spies.syncAllVodStreams.mockImplementation((_account: PlaylistEntry, abort: AbortSignal) => {
      signal = abort;
      return new Promise(() => undefined);
    });
    const search = new CompanionSearch();
    const pending = search.search('alpha', account);
    await vi.waitFor(() => expect(signal).not.toBeNull());
    search.accountChanged();
    expect(signal!.aborted).toBe(true);
    expect(await pending).toBeNull();
  });

  it('keeps the worker session 30 seconds after its last query, then lets it go', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const search = new CompanionSearch();
    const pending = search.search('alpha', account);
    await vi.advanceTimersByTimeAsync(50);
    await pending;
    expect(harness.retains).toBe(1);
    await vi.advanceTimersByTimeAsync(CONFIG.SEARCH.COMPANION_LINGER_MS - 100);
    expect(harness.sent('search.release')).toEqual([]);
    const again = search.search('bravo', account);
    await vi.advanceTimersByTimeAsync(50);
    await again;
    await vi.advanceTimersByTimeAsync(CONFIG.SEARCH.COMPANION_LINGER_MS - 100);
    expect(harness.retains).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(harness.retains).toBe(0);
    expect((harness.sent('search.release') as SearchReleaseRequest[]).map(request => request.owner)).toEqual(['companion']);
    // Nothing of the lists it indexed stays alive on the page.
    const engine = (search as unknown as { engine: Record<string, unknown> }).engine;
    expect([engine.workerChannels, engine.indexedChannels, engine.workerPrograms]).toEqual([null, null, null]);
  });

  it('finds a title unlocked after its session idled out', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    state.guarded = ['m1'];
    const search = new CompanionSearch();
    const first = search.search('alpha', account);
    await vi.advanceTimersByTimeAsync(50);
    expect(lists(await first).titles.map(row => row.id)).toEqual(['m3', 's1']);
    await vi.advanceTimersByTimeAsync(CONFIG.SEARCH.COMPANION_LINGER_MS + 100);
    expect(harness.retains).toBe(0);
    state.guarded = [];
    const again = search.search('alpha', account);
    await vi.advanceTimersByTimeAsync(50);
    expect(lists(await again).titles.map(row => row.id)).toEqual(['m1', 'm3', 's1']);
  });

  it('reports a catalog the worker can\'t hold and never loads it on the page', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    spies.syncAllVodStreams.mockResolvedValue(null);
    const search = new CompanionSearch();
    const results = lists(await search.search('alpha', account));
    expect(results.titles.map(row => row.id)).toEqual(['s1']);
    expect(results.channels.map(row => row.key)).toEqual(['ch1', 'ch3']);
    expect(warn.mock.calls.map(call => call.join(' ')).filter(line => line.includes('event=companion.search.unavailable')))
      .toEqual([expect.stringContaining('source=movies reason=not_synced')]);
    expect(spies.loadAllVodStreams).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('worker programmes match the page\'s', () => {
  const page = (filter: AskFilter, windows: TimeWindow[] | null, limit: number) => askPrograms({
    channels: state.channels,
    guideId: item => (shiftOf(item) ? `${item.id}@${String(shiftOf(item))}` : item.id),
    programmes: id => shownGuide(id),
    genre: programme => programme.category.trim() || (genres.active ? genres.byTitle[programme.title] ?? '' : ''),
  }, filter, windows, Date.now(), limit)?.map(result => [result.channelIndex, result.programme.start.getTime()]);

  beforeEach(() => {
    state.channels = [
      channel('ch1', 'Alpha Sports', 'Sports'),
      channel('ch2', 'Bravo News', 'News'),
      channel('ch3', 'Charlie Mix', 'Sports'),
      channel('ch1', 'Alpha Sports Copy', 'Sports'),
    ];
    state.guide = {
      ch1: [
        programme('Alpha final', NOW - 3 * HOUR, NOW - 2 * HOUR, 'Sports'),
        programme('Alpha live', NOW - HOUR, NOW + HOUR, 'Sports'),
        programme('Morning talk', NOW + HOUR, NOW + 2 * HOUR, ''),
        programme('Alpha later', NOW + 5 * HOUR, NOW + 6 * HOUR, 'Sports '),
      ],
      ch2: [
        programme('News at noon', NOW - HOUR, NOW + HOUR, 'News'),
        programme('Alpha report', NOW + HOUR, NOW + 2 * HOUR, 'News'),
        programme('Late talk', NOW + 20 * HOUR, NOW + 21 * HOUR, ''),
      ],
      ch3: [
        programme('Mix one', NOW + HOUR, NOW + 2 * HOUR, 'Film'),
        programme('Alpha cup', NOW - 5 * HOUR, NOW - 4 * HOUR, 'Sports'),
      ],
    };
  });

  const cases: Array<[string, Partial<AskFilter>, TimeWindow[] | null, number]> = [
    ['a window and keywords', { keywords: ['alpha'] }, [[NOW - 6 * HOUR, NOW + 6 * HOUR]], 8],
    ['a genre, matches first', { keywords: ['alpha'], genres: ['Sports'] }, null, 8],
    ['a group with no keywords', { groups: ['Sports'] }, [[NOW, NOW + 24 * HOUR]], 3],
    ['several windows and a genre', { genres: ['News', 'Film'] }, [[NOW - HOUR, NOW], [NOW + 19 * HOUR, NOW + 22 * HOUR]], 8],
    ['past programmes, latest first', { keywords: ['alpha'] }, [[NOW - 24 * HOUR, NOW]], 8],
  ];

  it('with a guide source offset and a channel\'s own shift', async () => {
    state.sourceOffset = 60;
    harness.sourceOffset = 60;
    ChannelCustomizationService.setEpgOffsetDelta('ch2', -30);
    const filter = filterOf({ keywords: ['alpha', 'news'] });
    const window: TimeWindow[] = [[NOW, NOW + 6 * HOUR]];
    const search = new CompanionSearch();
    const found = await search.use(account, () => search.programs(filter, window, 8));
    const expected = page(filter, window, 8);
    expect(found?.map(result => [result.channelIndex, result.programme.start.getTime()])).toEqual(expected);
    expect(expected).toContainEqual([1, NOW + HOUR + 30 * 60_000]);
  });

  for (const [name, patch, windows, limit] of cases) {
    it(`for ${name}`, async () => {
      const filter = filterOf(patch);
      const search = new CompanionSearch();
      const found = await search.use(account, () => search.programs(filter, windows ?? [[0, 8.64e15]], limit));
      const expected = page(filter, windows ?? [[0, 8.64e15]], limit);
      expect(found?.map(result => [result.channelIndex, result.programme.start.getTime()])).toEqual(expected);
      expect(expected?.length).toBeGreaterThan(0);
    });
  }

  it('for the AI genres of programmes without a category', async () => {
    genres.active = true;
    genres.byTitle = { 'Morning talk': 'Talk show', 'Late talk': 'Talk show' };
    const filter = filterOf({ genres: ['Talk show'] });
    const search = new CompanionSearch();
    const found = await search.use(account, () => search.programs(filter, [[0, 8.64e15]], 8));
    const expected = page(filter, [[0, 8.64e15]], 8);
    expect(expected).toEqual([[0, NOW + HOUR], [1, NOW + 20 * HOUR]]);
    expect(found?.map(result => [result.channelIndex, result.programme.start.getTime()])).toEqual(expected);
    const vocabulary = await search.use(account, () => search.vocabulary());
    expect(vocabulary?.genres).toEqual(['Sports', 'Talk show', 'News', 'Film']);
  });
});

describe('the phone remote\'s search stays to what it began on', () => {
  it('keeps a guarded title out of every worker reply after a record is synced again', async () => {
    state.guarded = ['m3'];
    // The first reference is gone from the worker, so the session syncs again.
    spies.syncAllVodStreams
      .mockResolvedValueOnce({ store: 'catalog-cache', key: 'a1|vod_gone', timestamp: 1 })
      .mockImplementation(async () => harness.catalogRef('movies'));
    const search = new CompanionSearch();
    expect(lists(await search.search('alpha', account)).titles.map(row => row.id)).toEqual(['m1', 's1']);
    await search.use(account, async () => {
      for (const op of [
        { kind: 'top', limit: 10 },
        { kind: 'rank', queries: ['alpha'], limit: 10, strict: false },
        { kind: 'exact', names: ['alphalockedmovie'] },
        { kind: 'id', id: 'm3' },
        { kind: 'categories', movies: ['c1'], series: [], keywords: [], limit: 10, order: 'list' },
      ] as SearchCatalogOp[]) await search.titles(op, true, false, 1000);
    });
    expect(spies.syncAllVodStreams).toHaveBeenCalledTimes(2);
    expect(titlesSent()).toContain('m1');
    expect(titlesSent()).not.toContain('m3');
  });

  it('publishes nothing of an AI request whose account changed while the model answered', async () => {
    let current = account;
    const { host, ask } = asker(askHost({ account: () => current }));
    let answer = (_value: unknown): void => undefined;
    spies.llm.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const pending = ask.ask('alpha', 'en', new AbortController().signal);
    await vi.waitFor(() => expect(spies.llm).toHaveBeenCalled());
    current = { ...account, id: 'a2' };
    answer(reply({ action: 'play', keywords: ['Alpha Sports'] }));
    expect(await pending).toEqual({ ok: false, error: 'cancelled' });
    expect(host.playChannel).not.toHaveBeenCalled();
  });

  it('publishes no title of an AI request whose rules changed while the worker answered', async () => {
    const { run } = asker();
    const release = holdTask('search.catalog');
    const pending = run({ types: ['movie'], keywords: ['Alpha'] });
    await vi.waitFor(() => expect(harness.sent('search.catalog')).toHaveLength(1));
    state.guarded = ['m1'];
    rulesChanged();
    release();
    expect(await pending).toEqual({ ok: false, error: 'cancelled' });
    // The worker heard of the rules before it answered: the title never left it.
    const answers = harness.replies.filter(entry => entry.task === 'search.catalog');
    expect(answers).toHaveLength(1);
    expect(titlesSent()).not.toContain('m1');
  });

  it('sends no channel the rules guarded while a plain search waited for the worker', async () => {
    const release = holdTask('search.query');
    const search = new CompanionSearch();
    const pending = search.search('alpha', null);
    await vi.waitFor(() => expect(harness.sent('search.query')).toHaveLength(1));
    state.guarded = ['ch1'];
    rulesChanged();
    release();
    expect(lists(await pending).channels.map(row => row.key)).toEqual(['ch3']);
    const answered = harness.replies.filter(entry => entry.task === 'search.query')
      .flatMap(entry => (entry.reply as { channels: { indices: number[] } } | null)?.channels.indices ?? []);
    expect(answered).not.toContain(0);
  });

  it('guards a channel moved into a locked group that a rename gave its old group\'s label', async () => {
    const source = [
      channel('ch1', 'Alpha One', 'A'),
      channel('ch2', 'Alpha Two', 'A'),
      channel('ch3', 'Bravo Three', 'B'),
    ];
    ChannelCustomizationService.renameGroup('A', 'X');
    ChannelCustomizationService.renameGroup('B', 'A');
    ChannelCustomizationService.setGroup('ch2', 'B');
    state.channels = ChannelCustomizationService.applyTo(source.map(item => ({ ...item })));
    expect(state.channels.map(item => [item.id, item.group, item.sourceGroup])).toEqual([
      ['ch1', 'X', 'A'], ['ch2', 'A', undefined], ['ch3', 'A', 'B'],
    ]);
    state.lockedGroups = ['l1\u0001B'];
    const search = new CompanionSearch();
    expect(lists(await search.search('alpha', account)).channels.map(row => row.key)).toEqual(['ch1']);
    const queries = harness.replies.filter(entry => entry.task === 'search.query')
      .map(entry => (entry.reply as { channels: { indices: number[] } }).channels.indices);
    expect(queries.flat()).not.toContain(1);
    const vocabulary = await search.use(account, () => search.vocabulary());
    expect(vocabulary?.groups).toEqual(['X']);
  });

  // The worker can't answer one kind of channel question; every other one it answers.
  function unavailableFor(kind: string): void {
    harness.overrides.set('search.channels', async (payload) => (
      (payload as { op: { kind: string } }).op.kind === kind
        ? { unavailable: true }
        : harness.direct('search.channels', payload)));
  }

  it.each([true, false])('tunes the spelling requested among loose search matches, cached: %s', async cached => {
    harness.channelsCached = cached;
    state.channels = [
      channel('ch1', 'Alpha', 'News'), channel('ch2', 'Ałpha', 'News'),
      channel('ch3', 'Brıght', 'News'), channel('ch4', 'Bright', 'News'),
    ];
    const { run, host } = asker();
    for (const index of [1, 3, 0, 2]) {
      const { id, name } = state.channels[index];
      await run({ action: 'play', keywords: [name] }, 'play ' + name);
      expect(host.playChannel).toHaveBeenLastCalledWith(id, 'cid:' + id);
    }
  });

  it.each([true, false])('prefers exact spelling over recency within the requested group, cached: %s', async cached => {
    harness.channelsCached = cached;
    state.channels = [
      channel('ch1', 'Alpha', 'News'), channel('ch2', 'Ałpha', 'News'),
      channel('ch3', 'Brıght', 'News'), channel('ch4', 'Bright', 'News'),
    ];
    const { run, host } = asker();
    for (const index of [1, 0, 3, 2]) {
      const { id, name } = state.channels[index];
      state.recent = [state.channels[index ^ 1].id, id];
      const reply = await run({ action: 'recent', keywords: [name] }, 'back to ' + name);
      expect(reply.done?.title).toBe(name);
      expect(host.playChannel).toHaveBeenLastCalledWith(id, 'cid:' + id);
    }
    state.recent = ['ch1', 'ch2'];
    state.channels[1].group = 'Sports';
    const fallback = await run({ action: 'recent', groups: ['News'], keywords: ['Ałpha'] });
    expect(fallback.done?.title).toBe('Alpha');
  });

  it.each([true, false])('matches recent spellings past tags and quality, after full names, cached: %s', async cached => {
    harness.channelsCached = cached;
    state.channels = [
      channel('ch1', 'XX: Alpha', 'News'), channel('ch2', 'XX: Ałpha', 'News'),
      channel('ch3', 'Bright HD', 'News'), channel('ch4', 'Brıght HD', 'News'),
      channel('ch5', 'Ałpha', 'News'),
    ];
    const { run, host } = asker();
    for (const [index, name] of ['Alpha', 'Ałpha', 'Bright', 'Brıght'].entries()) {
      const { id } = state.channels[index];
      state.recent = [state.channels[index ^ 1].id, id];
      await run({ action: 'recent', keywords: [name] }, 'back to ' + name);
      expect(host.playChannel).toHaveBeenLastCalledWith(id, 'cid:' + id);
    }
    state.recent = ['ch2', 'ch5'];
    await run({ action: 'recent', keywords: ['Ałpha'] });
    expect(host.playChannel).toHaveBeenLastCalledWith('ch5', 'cid:ch5');
  });

  it.each([true, false])('finds a tagged channel by its name past the tag, its list cached: %s', async (cached) => {
    harness.channelsCached = cached;
    state.channels = [
      channel('ch1', 'XX:Σ', 'News'),
      channel('ch2', `${' '.repeat(300)}[XX] Bravo`, 'News'),
      channel('ch3', 'Alpha', 'Sports'),
    ];
    const search = new CompanionSearch();
    const found = await search.use(account, async () => [
      await search.exactChannel(['σ'], []),
      await search.exactChannel(['bravo'], []),
    ]);
    expect(found.map(item => item?.id)).toEqual(['ch1', 'ch2']);
  });

  it('picks the very entry a searched row stands for among same-name entries of one stream', async () => {
    state.channels = [
      channel('ch1', 'Alpha', 'News'),
      channel('ch1', 'Alpha', 'Sports'),
      channel('ch2', 'Bravo', 'News'),
    ];
    const search = new CompanionSearch();
    const found = await search.use(account, () => search.exactChannel(['alpha'], [{ key: 'ch1', cid: 'cid:ch1', name: 'Alpha', detail: '', index: 1 }]));
    expect(found).toBe(state.channels[1]);
  });

  it('tunes no channel by number when the worker can\'t say whether a name holds the number', async () => {
    const { host, run } = asker();
    unavailableFor('numbered');
    await run({ action: 'play', channel: 2, keywords: ['Bravo 2'] }, 'play Bravo 2');
    expect(host.playChannelAt).not.toHaveBeenCalled();
    // The ordinary lookups still went to the worker and were answered.
    expect(harness.replies.some(({ task, reply: answer }) => task === 'search.channels'
      && !!answer && !(answer as { unavailable?: true }).unavailable)).toBe(true);
  });

  it('tunes no channel by number when the worker can\'t say which name the request says', async () => {
    const { host, run, search } = asker();
    unavailableFor('spoken');
    await run({ action: 'play', channel: 2 }, 'play 2');
    expect(host.playChannelAt).not.toHaveBeenCalled();
    expect(lists(await search.search('alpha', account)).channels.map(row => row.key)).toEqual(['ch1', 'ch3']);
  });

  it('answers channels and a pause while the catalog is still downloading', async () => {
    const config = CONFIG.SEARCH as { COMPANION_CATALOG_WAIT_MS: number };
    const wait = config.COMPANION_CATALOG_WAIT_MS;
    config.COMPANION_CATALOG_WAIT_MS = 20;
    spies.syncAllVodStreams.mockImplementation(() => new Promise(() => undefined));
    try {
      const host = askHost({ playing: () => ({ kind: 'live', title: 'Alpha', detail: '', channel: state.channels[0], catchupStart: null, paused: false }) as never });
      const { run } = asker(host);
      const quickly = <T>(work: Promise<T>): Promise<T | 'late'> =>
        Promise.race([work, new Promise<'late'>(resolve => setTimeout(() => resolve('late'), 3000))]);
      const paused = await quickly(run({ action: 'pause' }));
      expect(paused).toMatchObject({ ok: true, done: { kind: 'playback' } });
      const found = await quickly(new CompanionSearch().search('alpha', account));
      expect(lists(found as never).channels.map(row => row.key)).toEqual(['ch1', 'ch3']);
    } finally {
      config.COMPANION_CATALOG_WAIT_MS = wait;
    }
  });

  it('says a search is unavailable when the worker answers none of it', async () => {
    const search = new CompanionSearch();
    harness.overrides.set('search.query', async () => null);
    harness.overrides.set('search.programmes', async () => null);
    expect(await search.search('alpha', account)).toBe('unavailable');
  });

  it('finds titles while the channels could not be indexed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    harness.overrides.set('search.index', payload => ((payload as { cachedChannels?: unknown }).cachedChannels
      ? { accepted: false } : harness.direct('search.index', payload)));
    const found = lists(await new CompanionSearch().search('alpha', account));
    expect(found.channels).toEqual([]);
    expect(found.titles.map(row => row.id)).toEqual(expect.arrayContaining(['m1', 's1']));
    warn.mockRestore();
  });

  it('returns the series a lookup found when the movies can\'t be answered', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    spies.syncAllVodStreams.mockResolvedValue(null);
    const { run } = asker();
    const found = await run({ types: ['movie', 'series'], keywords: ['Alpha'] });
    expect(found.results?.titles.map(row => row.id)).toEqual(['s1']);
    warn.mockRestore();
  });

  it('syncs a list the worker kept without a cache write again once the worker let it go', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The page's memo serves the kept list's reference until it is forgotten.
    let kept = true;
    spies.forgetAdoptedList.mockImplementation(() => { kept = false; });
    // Its cache write was refused, so only the worker held it; downloading it
    // again keeps it there once more.
    const fresh = harness.catalogRef('movies')!;
    const record = harness.records.get('catalog-cache|a1|vod_all')!;
    harness.records.delete('catalog-cache|a1|vod_all');
    spies.syncAllVodStreams.mockImplementation(async () => {
      if (kept) return { store: 'catalog-cache', key: 'a1|vod_all', timestamp: 1 };
      harness.records.set('catalog-cache|a1|vod_all', record);
      return fresh;
    });
    // The worker kept it, then let it go for two other lists.
    harness.workerIndex.adoptCatalogList('a1|vod_all', 1, state.movies.slice());
    const shared = (harness.workerIndex as unknown as { shared: { catalogRecords: Map<string, unknown> } }).shared;
    harness.workerIndex.adoptCatalogList('a2|vod_all', 2, []);
    harness.workerIndex.adoptCatalogList('a2|series_all', 3, []);
    expect(Array.from(shared.catalogRecords.keys()).some(key => key.indexOf('a1|vod_all') >= 0)).toBe(false);
    const search = new CompanionSearch();
    expect(lists(await search.search('alpha', account)).titles.map(row => row.id)).toEqual(['m1', 'm3', 's1']);
    expect(spies.forgetAdoptedList).toHaveBeenCalledWith('a1|vod_all');
    warn.mockRestore();
  });

  it('syncs a kept list again rather than rank the older version the cache still holds', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let kept = true;
    spies.forgetAdoptedList.mockImplementation(() => { kept = false; });
    const older = harness.catalogRef('movies')!;
    const record = harness.records.get('catalog-cache|a1|vod_all')!;
    // The refused write left the version it would have replaced in the cache.
    harness.records.set('catalog-cache|a1|vod_all', { ...record, data: [movie('m9', 'Alpha Outdated')] });
    const newer = older.timestamp + 100;
    spies.syncAllVodStreams.mockImplementation(async () => {
      if (kept) return { ...older, timestamp: newer };
      harness.records.set('catalog-cache|a1|vod_all', { ...record, timestamp: newer + 1 });
      return { ...older, timestamp: newer + 1 };
    });
    harness.workerIndex.adoptCatalogList('a1|vod_all', newer, state.movies.slice());
    harness.workerIndex.adoptCatalogList('a2|vod_all', newer + 2, []);
    harness.workerIndex.adoptCatalogList('a2|series_all', newer + 3, []);
    const found = lists(await new CompanionSearch().search('alpha', account)).titles.map(row => row.id);
    expect(found).toEqual(['m1', 'm3', 's1']);
    expect(spies.forgetAdoptedList).toHaveBeenCalledWith('a1|vod_all');
    warn.mockRestore();
  });

  it('ranks the older cached version under its own reference once the worker let go of the kept one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let kept = true;
    spies.forgetAdoptedList.mockImplementation(() => { kept = false; });
    const older = harness.catalogRef('movies')!;
    const record = harness.records.get('catalog-cache|a1|vod_all')!;
    // The refused write left the version it would have replaced in the cache,
    // still fresh, so the sync offers it again.
    harness.records.set('catalog-cache|a1|vod_all', { ...record, data: [movie('m9', 'Alpha Outdated')] });
    const newer = older.timestamp + 100;
    spies.syncAllVodStreams.mockImplementation(async () => (kept ? { ...older, timestamp: newer } : older));
    harness.workerIndex.adoptCatalogList('a1|vod_all', newer, state.movies.slice());
    harness.workerIndex.adoptCatalogList('a2|vod_all', newer + 2, []);
    harness.workerIndex.adoptCatalogList('a2|series_all', newer + 3, []);
    const found = lists(await new CompanionSearch().search('alpha', account)).titles.map(row => row.id);
    expect(found).toEqual(['m9', 's1']);
    expect(spies.forgetAdoptedList).toHaveBeenCalledWith('a1|vod_all');
    warn.mockRestore();
  });

  it('opens its session again on a worker that restarted while it lingered', async () => {
    const search = new CompanionSearch();
    expect(lists(await search.search('alpha', account)).channels).toHaveLength(2);
    harness.terminate();
    expect(lists(await search.search('alpha', account)).channels.map(row => row.key)).toEqual(['ch1', 'ch3']);
  });

  it('refreshes a catalog that expired while the session stayed warm', async () => {
    const search = new CompanionSearch();
    await search.search('alpha', account);
    expect(spies.syncAllVodStreams).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    await search.search('alpha', account);
    await vi.waitFor(() => expect(spies.syncAllVodStreams).toHaveBeenCalledTimes(2));
  });

  it('finds a channel\'s programmes again after its guide shift changed while warm', async () => {
    const search = new CompanionSearch();
    expect(lists(await search.search('replay', account)).programs.map(row => row.start)).toEqual([NOW + 2 * HOUR]);
    ChannelCustomizationService.setEpgOffsetDelta('ch1', 30);
    expect(lists(await search.search('replay', account)).programs.map(row => row.start)).toEqual([NOW + 2 * HOUR + 30 * 60_000]);
  });

  it('tells apart programmes on one channel that start together', async () => {
    state.guide.ch2 = [
      programme('News first', NOW + HOUR, NOW + 2 * HOUR, 'News'),
      programme('News second', NOW + HOUR, NOW + 2 * HOUR, 'News'),
    ];
    const search = new CompanionSearch();
    expect(lists(await search.search('news', account)).programs.map(row => row.title)).toEqual(['News first', 'News second']);
  });

  it('keeps the channels\' names for the AI while the guide can\'t be read', async () => {
    harness.guideCached = false;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const search = new CompanionSearch();
    const vocabulary = await search.use(account, () => search.vocabulary());
    expect(vocabulary).toEqual({ groups: ['Sports', 'News'], genres: [], script: '', genresKnown: false });
    const { run } = asker();
    expect(await run({ types: ['program'], keywords: ['Alpha'] })).toEqual({ ok: false, error: 'unavailable' });
    warn.mockRestore();
  });

  it('reads Korean names as Korean, though folding splits their syllables', async () => {
    state.channels = [channel('ch1', '한국 뉴스', 'News'), channel('ch2', '스포츠 채널', 'Sports')];
    const search = new CompanionSearch();
    expect((await search.use(account, () => search.vocabulary()))?.script).toBe('Korean');
  });

  it('keeps the AI genres of titles that differ only by accents apart, across a language change', async () => {
    genres.active = true;
    genres.byTitle = { Cafe: 'Talk show', 'Café': 'Cooking' };
    state.guide = {
      ch1: [programme('Cafe', NOW + HOUR, NOW + 2 * HOUR)],
      ch2: [programme('Café', NOW + HOUR, NOW + 2 * HOUR)],
    };
    const search = new CompanionSearch();
    const titles = (found: Array<{ programme: Programme }> | null) => found?.map(result => result.programme.title);
    const window: TimeWindow[] = [[NOW, NOW + 4 * HOUR]];
    await search.use(account, async () => {
      const [talk, cooking] = await Promise.all([
        search.programs(filterOf({ genres: ['Talk show'] }), window, 8),
        search.programs(filterOf({ genres: ['Cooking'] }), window, 8),
      ]);
      expect(titles(talk)).toEqual(['Cafe']);
      expect(titles(cooking)).toEqual(['Café']);
      // The labels change with the language while a request is under way.
      const before = search.programs(filterOf({ genres: ['Talk show'] }), window, 8);
      genres.byTitle = { Cafe: 'Talkshow', 'Café': 'Kochen', extra: 'Kochen' };
      const after = search.programs(filterOf({ genres: ['Kochen'] }), window, 8);
      expect(titles(await after)).toEqual(['Café']);
      expect(titles(await before)?.length).toBeLessThanOrEqual(1);
    });
  });

  it('looks up what comes next, a recording\'s fallback, and a recent channel with no search work on the page', async () => {
    state.recent = ['ch2'];
    const playing = { kind: 'live', title: 'Alpha', detail: '', channel: state.channels[0], catchupStart: null, paused: false };
    const { run, host } = asker(askHost({ playing: () => playing as never, previousChannel: () => 'ch2' }));
    const info = await run({ action: 'info' });
    expect(info.results?.programs.map(row => row.title)).toEqual(['Alpha replay']);
    const record = await run({ action: 'record' });
    expect(record.results?.programs.map(row => row.title)).toEqual(['Alpha replay']);
    await run({ action: 'recent', keywords: ['Bravo'] });
    expect(host.playChannel).toHaveBeenLastCalledWith('ch2', 'cid:ch2');
    expectNoPageSearchWork();
    expect(spies.startingInRange).not.toHaveBeenCalled();
  });

  it('keeps to the very entry a request names when a stream is listed twice', async () => {
    state.channels = [...state.channels, channel('ch2', 'Bravo Extra', 'News')];
    const { run } = asker();
    await run({ types: ['program'], keywords: ['Bravo Extra'], time: 'today' });
    const asked = (harness.sent('search.programmes') as Array<{ channels?: number[] }>).map(payload => payload.channels);
    expect(asked).toContainEqual([3]);
    expect(asked).not.toContainEqual([1]);
    expectNoPageSearchWork();
  });

  it('tunes and reminds on the very entry a request names when a stream is listed twice', async () => {
    state.channels = [...state.channels, channel('ch2', 'Bravo Extra', 'News')];
    const { run, host } = asker();
    const tuned = await run({ action: 'play', keywords: ['Bravo Extra'] });
    expect(tuned.done?.kind).toBe('tune');
    expect(host.playChannel).toHaveBeenCalledWith('ch2', 'cid:ch2', 3);
    const reminded = await run({ action: 'remind', types: ['program'], keywords: ['Bravo Extra'], time: 'today' });
    expect(reminded.done?.kind).toBe('reminder');
    expect(host.program).toHaveBeenCalledWith('ch2', 'cid:ch2', NOW + HOUR, expect.any(String), 0, 3);
    // A stream listed once carries no place.
    await run({ action: 'play', keywords: ['Alpha Sports'] });
    expect(host.playChannel).toHaveBeenLastCalledWith('ch1', 'cid:ch1');
  });
});

describe('TV Search\'s AI data in the worker', () => {
  const host = () => ({
    expansion: { alternativesFor: () => undefined, settledOn: () => false },
    indexChanged: vi.fn(), catalogSettled: vi.fn(), catalogRefreshed: async () => undefined,
    programmesRefreshed: async () => undefined, channelsRefreshed: vi.fn(), reopen: async () => undefined,
    released: vi.fn(),
  });

  async function opened(): Promise<SearchSession> {
    const tv = new SearchSession(host(), 'search');
    tv.prepare(account);
    await tv.start('');
    await vi.waitFor(() => expect(tv.pendingIndex).toBeNull());
    return tv;
  }

  it('names no hidden channel\'s group or genre to the AI while hidden channels show', async () => {
    state.showHidden = true;
    ChannelCustomizationService.setHidden('ch2', true);
    const tv = await opened();
    expect(await tv.askNames(() => true)).toEqual({ groups: ['Sports'], genres: ['Sports'] });
    tv.dispose();
  });

  it('lists category picks in the catalog\'s order, as from the list it holds', async () => {
    state.movies = [movie('m1', 'Alpha One', { categoryId: 'c1' }), movie('m2', 'Alpha Two', { categoryId: 'c2' })];
    const tv = await opened();
    const catalog = { names: ['Comedy', 'Drama'], movies: new Map([['Comedy', ['c2']], ['Drama', ['c1']]]), series: new Map() };
    const results = await tv.askResults(
      filterOf({ types: ['movie'], categories: ['Comedy', 'Drama'] }),
      account, catalog, tv.session, new AbortController().signal, () => true,
    );
    expect(results?.movies.map(item => item.streamId)).toEqual(['m1', 'm2']);
    tv.dispose();
  });
});

describe('the phone remote\'s worker replies stay to what it may see', () => {
  // Every channel index the worker sent the page.
  function channelsSent(): number[] {
    const indices: number[] = [];
    for (const { task, reply: answer } of harness.replies) {
      if (!answer) continue;
      if (task === 'search.programmes') indices.push(...(answer as { channels: number[] }).channels);
      if (task === 'search.channels') {
        const found = answer as { lists?: number[][]; channel?: number };
        for (const list of found.lists ?? []) indices.push(...list);
        if (found.channel !== undefined && found.channel >= 0) indices.push(found.channel);
      }
      if (task === 'search.query') indices.push(...(answer as { channels: { indices: number[] } }).channels.indices);
    }
    return indices;
  }

  it('names no guarded channel in any raw reply of an AI request', async () => {
    state.channels = [
      channel('ch1', 'Alpha Sports', 'Sports'),
      channel('ch2', 'Bravo News', 'News'),
      channel('ch3', 'Alpha Locked', 'Locked'),
    ];
    state.guide.ch3 = [programme('Alpha secret', NOW + HOUR, NOW + 2 * HOUR, 'Locked genre')];
    state.guarded = ['ch3', 'm1'];
    const { run, search } = asker();
    await run({ types: ['channel', 'program'], keywords: ['Alpha'], groups: ['Sports', 'Locked'], time: 'today' });
    await run({ action: 'play', keywords: ['Alpha Locked'] });
    await run({ action: 'favorite_add', keywords: ['Alpha'] });
    await run({ types: ['movie', 'series'], keywords: ['Alpha'] });
    await search.search('alpha', account);
    expect(channelsSent().length).toBeGreaterThan(0);
    expect(channelsSent()).not.toContain(2);
    const vocabularies = harness.replies.filter(entry => entry.task === 'search.vocabulary')
      .map(entry => entry.reply as { groups: string[]; genres: string[] });
    expect(vocabularies.length).toBeGreaterThan(0);
    for (const { groups, genres: named } of vocabularies) {
      expect(groups).not.toContain('Locked');
      expect(named).not.toContain('Locked genre');
    }
    // The phone never ranks programmes through a query, nor is sent a guarded title.
    const queries = harness.replies.filter(entry => entry.task === 'search.query' && entry.reply)
      .map(entry => entry.reply as { programmes: { indices: number[] } });
    expect(queries.length).toBeGreaterThan(0);
    for (const reply of queries) expect(reply.programmes.indices).toEqual([]);
    expect(titlesSent().length).toBeGreaterThan(0);
    expect(titlesSent()).not.toContain('m1');
  });

  it('tells the phone remote\'s session neither guide runs nor what other spellings would add', async () => {
    state.guarded = ['ch2'];
    const search = new CompanionSearch();
    await search.search('news', account);
    const indexed = harness.replies.filter(entry => entry.task === 'search.index')
      .map(entry => entry.reply as { programmeRuns?: unknown; programmesMatched?: true });
    expect(indexed.some(reply => reply.programmesMatched)).toBe(true);
    expect(indexed.every(reply => reply.programmeRuns === undefined)).toBe(true);
    for (const { task, reply: answer } of harness.replies) {
      if (task !== 'search.query' || !answer) continue;
      expect(answer).not.toHaveProperty('moreWhenSettled');
      expect(answer).not.toHaveProperty('expanded');
    }
  });

  it('refuses a catalog filtered by rules changed while the request waited for it', async () => {
    let landSeries = (): void => undefined;
    spies.syncAllSeries.mockImplementation(() => new Promise((resolve) => {
      landSeries = () => resolve(harness.catalogRef('series'));
    }));
    const search = new CompanionSearch();
    const titles = search.use(account, () => search.titles({ kind: 'top', limit: 10 }, true, true, 5000));
    await vi.waitFor(() => expect(spies.syncAllSeries).toHaveBeenCalled());
    await vi.waitFor(() => expect(harness.sent('search.index').length).toBeGreaterThan(2));
    // The movies were indexed under the old rules; then a title is locked.
    state.guarded = ['m1'];
    landSeries();
    await titles;
    expect(titlesSent()).not.toContain('m1');
  });

  it('answers the series a whole request found while the movies can\'t be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    spies.syncAllVodStreams.mockResolvedValue({ store: 'catalog-cache', key: 'a1|vod_gone', timestamp: 1 });
    const search = new CompanionSearch();
    expect(lists(await search.search('alpha', account)).titles.map(row => row.id)).toEqual(['s1']);
    warn.mockRestore();
  });

  it('answers the series that landed while the movies still download', async () => {
    const config = CONFIG.SEARCH as { COMPANION_CATALOG_WAIT_MS: number };
    const wait = config.COMPANION_CATALOG_WAIT_MS;
    config.COMPANION_CATALOG_WAIT_MS = 300;
    spies.syncAllVodStreams.mockImplementation(() => new Promise(() => undefined));
    try {
      const search = new CompanionSearch();
      expect(lists(await search.search('alpha', account)).titles.map(row => row.id)).toEqual(['s1']);
    } finally {
      config.COMPANION_CATALOG_WAIT_MS = wait;
    }
  });

  it('answers a movie-only request without waiting for a series list still downloading', async () => {
    spies.syncAllSeries.mockImplementation(() => new Promise(() => undefined));
    const search = new CompanionSearch();
    const started = performance.now();
    const found = await search.use(account, () => search.titles({ kind: 'top', limit: 5 }, true, false, 3_000));
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(found?.movies[0]?.length).toBeGreaterThan(0);
  });

  it('answers a movie-only request at once in a session the guide rebuilt while the series still download', async () => {
    spies.syncAllSeries.mockImplementation(() => new Promise(() => undefined));
    const search = new CompanionSearch();
    const first = await search.use(account, () => search.titles({ kind: 'top', limit: 5 }, true, false, 3_000));
    expect(first?.movies[0]?.length).toBeGreaterThan(0);
    // A guide refresh opens the session again while the series still download.
    state.guide.ch2 = [programme('News refreshed', NOW + HOUR, NOW + 2 * HOUR, 'News')];
    const started = performance.now();
    const found = await search.use(account, () => search.titles({ kind: 'top', limit: 5 }, true, false, 3_000));
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(found?.movies[0]?.length).toBeGreaterThan(0);
    expect(spies.syncAllVodStreams).toHaveBeenCalledTimes(1);
  });

  it('takes no sole match for the watchlist from a list missing categories', async () => {
    harness.catalogRef('movies');
    const record = harness.records.get('catalog-cache|a1|vod_all')!;
    record.state = { complete: false, refreshAfter: NOW + HOUR };
    const { host, run } = asker();
    const result = await run({ action: 'watchlist_add', keywords: ['Alpha Movie'] });
    expect(host.setWatchlist).not.toHaveBeenCalled();
    expect(result.done?.kind).toBe('pick');
    expect(result.results?.titles.map(row => row.id)).toContain('m1');
  });

  it('takes no sole match from a list the worker kept without a cache write while it missed categories', async () => {
    // The cache refused the movie list, which the worker kept with its state.
    harness.catalogRef('movies');
    harness.records.delete('catalog-cache|a1|vod_all');
    const ref = { store: 'catalog-cache', key: 'a1|vod_all', timestamp: 999 };
    expect(await harness.direct('cache.adopt-held', {
      key: ref.key, timestamp: ref.timestamp, value: state.movies.slice(), state: { complete: false, refreshAfter: NOW + HOUR },
    })).toBe(true);
    spies.syncAllVodStreams.mockResolvedValue(ref);
    const { host, run } = asker();
    const added = await run({ action: 'watchlist_add', types: ['movie'], keywords: ['Alpha Movie'] });
    expect(host.setWatchlist).not.toHaveBeenCalled();
    expect(added.results?.titles.map(row => row.id)).toContain('m1');
    const played = await run({ action: 'play', types: ['movie'], keywords: ['Comedy Night'] });
    expect(host.openTitle).not.toHaveBeenCalled();
    expect(played.results?.titles.map(row => row.id)).toEqual(['m2']);
  });

  it('opens no sole movie to play while the series can\'t be read, and lists it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    spies.syncAllSeries.mockResolvedValue(null);
    const { host, run } = asker();
    const result = await run({ action: 'play', types: ['movie', 'series'], keywords: ['Comedy Night'] });
    expect(host.openTitle).not.toHaveBeenCalled();
    expect(result.done).toBeUndefined();
    expect(result.results?.titles.map(row => row.id)).toEqual(['m2']);
    warn.mockRestore();
  });

  it('tunes no loosely matched channel to play while no title list can be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    spies.syncAllVodStreams.mockResolvedValue(null);
    spies.syncAllSeries.mockResolvedValue(null);
    const { host, run } = asker();
    const result = await run({ action: 'play', types: ['channel', 'movie', 'series'], keywords: ['Bravo'] });
    expect(host.playChannel).not.toHaveBeenCalled();
    expect(result.results?.channels.map(row => row.key)).toEqual(['ch2']);
    warn.mockRestore();
  });

  it('takes no sole match for the watchlist while the other list can\'t be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    spies.syncAllVodStreams.mockResolvedValue(null);
    const { host, run } = asker();
    const result = await run({ action: 'watchlist_add', keywords: ['Alpha Show'] });
    expect(host.setWatchlist).not.toHaveBeenCalled();
    expect(result.done?.kind).toBe('pick');
    warn.mockRestore();
  });

  it('shares an open under way with a second request in the same frame', async () => {
    const search = new CompanionSearch();
    expect(await Promise.all([search.use(account, async ready => ready), search.use(account, async ready => ready)]))
      .toEqual([true, true]);
  });

  it('answers a second request on the session still landing a catalog list, without starting another', async () => {
    let land = (): void => undefined;
    spies.syncAllVodStreams.mockImplementationOnce(() => new Promise((resolve) => {
      land = () => resolve(harness.catalogRef('movies'));
    }));
    const { run, search } = asker();
    const first = search.search('alpha', account);
    await vi.waitFor(() => expect(harness.replies.some(entry => entry.task === 'search.programmes')).toBe(true));
    const asked = await run({ types: ['channel'], keywords: ['Bravo'] });
    expect(asked.results?.channels.map(row => row.key)).toEqual(['ch2']);
    land();
    const results = lists(await first);
    expect(results.channels.map(row => row.key)).toContain('ch1');
    expect(results.titles.map(row => row.id)).toContain('m1');
    const resets = (harness.sent('search.index') as Array<{ reset?: boolean }>).filter(payload => payload.reset);
    expect(resets).toHaveLength(1);
  });

  it('indexes a movie list refreshed while the series still landed', async () => {
    let landSeries = (): void => undefined;
    spies.syncAllSeries.mockImplementationOnce(() => new Promise((resolve) => {
      landSeries = () => resolve(harness.catalogRef('series'));
    }));
    const listening = refreshListeners.length;
    const search = new CompanionSearch();
    const first = search.search('alpha', account);
    await vi.waitFor(() => expect(harness.sent('search.index').length).toBeGreaterThan(2));
    // The movies were indexed; their background refresh lands a new title.
    state.movies = [...state.movies, movie('m4', 'Fresh Arrival')];
    for (const listener of refreshListeners.slice(listening)) listener('a1|vod_all');
    landSeries();
    await first;
    await vi.waitFor(async () => {
      expect(lists(await search.search('fresh', account)).titles.map(row => row.id)).toEqual(['m4']);
    });
  });

  it('indexes a list refreshed while the worker still indexed the copy it replaced, in the same session', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const catalogIndexes = () => (harness.sent('search.index') as Array<{ catalogMovies?: unknown; catalogSeries?: unknown }>)
      .filter(payload => payload.catalogMovies || payload.catalogSeries);
    harness.overrides.set('search.index', async (payload) => {
      const request = payload as { catalogMovies?: unknown; catalogSeries?: unknown };
      if (request.catalogMovies || request.catalogSeries) await held;
      return harness.direct('search.index', payload);
    });
    const listening = refreshListeners.length;
    const search = new CompanionSearch();
    const engine = (search as unknown as { engine: { loadedFor: string | null } }).engine;
    const first = search.search('alpha', account);
    // Both lists are in and posted; the worker has not indexed them yet.
    await vi.waitFor(() => expect(catalogIndexes()).toHaveLength(2));
    await vi.waitFor(() => expect(engine.loadedFor).toBe('a1'));
    state.movies = [...state.movies, movie('m4', 'Fresh Arrival')];
    for (const listener of refreshListeners.slice(listening)) listener('a1|vod_all');
    release();
    await first;
    await vi.waitFor(() => expect(catalogIndexes().length).toBeGreaterThan(2));
    await vi.waitFor(() => expect(engine.loadedFor).toBe('a1'));
    // The refresh is indexed in this session.
    const indexed = engine as unknown as { workerIndexedVod: unknown; allVod: unknown };
    await vi.waitFor(() => expect(indexed.workerIndexedVod).toBe(indexed.allVod));
    expect(lists(await search.search('fresh', account)).titles.map(row => row.id)).toEqual(['m4']);
    const resets = (harness.sent('search.index') as Array<{ reset?: boolean }>).filter(payload => payload.reset);
    expect(resets).toHaveLength(1);
  });

  it('publishes no programme whose channel was locked while the titles were awaited', async () => {
    let land = (): void => undefined;
    spies.syncAllVodStreams.mockImplementationOnce(() => new Promise((resolve) => {
      land = () => resolve(harness.catalogRef('movies'));
    }));
    const search = new CompanionSearch();
    const pending = search.search('news', account);
    await vi.waitFor(() => expect(harness.replies.some(entry => entry.task === 'search.programmes')).toBe(true));
    state.guarded = ['ch2'];
    land();
    const results = lists(await pending);
    expect(results.programs.map(row => row.key)).not.toContain('ch2');
    expect(results.channels.map(row => row.key)).not.toContain('ch2');
  });

  it('sends no request under a guarded channels\' list the rules changed past while the worker took it', async () => {
    harness.channelsCached = false;
    state.guarded = ['ch3'];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const release = holdTask('search.guard');
    const search = new CompanionSearch();
    const pending = search.search('alpha', account);
    await vi.waitFor(() => expect(harness.sent('search.guard').length).toBeGreaterThan(0));
    state.guarded = ['ch1', 'ch3'];
    release();
    expect(lists(await pending).channels).toEqual([]);
    // Each list went out once the rules it was found by were the ones standing.
    expect(channelsSent()).not.toContain(0);
    expect(channelsSent()).not.toContain(2);
    // Positive control: the channel answers once the rules leave it alone.
    state.guarded = ['ch3'];
    expect(lists(await search.search('alpha', account)).channels.map(row => row.key)).toEqual(['ch1']);
    expect(channelsSent()).toContain(0);
    warn.mockRestore();
  });

  it('refuses a guarded channels\' list sent again behind a newer post of the channels', async () => {
    const sessionId = 77;
    const doc = (name: string, group: string): string[] => [name, group, ''];
    const index = (payload: Record<string, unknown>) => harness.direct('search.index', { owner: 'companion', sessionId, ...payload });
    const guard = (channelsPost: number) => harness.direct('search.guard', {
      owner: 'companion', sessionId, token: 't1', channelsPost, protected: [1], covered: 2,
    });
    const vocabulary = () => harness.direct('search.vocabulary', {
      owner: 'companion', sessionId,
      guard: { allowed: [], protected: [], lockedGroups: [], approvedPlaylists: [], exhaustive: 't1' },
    }) as Promise<{ groups: string[]; guardMissing?: true }>;
    await index({ reset: true });
    await index({ chunk: { source: 'channels', start: 0, total: 2, documents: [doc('Alpha', 'Sports'), doc('Bravo', 'Locked')], post: 1 } });
    expect(await guard(1)).toBe(true);
    expect((await vocabulary()).groups).toEqual(['Sports']);
    // The channels are posted again: the guarded group now sits first.
    await index({ chunk: { source: 'channels', start: 0, total: 2, documents: [doc('Charlie', 'Locked'), doc('Alpha', 'Sports')], post: 2 } });
    // The first post's list, sent again and queued behind the second, guards none of it.
    expect(await guard(1)).toBe(false);
    const after = await vocabulary();
    expect(after.guardMissing).toBe(true);
    expect(after.groups).not.toContain('Locked');
  });

  it('masks a guarded channel\'s programmes in a direct query that ranks them, which an unguarded one lists', async () => {
    const search = new CompanionSearch();
    await search.use(account, async () => {
      const { sessionId } = harness.sent('search.index')[0] as { sessionId: number };
      const query = (guard: LiveProtection | null) => harness.direct('search.query', {
        owner: 'companion', sessionId, query: 'alpha', limit: 8, includeCatalog: false, includeProgrammes: true, guard,
      }) as Promise<{ programmes: { indices: number[] } }>;
      const sessions = harness.workerIndex as unknown as {
        sessions: Map<string, { programmeTable: { runChannels: Uint32Array; runFirst: Uint32Array; runCounts: Uint32Array } }>;
      };
      const table = sessions.sessions.get('companion')!.programmeTable;
      const channelOf = (programme: number): number => {
        for (let run = 0; run < table.runChannels.length; run++) {
          if (programme >= table.runFirst[run] && programme < table.runFirst[run] + table.runCounts[run]) return table.runChannels[run];
        }
        return -1;
      };
      const open = await query(null);
      expect(open.programmes.indices.map(channelOf)).toContain(2);
      const guarded = await query({ allowed: [], protected: [2], lockedGroups: [], approvedPlaylists: ['l1'] });
      expect(guarded.programmes.indices.length).toBeGreaterThan(0);
      expect(guarded.programmes.indices.map(channelOf)).not.toContain(2);
    });
  });

  it('drops a guarded channel\'s programme row the worker would answer, checking each hit again', async () => {
    state.guarded = ['ch3'];
    // A worker that left the guard out.
    harness.overrides.set('search.programmes', payload => harness.direct('search.programmes', { ...(payload as object), guard: null }));
    const rows = lists(await new CompanionSearch().search('alpha', account)).programs;
    const raw = harness.replies.filter(entry => entry.task === 'search.programmes')
      .flatMap(entry => (entry.reply as { channels: number[] }).channels);
    expect(raw).toContain(2);
    expect(rows.map(row => row.title)).toEqual(['Alpha match', 'Alpha replay']);
  });

  it('searches again once on lists or rules changed while it ran, and gives up after a second change', async () => {
    let changes = 1;
    harness.overrides.set('search.query', (payload) => {
      // Once per run: its channels query.
      if (changes > 0 && !(payload as { includeCatalog: boolean }).includeCatalog) {
        changes--;
        state.guarded = [...state.guarded, `x${String(changes)}`, 'ch1'];
      }
      return harness.direct('search.query', payload);
    });
    const search = new CompanionSearch();
    // Once: the second run answers under the rules as they now stand.
    expect(lists(await search.search('alpha', account)).channels.map(row => row.key)).toEqual(['ch3']);
    changes = 2;
    state.guarded = [];
    expect(await search.search('alpha', account)).toBeNull();
  });

  it('tunes a loosely matched channel while a title list only misses categories and names none', async () => {
    harness.catalogRef('movies');
    harness.records.get('catalog-cache|a1|vod_all')!.state = { complete: false, refreshAfter: NOW + HOUR };
    const { host, run } = asker();
    const result = await run({ action: 'play', types: ['channel', 'movie', 'series'], keywords: ['Bravo'] });
    expect(host.playChannel).toHaveBeenCalledWith('ch2', 'cid:ch2');
    expect(result.done?.kind).toBe('tune');
  });

  it('lists a loosely matched channel beside a title a list missing categories found', async () => {
    state.movies = [...state.movies, movie('m4', 'Bravo Movie')];
    harness.catalogRef('movies');
    harness.records.get('catalog-cache|a1|vod_all')!.state = { complete: false, refreshAfter: NOW + HOUR };
    const { host, run } = asker();
    const result = await run({ action: 'play', types: ['channel', 'movie', 'series'], keywords: ['Bravo'] });
    expect(host.playChannel).not.toHaveBeenCalled();
    expect(host.openTitle).not.toHaveBeenCalled();
    expect(result.results?.channels.map(row => row.key)).toEqual(['ch2']);
    expect(result.results?.titles.map(row => row.id)).toEqual(['m4']);
  });

  it('tunes no channel an AI keyword only misspells, which a plain search still finds', async () => {
    const { host, run, search } = asker();
    const result = await run({ action: 'play', types: ['channel'], keywords: ['Brvo'] });
    expect(host.playChannel).not.toHaveBeenCalled();
    expect(result.results?.channels ?? []).toEqual([]);
    expect(lists(await search.search('Brvo', account)).channels.map(row => row.key)).toEqual(['ch2']);
  });

  it('finds a channel by another spelling or a translated genre word in a plain search', async () => {
    state.channels = [channel('ch1', 'Шорка', 'News'), channel('ch2', 'Delta', 'Fútbol')];
    const search = new CompanionSearch();
    expect(lists(await search.search('shorka', account)).channels.map(row => row.key)).toEqual(['ch1']);
    expect(lists(await search.search('football', account)).channels.map(row => row.key)).toEqual(['ch2']);
  });

  it('finds a title by another spelling in a plain search', async () => {
    state.movies = [movie('m1', 'Шорка')];
    state.series = [show('s1', 'Шорка Show')];
    const search = new CompanionSearch();
    expect(lists(await search.search('shorka', account)).titles.map(row => row.id)).toEqual(['m1', 's1']);
  });

  it('keeps an AI keyword to its own spelling, which a plain search widens', async () => {
    state.channels = [channel('ch1', 'Шорка', 'News')];
    state.movies = [movie('m0', 'Alpha Movie'), movie('m1', 'Шорка')];
    const { host, run } = asker();
    const result = await run({ action: 'search', types: ['channel', 'movie'], keywords: ['shorka'] });
    expect(host.playChannel).not.toHaveBeenCalled();
    expect(result.results?.channels ?? []).toEqual([]);
    // The keyword ranks no title, so the best rated stand in, in list order.
    const ranked = harness.replies.find(entry => entry.task === 'search.catalog')?.reply as { movies: VodItem[][] };
    expect(ranked.movies).toEqual([[]]);
    expect(result.results?.titles.map(row => row.id)).toEqual(['m0', 'm1']);
  });

  it('guards a channel or title a plain search found only by another spelling', async () => {
    state.channels = [channel('ch1', 'Шорка', 'News'), channel('ch2', 'Шорка Two', 'News')];
    state.movies = [movie('m1', 'Шорка'), movie('m2', 'Шорка Two')];
    state.series = [];
    state.guarded = ['ch1', 'm1'];
    const search = new CompanionSearch();
    const results = lists(await search.search('shorka', account));
    expect(results.channels.map(row => row.key)).toEqual(['ch2']);
    expect(results.titles.map(row => row.id)).toEqual(['m2']);
  });

  it('opens its session again once the retry of channels it lost is due, though a catalog list still lands', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    spies.syncAllVodStreams.mockImplementation(() => new Promise(() => undefined));
    harness.overrides.set('search.index', (payload) => {
      if (!(payload as { cachedChannels?: unknown }).cachedChannels) return harness.direct('search.index', payload);
      harness.overrides.delete('search.index');
      return { accepted: false };
    });
    const search = new CompanionSearch();
    const rank = () => search.use(account, () => search.rankChannels(['alpha'], 8));
    expect(await rank()).toBeNull();
    vi.setSystemTime(NOW + CONFIG.SEARCH.INDEX_RETRY_DELAY_MS + 1);
    expect((await rank())?.[0].map(item => item.id)).toEqual(['ch1', 'ch3']);
    warn.mockRestore();
  });

  it('masks guarded channels the page posted, with no playlist record to read them from', async () => {
    harness.channelsCached = false;
    state.guarded = ['ch3'];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const search = new CompanionSearch();
    expect(lists(await search.search('alpha', account)).channels.map(row => row.key)).toEqual(['ch1']);
    expect(channelsSent()).not.toContain(2);
    warn.mockRestore();
  });

  it('sends the worker the guarded channels the page posted once, found a frame at a time', async () => {
    harness.channelsCached = false;
    state.guarded = ['ch3'];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const search = new CompanionSearch();
    await search.search('alpha', account);
    await search.search('bravo', account);
    expect(harness.sent('search.guard')).toEqual([expect.objectContaining({ protected: [2] })]);
    expect(runInFrameSlices).toHaveBeenCalled();
    // Each request ranking channels names the list by its token alone.
    const guards = (harness.sent('search.query') as Array<{ guard: LiveProtection; catalogOnly?: boolean }>)
      .filter(payload => !payload.catalogOnly).map(payload => payload.guard);
    expect(guards.length).toBeGreaterThan(1);
    for (const guard of guards) expect(guard).toEqual(expect.objectContaining({ protected: [], exhaustive: expect.any(String) }));
    warn.mockRestore();
  });

  it('sends the guarded channels again to a worker that lost them', async () => {
    harness.channelsCached = false;
    state.guarded = ['ch3'];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const search = new CompanionSearch();
    await search.use(account, async () => {
      expect((await search.rankChannels(['alpha'], 8))?.[0].map(item => item.id)).toEqual(['ch1']);
      const { sessionId, channelsPost } = harness.sent('search.guard')[0] as { sessionId: number; channelsPost: number };
      expect(await harness.direct('search.guard', {
        owner: 'companion', sessionId, token: 'other', channelsPost, protected: [], covered: 3,
      }))
        .toBe(true);
      expect((await search.rankChannels(['alpha'], 8))?.[0].map(item => item.id)).toEqual(['ch1']);
    });
    expect(harness.sent('search.guard')).toHaveLength(2);
    warn.mockRestore();
  });

  it('tells a list of every guarded channel from rules that name none', async () => {
    harness.channelsCached = false;
    const search = new CompanionSearch();
    await search.use(account, async () => {
      const { sessionId } = harness.sent('search.index')[0] as { sessionId: number };
      const query = (guard: LiveProtection) => harness.direct('search.query', {
        owner: 'companion', sessionId, query: 'alpha', limit: 8, includeCatalog: false, guard,
      }) as Promise<{ channels: { indices: number[] } } | null>;
      expect(await harness.direct('search.guard', {
        owner: 'companion', sessionId, token: 't1', channelsPost: channelsPostOf(), protected: [], covered: 3,
      })).toBe(true);
      const none = { allowed: [], protected: [], lockedGroups: [], approvedPlaylists: [] };
      expect((await query({ ...none, exhaustive: 't1' }))?.channels.indices.length).toBeGreaterThan(0);
      // No playlist reviewed: every channel is guarded, or the worker can't tell which.
      expect((await query(none))?.channels.indices ?? []).toEqual([]);
    });
  });

  it('guards every channel past those a guarded channels\' list covers', async () => {
    harness.channelsCached = false;
    const search = new CompanionSearch();
    await search.use(account, async () => {
      const { sessionId } = harness.sent('search.index')[0] as { sessionId: number };
      expect(await harness.direct('search.guard', {
        owner: 'companion', sessionId, token: 't1', channelsPost: channelsPostOf(), protected: [], covered: 2,
      })).toBe(true);
      const found = await harness.direct('search.query', {
        owner: 'companion', sessionId, query: 'alpha', limit: 8, includeCatalog: false,
        guard: { allowed: [], protected: [], lockedGroups: [], approvedPlaylists: [], exhaustive: 't1' },
      }) as { channels: { indices: number[] } };
      expect(found.channels.indices).toEqual([0]);
    });
  });

  it('guards channels a loading playlist added in place since the guarded channels were found', async () => {
    harness.channelsCached = false;
    harness.growInPlace = true;
    state.complete = false;
    state.guarded = ['ch5'];
    state.channels = [channel('ch1', 'Alpha Sports', 'Sports'), channel('ch2', 'Bravo News', 'News')];
    const search = new CompanionSearch();
    expect(lists(await search.search('alpha', null)).channels.map(row => row.key)).toEqual(['ch1']);
    const shown = PlaylistService.channels;
    state.channels.push(channel('ch4', 'Alpha Four', 'Sports'), channel('ch5', 'Alpha Five', 'Sports'));
    expect(PlaylistService.channels).toBe(shown);
    // The list changed, so the next query posts it again.
    search.invalidate();
    const second = await search.search('alpha', null);
    expect(lists(second).channels.map(row => row.key).sort()).toEqual(['ch1', 'ch4']);
    const answered = harness.replies.filter(entry => entry.task === 'search.query')
      .flatMap(entry => (entry.reply as { channels: { indices: number[] } } | null)?.channels.indices ?? []);
    expect(answered).toContain(2);
    expect(answered).not.toContain(3);
  });

  it('answers the phone while the TV draws no frames, as behind a playing video', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    harness.channelsCached = false;
    const config = CONFIG.SEARCH as { INDEX_CHUNK_SIZE: number };
    const size = config.INDEX_CHUNK_SIZE;
    // A chunk per channel, each after the first waiting for a frame.
    config.INDEX_CHUNK_SIZE = 1;
    try {
      let answer: Awaited<ReturnType<CompanionSearch['search']>> | undefined;
      void new CompanionSearch().search('alpha', null).then((value) => { answer = value; });
      await vi.advanceTimersByTimeAsync(1000);
      expect(answer && lists(answer).channels.map(row => row.key)).toEqual(['ch1', 'ch3']);
    } finally {
      config.INDEX_CHUNK_SIZE = size;
      vi.unstubAllGlobals();
    }
  });

  it('keeps a request that began on a list replaced while the session opened from acting', async () => {
    const { host, run } = asker();
    const release = holdTask('search.index');
    const pending = run({ action: 'play', keywords: ['Alpha Sports'] });
    await vi.waitFor(() => expect(harness.sent('search.index').length).toBeGreaterThan(0));
    // The playlist reloads with a channel renamed: a new list.
    state.channels = state.channels.map(item => (item.id === 'ch2' ? { ...item, name: 'Bravo Renamed' } : item));
    release();
    expect(await pending).toEqual({ ok: false, error: 'cancelled' });
    expect(host.playChannel).not.toHaveBeenCalled();
  });

  it('acts for no phone whose account changed while it was asked whether it still waits', async () => {
    let current = account;
    const { host, ask } = asker(askHost({ account: () => current }));
    spies.llm.mockResolvedValueOnce(reply({ action: 'remind', keywords: ['Alpha'], types: ['program'] }));
    let still = (_value: boolean): void => undefined;
    let asked = 0;
    const wanted = (): Promise<boolean> => {
      asked++;
      return asked === 1 ? Promise.resolve(true) : new Promise((resolve) => { still = resolve; });
    };
    const pending = ask.ask('remind me', 'en', new AbortController().signal, wanted);
    await vi.waitFor(() => expect(asked).toBe(2));
    current = { ...account, id: 'a2' };
    still(true);
    expect(await pending).toEqual({ ok: false, error: 'cancelled' });
    expect(host.program).not.toHaveBeenCalled();
  });

  it('changes no volume after rules changed while the TV read it', async () => {
    type Status = { available: boolean; volume: number; muted: boolean };
    let read = (_status: Status): void => undefined;
    const volume = vi.fn((action: string) => (action === 'status'
      ? new Promise<Status>((resolve) => { read = resolve; })
      : Promise.resolve({ available: true, volume: 2, muted: false })));
    const { run } = asker(askHost({ volume }));
    const pending = run({ action: 'volume_up' });
    await vi.waitFor(() => expect(volume).toHaveBeenCalledWith('status'));
    state.guarded = ['m1'];
    read({ available: true, volume: 1, muted: false });
    expect(await pending).toEqual({ ok: false, error: 'cancelled' });
    expect(volume).not.toHaveBeenCalledWith('up');
  });

  it('keeps AI genres whose first title hashes collide apart, classified or not', async () => {
    genres.active = true;
    genres.byTitle = { 'show 1b8gur1': 'Talk show', 'show 1b6osdk': 'Cooking' };
    state.guide = {
      ch1: [programme('show 1b8gur1', NOW + HOUR, NOW + 2 * HOUR)],
      ch2: [programme('show 1b6osdk', NOW + HOUR, NOW + 2 * HOUR)],
    };
    const window: TimeWindow[] = [[NOW, NOW + 4 * HOUR]];
    const titles = (found: Array<{ programme: Programme }> | null) => found?.map(result => result.programme.title);
    const search = new CompanionSearch();
    await search.use(account, async () => {
      expect(titles(await search.programs(filterOf({ genres: ['Talk show'] }), window, 8))).toEqual(['show 1b8gur1']);
      expect(titles(await search.programs(filterOf({ genres: ['Cooking'] }), window, 8))).toEqual(['show 1b6osdk']);
    });
    genres.byTitle = { 'show 1b8gur1': 'Talk show' };
    const again = new CompanionSearch();
    await again.use(account, async () => {
      expect(titles(await again.programs(filterOf({ genres: ['Talk show'] }), window, 8))).toEqual(['show 1b8gur1']);
    });
  });

  it('carries which of two programmes starting together a row is', async () => {
    state.guide.ch2 = [
      programme('News first', NOW + HOUR, NOW + 2 * HOUR, 'News'),
      programme('News second', NOW + HOUR, NOW + 2 * HOUR, 'News'),
    ];
    const rows = lists(await new CompanionSearch().search('news', account)).programs;
    expect(rows.map(row => [row.title, row.ordinal])).toEqual([['News first', undefined], ['News second', 1]]);
  });
});

describe('TV Search\'s AI picks per catalog list', () => {
  it('keeps the movies the worker answers when only the series load on the page', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    spies.syncAllSeries.mockResolvedValue(null);
    spies.loadAllSeries.mockResolvedValue(state.series);
    const tv = new SearchSession({
      expansion: { alternativesFor: () => undefined, settledOn: () => false },
      indexChanged: vi.fn(), catalogSettled: vi.fn(), catalogRefreshed: async () => undefined,
      programmesRefreshed: async () => undefined, channelsRefreshed: vi.fn(), reopen: async () => undefined,
      released: vi.fn(),
    }, 'search');
    tv.prepare(account);
    await tv.start('');
    await vi.waitFor(() => expect(tv.pendingIndex).toBeNull());
    const catalog = { names: ['Drama'], movies: new Map([['Drama', ['c1']]]), series: new Map([['Drama', ['c1']]]) };
    const results = await tv.askResults(
      filterOf({ types: ['movie', 'series'], categories: ['Drama'] }),
      account, catalog, tv.session, new AbortController().signal, () => true,
    );
    expect(results?.movies.map(item => item.streamId)).toEqual(['m1', 'm3']);
    expect(results?.series.map(item => item.seriesId)).toEqual(['s1']);
    expect(spies.loadVodStreams).not.toHaveBeenCalled();
    expect(spies.loadSeries).not.toHaveBeenCalled();
    expect(harness.sent('search.catalog')).toHaveLength(1);
    tv.dispose();
    warn.mockRestore();
  });
});
