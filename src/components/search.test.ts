// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import type { PlaylistEntry, Programme } from '../types';
import type {
  SearchIndexPersistRequest,
  SearchIndexRequest,
  SearchQueryRequest,
  SearchQueryResponse,
  SearchReleaseRequest,
} from '../workers/tasks';

const {
  catalogMock,
  playlistMock,
  epgMock,
  reminderMock,
  storageMock,
  archiveMock,
  toastMock,
  workerMock,
  cacheMock,
  persistMock,
  llmMock,
  askMock,
  translateMock,
} = vi.hoisted(() => ({
  llmMock: { isReady: vi.fn((_feature?: string) => false), run: vi.fn() },
  persistMock: vi.fn(async (_candidates?: Array<{ key: string; prefix: string }>, _wanted?: () => boolean) => undefined),
  catalogMock: {
    getSearchCatalogExpiresAt: vi.fn(),
    loadVodCategories: vi.fn(async (): Promise<unknown[]> => []),
    loadSeriesCategories: vi.fn(async (): Promise<unknown[]> => []),
    loadVodStreams: vi.fn(async (_account: unknown, _id: string): Promise<unknown[]> => []),
    loadSeries: vi.fn(async (): Promise<unknown[]> => []),
    loadAllVodStreams: vi.fn(),
    loadAllSeries: vi.fn(),
    onCatalogListRefreshed: vi.fn((_listener: (key: string, changed?: boolean) => void) => (): void => undefined),
    syncAllVodStreams: vi.fn(),
    syncAllSeries: vi.fn(),
    forgetAdoptedList: vi.fn(),
    isPartialCatalogList: vi.fn((_list: object) => false),
  },
  playlistMock: {
    channels: [] as unknown[],
    complete: true,
    indexOf: vi.fn((_channel: { name: string }) => 0),
    getChannelCacheSource: vi.fn((): unknown => null),
    indicesOfKey: (_key: string): number[] => [],
    getEpgEligibleChannels(): unknown[] { return this.channels; },
  },
  epgMock: {
    loaded: true,
    guideRevision: 0,
    published: {} as Record<string, Programme[]>,
    // Publishing a guide replaces it and bumps the revision, as the service does.
    get programmes(): Record<string, Programme[]> { return this.published; },
    set programmes(programmes: Record<string, Programme[]>) {
      this.published = programmes;
      this.guideRevision++;
    },
    getProgrammes(id: string): Programme[] | null { return this.published[id] ?? null; },
    compactSchedule: () => null,
    scanProgrammes(id: string): Programme[] | null { return this.published[id] ?? null; },
    getUnshiftedProgrammes(id: string): { programmes: Programme[]; offsetMs: number } | null {
      const programmes = this.published[id];
      return programmes ? { programmes, offsetMs: 0 } : null;
    },
    findChannelId: vi.fn((channel: { id: string }) => channel.id),
    getSourceUrl: vi.fn(() => 'http://host/epg.xml'),
    programmeCacheOrigin: vi.fn((): unknown => null),
    programmeShiftMinutes: vi.fn(() => 0),
    searchGuideSources: vi.fn((): unknown => null),
    searchMatchSample: vi.fn((): [string, number] => ['', 0]),
  },
  reminderMock: { has: vi.fn(() => false), add: vi.fn(), remove: vi.fn() },
  storageMock: {
    getCatchupProgressList: vi.fn(() => [] as unknown[]),
    clearCatchupProgress: vi.fn(),
    addSearchHistory: vi.fn(),
    getShowHiddenChannels: vi.fn(() => false),
    getLlmConfig: vi.fn(() => ({ baseUrl: 'http://host/v1', model: 'm1' })),
  },
  archiveMock: {
    load: vi.fn(async () => null as Set<number> | null),
    isAvailable: vi.fn((
      channel: { catchupSource?: string }, _start?: number, _now?: number, _catchupId?: string,
    ) => !!channel.catchupSource),
  },
  toastMock: vi.fn(),
  workerMock: {
    run: vi.fn(),
    retain: vi.fn(() => vi.fn()),
    running: false,
    generation: 0,
    restart: (): void => undefined,
    terminate: (): void => undefined,
  },
  cacheMock: {
    records: new Map<string, Record<string, unknown>>(),
    refs: new WeakMap<object, unknown>(),
    discard: vi.fn(async (_key: string, _timestamp?: number): Promise<void> => undefined),
  },
  askMock: vi.fn(),
  translateMock: vi.fn(async (items: ReadonlyArray<{ title: string; description: string }>) =>
    items.map(item => ({ text: { title: `${item.title} (de)`, description: item.description } }))),
}));
vi.mock('../services/ask-search/ask-query', async importOriginal => ({
  ...await importOriginal<typeof import('../services/ask-search/ask-query')>(),
  askSearch: askMock,
}));
vi.mock('../services/epg-translation', async importOriginal => ({
  ...await importOriginal<typeof import('../services/epg-translation')>(),
  translatePrograms: translateMock,
}));
vi.mock('../services/xtream-catalog', () => catalogMock);
vi.mock('../services/playlist-service', () => ({ PlaylistService: playlistMock }));
vi.mock('../services/epg-service', () => ({ EpgService: epgMock }));
vi.mock('../services/channel-customization', async importOriginal => ({
  ...await importOriginal<typeof import('../services/channel-customization')>(),
  ChannelCustomizationService: {
    epgMappings: (): Array<[string, string]> => [],
    epgOffsets: (): Array<[string, number]> => [],
  },
}));
vi.mock('../services/reminder-service', () => ({ ReminderService: reminderMock }));
vi.mock('../services/storage-service', () => ({ StorageService: storageMock }));
vi.mock('../services/xtream-archive', () => ({ XtreamArchiveService: archiveMock }));
vi.mock('./toast', () => ({ showToast: toastMock }));
vi.mock('../services/llm/llm-service', () => ({ LlmService: llmMock }));
vi.mock('../services/search-index-store', () => ({
  persistSearchIndexes: persistMock,
  takeDeclinedIndexes: () => undefined,
}));
vi.mock('../services/idb-cache', async importOriginal => ({
  ...await importOriginal<typeof import('../services/idb-cache')>(),
  cacheRecordRef: (value: object) => cacheMock.refs.get(value) ?? null,
  discardBrokenCatalog: cacheMock.discard,
}));
vi.mock('../workers/app-worker-client', async () => {
  const { SearchWorkerIndex } = await import('../workers/search-index');
  const createIndex = () => new SearchWorkerIndex({
    read: async ref => cacheMock.records.get(`${ref.store}|${ref.key}`) ?? null,
    count: async ref => cacheMock.records.has(`${ref.store}|${ref.key}`) ? 1 : 0,
    write: async (store, value) => {
      cacheMock.records.set(`${store}|${String(value.key)}`, value);
    },
  });
  let index = createIndex();
  // A crash, or an idle termination followed by another task's start: a new, empty worker.
  workerMock.restart = () => {
    index = createIndex();
    workerMock.generation++;
    workerMock.running = true;
  };
  // The worker and its index are gone; the next task starts an empty one.
  workerMock.terminate = () => {
    index = createIndex();
    workerMock.running = false;
  };
  workerMock.run.mockImplementation(async (task: string, payload: unknown) => {
    if (!workerMock.running) workerMock.generation++;
    workerMock.running = true;
    if (task === 'search.index') return index.index(payload as SearchIndexRequest);
    if (task === 'search.query') return index.query(payload as SearchQueryRequest);
    if (task === 'search.release') return index.release(payload as SearchReleaseRequest);
    if (task === 'search.persist') return index.persist(payload as SearchIndexPersistRequest);
    if (task === 'search.programmes') return index.programmes(payload as never);
    if (task === 'search.vocabulary') return index.vocabulary(payload as never);
    if (task === 'search.channels') return index.channels(payload as never);
    if (task === 'search.catalog') return index.catalog(payload as never);
    throw new Error(`Unexpected worker task: ${task}`);
  });
  return {
    runAppWorkerTask: workerMock.run,
    retainAppWorker: workerMock.retain,
    appWorkerGeneration: () => workerMock.running ? workerMock.generation : null,
  };
});

import { Search } from './search';
import { channelKey } from '../utils/channel';
import type { Channel } from '../types';
import { SearchSession, type SearchSessionHost } from '../services/search/search-engine';
import { SearchCatalogSources } from '../services/search/search-catalog-sources';
import { CONFIG } from '../config';
import { Focus } from '../navigation/focus-scope';
import { ParentalControlService } from '../services/parental-control';
import { SEARCH_INDEX_FORMAT } from '../workers/search-source-index';
import { resetSearchExpansionForTests } from '../services/search-expansion';
import { LlmError } from '../services/llm/client';
import type { AskFilter, AskReply } from '../services/ask-search/ask-query';
import { setLocale } from '../i18n';
import { ProgramTranslation, resetProgramTranslationForTests, TRANSLATION_DWELL_MS } from './program-translation';
import { retains } from '../test/retains';
import * as artwork from '../utils/artwork';

const account: PlaylistEntry = {
  id: 'x1', name: 'X', url: 'http://host:8080', source: 'xtream', xtream: { username: 'u', password: 'p' },
};
const vod = (id: string, name: string) => ({ accountId: 'x1', streamId: id, name, poster: '', rating: '', categoryId: '1', containerExtension: 'mp4' });
const ser = (id: string, name: string) => ({ accountId: 'x1', seriesId: id, name, poster: '', rating: '', categoryId: '1' });
const chan = (name: string) => ({ id: name, name, logo: '', group: '', url: `http://host/${name}`, extras: null, playlistIds: ['x1'], catchup: '', catchupSource: '', catchupDays: 0 });
const prog = (title: string, start: number, stop: number): Programme => ({
  title,
  start: new Date(start),
  stop: new Date(stop),
  description: '',
  category: 'Drama',
  icon: '',
});

let container: HTMLElement;
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.clearAllMocks();
  workerMock.terminate();
  playlistMock.channels = [];
  playlistMock.complete = true;
  playlistMock.indexOf.mockReturnValue(0);
  playlistMock.getChannelCacheSource.mockReturnValue(null);
  playlistMock.indicesOfKey = key => playlistMock.channels
    .flatMap((channel, index) => (channelKey(channel as Channel) === key ? [index] : []));
  epgMock.programmeCacheOrigin.mockReturnValue(null);
  cacheMock.records.clear();
  epgMock.loaded = true;
  epgMock.programmes = {};
  epgMock.findChannelId.mockImplementation((channel: { id: string }) => channel.id);
  reminderMock.has.mockReturnValue(false);
  llmMock.isReady.mockReturnValue(false);
  resetSearchExpansionForTests();
  storageMock.getCatchupProgressList.mockReturnValue([]);
  archiveMock.load.mockResolvedValue(null);
  archiveMock.isAvailable.mockImplementation((channel: { catchupSource?: string }) => !!channel.catchupSource);
  catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(
    Date.now() + CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
  );
  // No synced record: the lists load on the page, as without a worker.
  catalogMock.syncAllVodStreams.mockResolvedValue(null);
  catalogMock.syncAllSeries.mockResolvedValue(null);
  container = document.createElement('div');
  document.body.appendChild(container);
});

function mkHandlers() {
  return {
    onRevealTabBar: vi.fn(),
    onReleaseTabBar: vi.fn(),
    onBack: vi.fn(),
    onPlayChannel: vi.fn(),
    onOpenMovie: vi.fn(),
    onOpenSeries: vi.fn(),
  };
}

// The view's SearchSession, whose internals some tests drive.
function engineOf(view: Search): unknown {
  return (view as unknown as { engine: unknown }).engine;
}

// Every source has reached the worker, so a query runs at once.
async function indexReady(view: Search): Promise<void> {
  await vi.waitFor(() => {
    expect((engineOf(view) as { pendingIndex: unknown }).pendingIndex).toBeNull();
  }, { timeout: 3000 });
}

function diagEvents(spy: { mock: { calls: unknown[][] } }, event: string): string[] {
  return spy.mock.calls
    .map(call => call.filter(part => typeof part === 'string').join(' '))
    .filter(line => line.includes(`event=${event} `));
}

// The catalog refresh replaced the movie list and settled.
async function refreshLanded(view: Search, name: string): Promise<void> {
  const internals = engineOf(view) as { allVod: Array<{ name: string }> };
  await vi.waitFor(() => expect(internals.allVod[0]?.name).toBe(name));
  await new Promise(resolve => setTimeout(resolve, 0));
}

function sequelPosts(): unknown[] {
  return workerMock.run.mock.calls.filter(([task, payload]) =>
    task === 'search.index'
    && (payload as SearchIndexRequest).chunk?.names?.indexOf('Alpha Sequel') === 0);
}

// Index posts whose first catalog name is the given one.
function namePosts(name: string): unknown[] {
  return workerMock.run.mock.calls.filter(([task, payload]) =>
    task === 'search.index' && (payload as SearchIndexRequest).chunk?.names?.[0] === name);
}

// Animation frames wait for release(), which runs them and lets later ones through.
function holdFrames() {
  const pending: FrameRequestCallback[] = [];
  const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    pending.push(callback);
    return pending.length;
  });
  return {
    release: () => {
      if (!vi.isMockFunction(window.requestAnimationFrame)) return;
      frame.mockRestore();
      for (const callback of pending.splice(0)) callback(performance.now());
    },
  };
}

// A worker task that waits for release() before it runs.
function holdWorkerTask(matches: (task: string, payload: SearchIndexRequest) => boolean) {
  const originalRun = workerMock.run.getMockImplementation()!;
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const hold = { held: false, release, restore: () => workerMock.run.mockImplementation(originalRun) };
  workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
    if (!hold.held && matches(task, payload)) {
      hold.held = true;
      await released;
    }
    return originalRun(task, payload);
  });
  return hold;
}

const openViews: Search[] = [];

// Every view is deactivated after its test: a live one's query timers
// would reach the shared worker during a later test.
function mkSearch(handlers: ReturnType<typeof mkHandlers>): Search {
  const view = new Search(container, handlers);
  openViews.push(view);
  return view;
}

async function openWith(opts: { vod?: unknown[]; series?: unknown[] } = {}) {
  catalogMock.loadAllVodStreams.mockResolvedValue(opts.vod ?? []);
  catalogMock.loadAllSeries.mockResolvedValue(opts.series ?? []);
  const handlers = mkHandlers();
  const view = mkSearch(handlers);
  await view.open(account);
  await indexReady(view);
  return { view, handlers };
}

afterEach(() => {
  // An active view's unfinished index build or query would run into the next test.
  for (const view of openViews.splice(0)) view.deactivate();
  // A failed assertion skips a test's own mockRestore.
  for (const method of ['log', 'warn', 'error'] as const) {
    if (vi.isMockFunction(console[method])) console[method].mockRestore();
  }
  Focus.setBase(() => null);
  Focus.uninstall();
});

describe('Search', () => {
  it('renders results-only and empty on open (no in-view query box, no hint)', async () => {
    await openWith();
    expect(container.querySelector('.search-results')).not.toBeNull();
    expect(container.querySelector('.search-input')).toBeNull(); // the box lives in the tab bar
    // The results view is only shown once a query is typed, so it renders empty.
    expect(container.querySelector('.search-results')?.textContent?.trim()).toBe('');
  });

  it('lets go of a catalog loaded on the page when it closes, and loads it again on reopen', async () => {
    playlistMock.channels = [chan('Alpha')];
    const movies = [vod('10', 'Alpha Movie'), vod('11', 'Bravo Movie')];
    const series = [ser('s1', 'Bravo Show')];
    const { view } = await openWith({ vod: movies, series });
    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha Movie');
    expect(retains(view, movies[1])).toBe(true);
    expect(retains(view, series[0])).toBe(true);

    view.deactivate();

    expect(retains(view, movies)).toBe(false);
    expect(retains(view, movies[1])).toBe(false);
    expect(retains(view, series[0])).toBe(false);
    // The worker's copy of the catalog names goes with it.
    expect(workerMock.run.mock.calls.some(([task]) => task === 'search.release')).toBe(true);

    await view.open(account);
    await indexReady(view);
    await view.setQuery('bravo');
    expect(catalogMock.loadAllVodStreams).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Bravo Movie');
    expect(container.textContent).toContain('Bravo Show');
  });

  it('starts no catalog load for a session closed before its channels were indexed', async () => {
    playlistMock.channels = [chan('Alpha')];
    const movies = [vod('10', 'Alpha Movie')];
    catalogMock.loadAllVodStreams.mockResolvedValue(movies);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const hold = holdWorkerTask((task, payload) => task === 'search.index' && payload.chunk?.source === 'channels');
    onTestFinished(() => { hold.release(); hold.restore(); });
    const view = mkSearch(mkHandlers());
    const opened = view.open(account);
    await vi.waitFor(() => expect(hold.held).toBe(true));

    view.deactivate();
    hold.release();
    await opened;
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(catalogMock.loadAllVodStreams).not.toHaveBeenCalled();
    expect(retains(view, movies)).toBe(false);
  });

  it('reloads the account catalog after it is invalidated', async () => {
    const { view } = await openWith({ vod: [vod('10', 'Old Movie')] });
    view.deactivate();
    view.invalidateCatalog();
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'New Movie')]);
    catalogMock.loadAllSeries.mockResolvedValue([]);

    await view.open(account);
    await indexReady(view);
    await view.setQuery('movie');

    expect(catalogMock.loadAllVodStreams).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('New Movie');
    expect(container.textContent).not.toContain('Old Movie');
  });

  it('keeps the ready worker index while an expired catalog is retried without content changes', async () => {
    const movies = [vod('10', 'Alpha Movie')];
    const series = [ser('20', 'Alpha Series')];
    const movieRef = { store: 'catalog-cache', key: 'x1|vod_all', timestamp: 1303 };
    const seriesRef = { store: 'catalog-cache', key: 'x1|series_all', timestamp: 1304 };
    cacheMock.refs.set(movies, movieRef);
    cacheMock.refs.set(series, seriesRef);
    cacheMock.records.set('catalog-cache|x1|vod_all', { timestamp: 1303, data: movies });
    cacheMock.records.set('catalog-cache|x1|series_all', { timestamp: 1304, data: series });
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() - 1);
    const { view } = await openWith({ vod: movies, series });
    const indexed = workerMock.run.mock.calls.filter(([task]) => task === 'search.index').length;
    const copiedMovies = movies.map(item => ({ ...item }));
    const copiedSeries = series.map(item => ({ ...item }));
    cacheMock.refs.set(copiedMovies, movieRef);
    cacheMock.refs.set(copiedSeries, seriesRef);
    catalogMock.loadAllVodStreams.mockResolvedValue(copiedMovies);
    catalogMock.loadAllSeries.mockResolvedValue(copiedSeries);
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() + 60_000);

    await view.open(account);
    await vi.waitFor(() => expect(catalogMock.loadAllVodStreams).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(catalogMock.getSearchCatalogExpiresAt).toHaveBeenCalledTimes(2));
    await view.setQuery('alpha');

    expect(workerMock.run.mock.calls.filter(([task]) => task === 'search.index')).toHaveLength(indexed);
    expect(container.textContent).toContain('Alpha Movie');
    expect(container.textContent).toContain('Alpha Series');
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as
      (key: string, changed?: boolean) => void;
    refreshed('x1|vod_all', false);
    await vi.waitFor(() => expect(catalogMock.getSearchCatalogExpiresAt).toHaveBeenCalledTimes(3));
    expect(catalogMock.loadAllVodStreams).toHaveBeenCalledTimes(2);
    expect(workerMock.run.mock.calls.filter(([task]) => task === 'search.index')).toHaveLength(indexed);
  });

  it('ignores a superseded refresh for the same account', async () => {
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() - 1);
    const { view } = await openWith({ vod: [vod('10', 'Old Movie')] });
    let finishStale: (value: unknown[]) => void = () => undefined;
    const stale = new Promise<unknown[]>(resolve => { finishStale = resolve; });
    catalogMock.loadAllVodStreams.mockReturnValueOnce(stale);

    await view.open(account);
    await vi.waitFor(() => expect(catalogMock.loadAllVodStreams).toHaveBeenCalledTimes(2));
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() + 60_000);
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'New Movie')]);
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    refreshed('x1|vod_all');
    await view.setQuery('movie');
    await vi.waitFor(() => expect(container.textContent).toContain('New Movie'));

    finishStale([vod('10', 'Old Movie')]);
    await stale;
    await new Promise(resolve => setTimeout(resolve, 0));
    await view.setQuery('movie');

    expect(container.textContent).toContain('New Movie');
    expect(container.textContent).not.toContain('Old Movie');
  });

  it('does not mark an inactive stale load fresh after a changed catalog notification', async () => {
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() - 1);
    const { view } = await openWith({ vod: [vod('10', 'Old Movie')] });
    let finishExpiry: (value: number) => void = () => undefined;
    const staleExpiry = new Promise<number>(resolve => { finishExpiry = resolve; });
    catalogMock.getSearchCatalogExpiresAt.mockReturnValueOnce(staleExpiry);

    view.deactivate();
    await view.open(account);
    await vi.waitFor(() => expect(catalogMock.getSearchCatalogExpiresAt).toHaveBeenCalledTimes(2));
    view.deactivate();
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'New Movie')]);
    const expiresAt = Date.now() + 60_000;
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(expiresAt);
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    refreshed('x1|vod_all');
    finishExpiry(expiresAt);
    await staleExpiry;
    await new Promise(resolve => setTimeout(resolve, 0));

    await view.open(account);
    await indexReady(view);
    await view.setQuery('movie');

    expect(container.textContent).toContain('New Movie');
    expect(container.textContent).not.toContain('Old Movie');
    expect(catalogMock.loadAllVodStreams).toHaveBeenCalledTimes(3);
  });

  it('reloads the account catalog after its natural TTL expires', async () => {
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() - 1);
    const { view } = await openWith({ vod: [vod('10', 'Old Movie')] });
    view.deactivate();
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'New Movie')]);
    catalogMock.loadAllSeries.mockResolvedValue([]);

    await view.open(account);
    await indexReady(view);
    await view.setQuery('movie');

    expect(catalogMock.loadAllVodStreams).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(container.textContent).toContain('New Movie'));
    expect(container.textContent).not.toContain('Old Movie');
  });

  it('rebuilds the index after the shared worker was terminated while inactive', async () => {
    const { view } = await openWith();
    view.deactivate();
    workerMock.terminate();

    await view.open(account);

    expect(workerMock.run.mock.calls.filter(
      ([task, payload]) => task === 'search.index' && (payload as SearchIndexRequest).reset,
    )).toHaveLength(2);
  });

  it('rebuilds the index when another task started a new worker while inactive', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    view.deactivate();
    workerMock.restart();

    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await view.open(account);
    await indexReady(view);
    await view.setQuery('alpha');

    expect(diagEvents(warn, 'search.worker.index.missing')).toEqual([]);
    expect(diagEvents(info, 'search.index.ready'))
      .toEqual([expect.stringContaining('mode=fallback channels=1 programmes=0 items=1')]);
    warn.mockRestore();
    info.mockRestore();
    expect(workerMock.run.mock.calls.filter(
      ([task, payload]) => task === 'search.index' && (payload as SearchIndexRequest).reset,
    )).toHaveLength(2);
    expect(container.textContent).toContain('Alpha Movie');
  });

  it('rebuilds the index when its worker crashed before Search recorded it', async () => {
    playlistMock.channels = [chan('Alpha')];
    // indexSettled logs search.index.ready before it records the worker index.
    let fired = 0;
    const crashOnReady = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      if (args.indexOf('event=search.index.ready') >= 0) {
        fired++;
        workerMock.terminate();
      }
    });
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    crashOnReady.mockRestore();
    expect(fired).toBe(1);
    view.deactivate();

    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await view.open(account);
    await indexReady(view);
    await view.setQuery('alpha');

    expect(diagEvents(warn, 'search.worker.index.missing')).toEqual([]);
    expect(diagEvents(info, 'search.index.ready'))
      .toEqual([expect.stringContaining('mode=fallback channels=1 programmes=0 items=1')]);
    warn.mockRestore();
    info.mockRestore();
    expect(container.textContent).toContain('Alpha Movie');
  });

  it('rebuilds the index when a new worker replaced its worker before Search recorded it', async () => {
    playlistMock.channels = [chan('Alpha')];
    // indexSettled logs search.index.ready before it records the worker index.
    let fired = 0;
    const restartOnReady = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      if (args.indexOf('event=search.index.ready') >= 0) {
        fired++;
        workerMock.restart();
      }
    });
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    restartOnReady.mockRestore();
    expect(fired).toBe(1);
    view.deactivate();

    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await view.open(account);
    await indexReady(view);
    await view.setQuery('alpha');

    expect(diagEvents(warn, 'search.worker.index.missing')).toEqual([]);
    expect(diagEvents(info, 'search.index.ready'))
      .toEqual([expect.stringContaining('mode=fallback channels=1 programmes=0 items=1')]);
    warn.mockRestore();
    info.mockRestore();
    expect(container.textContent).toContain('Alpha Movie');
  });

  it('does not reuse an index while the channel list is still growing in place', async () => {
    const channels = [chan('Alpha')];
    playlistMock.channels = channels;
    playlistMock.complete = false;
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });

    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    view.deactivate();
    channels.push(chan('Bravo'));
    await view.open(account);
    await indexReady(view);
    await view.setQuery('bravo');

    expect(diagEvents(info, 'search.index.ready'))
      .toEqual([expect.not.stringContaining('mode=reused')]);
    info.mockRestore();
    expect(container.textContent).toContain('Bravo');
  });

  it('appends the matches of AI alternatives after the query\'s own and says what else it searched', async () => {
    playlistMock.channels = [chan('Bravo Quix'), chan('Alpha Zorb')];
    llmMock.isReady.mockReturnValue(true);
    llmMock.run.mockResolvedValue({
      value: { alternatives: [{ text: 'quix', lang: 'l1', kind: 'translation' }] }, dropped: 0, cached: false,
    });
    const { view } = await openWith();
    await view.setQuery('zorb');
    expect(container.textContent).toContain('Alpha Zorb');
    expect(container.textContent).not.toContain('Bravo Quix');
    expect(container.querySelector('.search-expanded')).toBeNull();

    await vi.waitFor(() => expect(container.querySelector('.search-expanded')?.textContent).toContain('quix'), { timeout: 3000 });
    const text = container.querySelector('.search-results')?.textContent ?? '';
    expect(text.indexOf('Alpha Zorb')).toBeLessThan(text.indexOf('Bravo Quix'));
    expect(JSON.parse((llmMock.run.mock.calls[0][0] as { user: string }).user)).toEqual({ query: 'zorb' });

    // A new query drops the hint until its own alternatives arrive.
    await view.setQuery('alpha');
    expect(container.querySelector('.search-expanded')).toBeNull();
  });

  it('applies AI alternatives that arrive after a case or trailing-space change to the query', async () => {
    playlistMock.channels = [chan('Bravo Quix'), chan('Alpha Zorb')];
    llmMock.isReady.mockReturnValue(true);
    llmMock.run.mockResolvedValue({
      value: { alternatives: [{ text: 'quix', lang: 'l1', kind: 'translation' }] }, dropped: 0, cached: false,
    });
    const { view } = await openWith();
    await view.setQuery('zorb');
    await view.setQuery('Zorb ');
    await vi.waitFor(() => expect(container.textContent).toContain('Bravo Quix'), { timeout: 3000 });
    expect(llmMock.run).toHaveBeenCalledTimes(1);
  });

  it('keeps in place the result focused when the rerank lands, not when it started', async () => {
    playlistMock.channels = [chan('Quix TV')];
    llmMock.isReady.mockReturnValue(true);
    llmMock.run.mockResolvedValue({
      value: { alternatives: [{ text: 'quix', lang: 'l1', kind: 'translation' }] }, dropped: 0, cached: false,
    });
    const { view } = await openWith({ vod: [vod('10', 'Zorb One'), vod('11', 'Zorb Two')] });
    Focus.setBase(() => view.focusScope);
    document.documentElement.classList.add('keyboard-nav');
    await view.setQuery('zorb');
    const nav = (view as unknown as { nav: { focus(el: HTMLElement): void } }).nav;
    nav.focus(container.querySelector<HTMLElement>('.catalog-tile[data-stream-id="10"]')!);
    Focus.flush();
    const hold = holdWorkerTask((task, payload) =>
      task === 'search.query' && !!(payload as unknown as SearchQueryRequest).alternatives);
    const keep = vi.spyOn(view as unknown as { keepFocusAnchor(anchor: { key: string }): void }, 'keepFocusAnchor');
    try {
      await vi.waitFor(() => expect(hold.held).toBe(true), { timeout: 3000 });
      view.handleAction('right');
      Focus.flush();
      hold.release();
      await vi.waitFor(() => expect(container.textContent).toContain('Quix TV'));
      expect(keep).toHaveBeenCalledWith(expect.objectContaining({ key: 'v:11' }));
    } finally {
      hold.restore();
      document.documentElement.classList.remove('keyboard-nav');
    }
  });

  it('runs the settled ranking when typing settled while the first ranking still ran', async () => {
    playlistMock.channels = [chan('Шорка')];
    const { view } = await openWith();
    const hold = holdWorkerTask(task => task === 'search.query');
    try {
      const first = view.setQuery('shorka');
      await vi.waitFor(() => expect(hold.held).toBe(true));
      await new Promise(resolve => setTimeout(resolve, CONFIG.SEARCH.EXPANSION_DELAY_MS + 50));
      hold.release();
      await first;
      await vi.waitFor(() => expect(container.textContent).toContain('Шорка'), { timeout: 3000 });
      expect(workerMock.run.mock.calls.some(([task, payload]) =>
        task === 'search.query' && (payload as SearchQueryRequest).settled)).toBe(true);
    } finally {
      hold.restore();
    }
  });

  it('finds the channels a load finished while Search was open', async () => {
    const channels = [chan('Alpha')];
    playlistMock.channels = channels;
    playlistMock.complete = false;
    const { view } = await openWith({ vod: [] });
    await view.setQuery('bravo');
    expect(container.textContent).not.toContain('Bravo');

    channels.push(chan('Bravo'));
    playlistMock.complete = true;
    await view.refreshChannels();
    await indexReady(view);
    await view.setQuery('bravo');
    expect(container.textContent).toContain('Bravo');
  });

  it('keeps the results on screen while it indexes a finished load, then reruns the query', async () => {
    const channels = [chan('Alpha One')];
    playlistMock.channels = channels;
    playlistMock.complete = false;
    const { view } = await openWith({ vod: [] });
    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha One');

    channels.push(chan('Alpha Two'));
    playlistMock.complete = true;
    const refreshing = view.refreshChannels();
    expect(container.textContent).toContain('Alpha One');
    await refreshing;
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Two'));
    expect(container.textContent).toContain('Alpha One');
  });

  it('says more channels may come until a finished load has rerun the query', async () => {
    const hint = () => container.querySelector('.search-loading-more');
    const fillers = Array.from({ length: CONFIG.SEARCH.INDEX_CHUNK_SIZE }, (_, i) => chan(`Filler ${i}`));
    const channels = [chan('Alpha One'), ...fillers];
    playlistMock.channels = channels;
    playlistMock.complete = false;
    const { view } = await openWith({ vod: [] });
    view.beginChannelLoad();
    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha One');
    expect(hint()).not.toBeNull();

    const originalRun = workerMock.run.getMockImplementation()!;
    let releaseTail!: () => void;
    const tailHeld = new Promise<void>(resolve => { releaseTail = resolve; });
    let held = false;
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      const chunk = payload.chunk;
      if (task === 'search.index' && chunk?.source === 'channels' && chunk.start > 0 && !held) {
        held = true;
        await tailHeld;
      }
      return originalRun(task, payload);
    });
    try {
      channels.push(chan('Alpha Two'));
      playlistMock.complete = true;
      // The load is done but its channels are not indexed yet.
      view.refreshLocks();
      expect(hint()).not.toBeNull();
      const refreshing = view.refreshChannels();
      await vi.waitFor(() => expect(held).toBe(true));
      // A render while the full list indexes still says the results may change.
      view.refreshLocks();
      expect(hint()).not.toBeNull();
      expect(container.querySelector('[data-search-partial="true"]')).not.toBeNull();
      releaseTail();
      await refreshing;
      await vi.waitFor(() => expect(hint()).toBeNull());
      expect(container.textContent).toContain('Alpha Two');
      expect(container.querySelector('[data-search-partial="false"]')).not.toBeNull();
    } finally {
      releaseTail();
      workerMock.run.mockImplementation(originalRun);
    }
  });

  it('says a query with no match yet may still find channels while they arrive', async () => {
    const channels = [chan('Alpha')];
    playlistMock.channels = channels;
    playlistMock.complete = false;
    const { view } = await openWith({ vod: [] });
    view.beginChannelLoad();
    await view.setQuery('zulu');
    expect(container.querySelector('.search-loading-more')).not.toBeNull();
    expect(container.textContent).not.toContain('No results');

    playlistMock.complete = true;
    await view.refreshChannels();
    await vi.waitFor(() => expect(container.textContent).toContain('No results'));
    expect(container.querySelector('.search-loading-more')).toBeNull();
  });

  it('drops the loading hint when a load leaves the indexed list as it was', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ vod: [] });
    view.beginChannelLoad();
    await view.setQuery('alpha');
    expect(container.querySelector('.search-loading-more')).not.toBeNull();

    await view.refreshChannels();
    expect(container.querySelector('.search-loading-more')).toBeNull();
    expect(container.querySelector('[data-search-partial="false"]')).not.toBeNull();
  });

  it('hands focus to a match that arrives after the loading hint', async () => {
    const channels = [chan('Alpha')];
    playlistMock.channels = channels;
    playlistMock.complete = false;
    const box = document.createElement('input');
    box.className = 'tab-bar-search-input';
    document.body.appendChild(box);
    try {
      const { view, handlers } = await openWith({ vod: [] });
      handlers.onRevealTabBar.mockImplementation(() => box.focus());
      handlers.onReleaseTabBar.mockImplementation(() => box.blur());
      Focus.setBase(() => view.focusScope);
      view.beginChannelLoad();
      await view.setQuery('zulu');
      view.focusFirstResult();
      expect(handlers.onRevealTabBar).toHaveBeenCalledTimes(1);

      channels.push(chan('Zulu'));
      playlistMock.complete = true;
      await view.refreshChannels();
      await vi.waitFor(() => expect(container.textContent).toContain('Zulu'));
      await vi.waitFor(() => expect(handlers.onReleaseTabBar).toHaveBeenCalledTimes(1));
    } finally {
      box.remove();
    }
  });

  it('clears the arriving state of an empty query once a finished load is indexed', async () => {
    playlistMock.channels = [chan('Alpha')];
    playlistMock.complete = false;
    const { view } = await openWith({ vod: [] });
    view.beginChannelLoad();
    view.refreshLocks();
    expect(container.querySelector('[data-search-partial="true"]')).not.toBeNull();

    playlistMock.complete = true;
    await view.refreshChannels();
    expect(container.querySelector('[data-search-partial="false"]')).not.toBeNull();
  });

  it('skips matching the playlist until a guide is published, then searches its programs', async () => {
    playlistMock.channels = [chan('Alpha')];
    epgMock.loaded = false;
    const { view } = await openWith();
    expect(epgMock.findChannelId).not.toHaveBeenCalled();
    await view.setQuery('report');
    epgMock.programmes = { Alpha: [prog('Late Report', Date.now() + 3600000, Date.now() + 7200000)] };
    epgMock.loaded = true;
    await view.refreshPrograms();
    await vi.waitFor(() => expect(container.textContent).toContain('Late Report'));
  });

  it('shows refreshed channels and the catalog before their programs finish indexing', async () => {
    const hour = 3600000;
    playlistMock.channels = [chan('Bravo')];
    playlistMock.complete = false;
    epgMock.programmes = { Bravo: [prog('Alpha Old', Date.now() + hour, Date.now() + 2 * hour)] };
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha Old');

    const hold = holdWorkerTask((task, payload) => task === 'search.index'
      && (payload.chunk?.source === 'programmes' || !!payload.cachedProgrammes));
    playlistMock.channels = [chan('Alpha')];
    playlistMock.complete = true;
    epgMock.programmes = { Alpha: [prog('Alpha New', Date.now() + hour, Date.now() + 2 * hour)] };
    const refreshing = view.refreshChannels();
    try {
      await vi.waitFor(() => expect(hold.held).toBe(true));
      await vi.waitFor(() => expect(container.querySelector('.search-channel-tile')?.textContent).toContain('Alpha'));
      expect(container.textContent).toContain('Alpha Movie');
      expect(container.textContent).not.toContain('Alpha Old');
      expect(container.querySelector('[data-search-partial="true"]')).not.toBeNull();
    } finally {
      hold.release();
      await refreshing;
      hold.restore();
    }
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha New'));
    expect(container.querySelector('[data-search-partial="false"]')).not.toBeNull();
  });

  it('keeps the focused program through a channels-only answer during a playlist refresh', async () => {
    playlistMock.channels = [chan('Alpha')];
    playlistMock.complete = false;
    epgMock.programmes = { Alpha: [prog('Late Report', Date.now() + 3600000, Date.now() + 7200000)] };
    const { view } = await openWith();
    Focus.setBase(() => view.focusScope);
    await view.setQuery('report');
    view.focusFirstResult();
    Focus.flush();
    const focusedProgram = () => container.querySelector('.search-program-row.focused')?.getAttribute('data-key');
    const key = focusedProgram();
    expect(key).toBeTruthy();
    const hold = holdWorkerTask((task, payload) => task === 'search.index' && payload.chunk?.source === 'programmes');
    playlistMock.channels.push(chan('Report Channel'));
    playlistMock.complete = true;
    const refreshing = view.refreshChannels();
    try {
      await vi.waitFor(() => expect(hold.held).toBe(true));
      Focus.flush();
      expect(focusedProgram()).toBe(key);
    } finally {
      hold.release();
      await refreshing;
      hold.restore();
    }
    await vi.waitFor(() => expect(container.textContent).toContain('Report Channel'));
    Focus.flush();
    expect(focusedProgram()).toBe(key);
  });

  it('defers recovery for a missing worker answer until the channel refresh settles', async () => {
    playlistMock.channels = [chan('Alpha')];
    playlistMock.complete = false;
    epgMock.programmes = { Alpha: [prog('Late Report', Date.now() + 3600000, Date.now() + 7200000)] };
    const { view } = await openWith();
    const hold = holdWorkerTask((task, payload) => task === 'search.index' && payload.chunk?.source === 'programmes');
    playlistMock.channels.push(chan('Bravo'));
    playlistMock.complete = true;
    const refreshing = view.refreshChannels();
    const resets = () => workerMock.run.mock.calls.filter(
      ([task, payload]) => task === 'search.index' && (payload as SearchIndexRequest).reset,
    ).length;
    const before = resets();
    try {
      await vi.waitFor(() => expect(hold.held).toBe(true));
      workerMock.restart();
      await view.setQuery('bravo');
      expect(resets()).toBe(before);
    } finally {
      hold.release();
      await refreshing;
      hold.restore();
    }
    await vi.waitFor(() => expect(container.textContent).toContain('Bravo'));
    expect(resets()).toBe(before + 1);
  });

  it('holds a query typed while a finished load\'s channels post until they all land', async () => {
    const fillers = Array.from({ length: CONFIG.SEARCH.INDEX_CHUNK_SIZE }, (_, i) => chan(`Filler ${i}`));
    const channels = [chan('Alpha One'), ...fillers];
    playlistMock.channels = channels;
    playlistMock.complete = false;
    const { view } = await openWith({ vod: [] });
    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha One');

    const originalRun = workerMock.run.getMockImplementation()!;
    let releaseTail!: () => void;
    const tailHeld = new Promise<void>(resolve => { releaseTail = resolve; });
    let held = false;
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      const chunk = payload.chunk;
      if (task === 'search.index' && chunk?.source === 'channels' && chunk.start > 0 && !held) {
        held = true;
        await tailHeld;
      }
      return originalRun(task, payload);
    });
    try {
      channels.push(chan('Alpha Two'));
      playlistMock.complete = true;
      const refreshing = view.refreshChannels();
      await vi.waitFor(() => expect(held).toBe(true));
      const query = view.setQuery('alpha o');
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(container.textContent).not.toContain('No results');
      expect(container.querySelector('[data-search-pending="true"]')).not.toBeNull();
      expect(container.textContent).not.toContain('Alpha One');
      releaseTail();
      await refreshing;
      await query;
      await vi.waitFor(() => expect(container.textContent).toContain('Alpha One'));
    } finally {
      releaseTail();
      workerMock.run.mockImplementation(originalRun);
    }
  });

  it('posts a shared schedule once and resolves ranked results back to the right channels', async () => {
    const now = Date.now();
    playlistMock.channels = Array.from({ length: 100 }, (_, i) => chan('Item' + String(i)));
    epgMock.programmes = {
      shared: Array.from({ length: 130 }, (_, i) => ({
        ...prog('Program ' + String(i), now + i * 60000, now + (i + 1) * 60000),
        description: i === 129 ? 'needle' : '',
      })),
    };
    epgMock.findChannelId.mockImplementation(() => 'shared');
    const { view } = await openWith({ vod: [] });
    await indexReady(view);
    const chunks = workerMock.run.mock.calls.map(([, request]) => (request as SearchIndexRequest).chunk)
      .filter(chunk => chunk?.source === 'programmes');
    expect(chunks.reduce((n, chunk) => n + (chunk?.documents?.length ?? 0), 0)).toBe(130);
    await view.setQuery('needle');
    expect(container.querySelector('.search-program-title')?.textContent).toContain('Program 129');
    expect(container.querySelectorAll('[data-key^="p:"]').length).toBeGreaterThan(1);
  });

  it('shifts a guide channel once for every playlist channel sharing it in the page index', async () => {
    const later = (offset: number) => [Date.now() + offset * 3600000, Date.now() + (offset + 1) * 3600000] as const;
    playlistMock.channels = ['Alpha', 'Bravo', 'Charlie'].map(name => chan(name));
    epgMock.programmes = { shared: [prog('Late Report', ...later(1))] };
    epgMock.findChannelId.mockImplementation(() => 'shared');
    const scan = vi.spyOn(epgMock, 'scanProgrammes');
    try {
      const { view } = await openWith({ vod: [] });
      await view.setQuery('report');

      expect(scan.mock.calls.filter(([id]) => id === 'shared')).toHaveLength(1);
      expect(container.querySelectorAll('[data-key^="p:"]')).toHaveLength(3);
    } finally {
      scan.mockRestore();
    }
  });

  it('reuses the index a finished load reposted even when a guide landed during the repost', async () => {
    const later = (offset: number) => [Date.now() + offset * 3600000, Date.now() + (offset + 1) * 3600000] as const;
    const channels = [chan('Alpha')];
    playlistMock.channels = channels;
    playlistMock.complete = false;
    const { view } = await openWith({ vod: [] });
    await view.setQuery('alpha');

    channels.push(chan('Bravo'));
    playlistMock.complete = true;
    let guide: Promise<void> | null = null;
    epgMock.findChannelId.mockImplementation((channel: { id: string }) => {
      if (!guide) {
        epgMock.programmes = { Alpha: [prog('Late Report', ...later(1))] };
        guide = view.refreshPrograms();
      }
      return channel.id;
    });
    await view.refreshChannels();
    await guide;
    expect(guide).not.toBeNull();

    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    view.deactivate();
    await view.open(account);
    await view.setQuery('report');
    expect(diagEvents(info, 'search.index.ready')).toEqual([expect.stringContaining('mode=reused')]);
    info.mockRestore();
    expect(container.textContent).toContain('Late Report');
  });

  it('settles the first program index when a finished load\'s repost replaces it mid-build', async () => {
    const channels = ['Alpha', 'Bravo', 'Charlie', 'Delta'].map(name => chan(name));
    playlistMock.channels = channels;
    playlistMock.complete = false;
    catalogMock.loadAllVodStreams.mockResolvedValue([]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const view = mkSearch(mkHandlers());
    let refreshing: Promise<void> | null = null;
    // Each channel outlasts a frame's budget, so the first build spans frames.
    epgMock.findChannelId.mockImplementation((channel: { id: string }) => {
      const until = performance.now() + 8;
      while (performance.now() < until) { /* hold the slice */ }
      if (!refreshing) {
        channels.push(chan('Echo'));
        playlistMock.complete = true;
        refreshing = view.refreshChannels();
      }
      return channel.id;
    });
    await view.open(account);
    await vi.waitFor(() => expect(refreshing).not.toBeNull());
    await refreshing;
    await indexReady(view);
    await view.setQuery('echo');
    expect(container.textContent).toContain('Echo');
  });

  it('keeps the results while the catalog still indexes when a load finishes', async () => {
    const channels = [chan('Alpha One')];
    playlistMock.channels = channels;
    playlistMock.complete = false;
    let releaseVod!: (movies: unknown[]) => void;
    catalogMock.loadAllVodStreams.mockReturnValue(new Promise(resolve => { releaseVod = resolve; }));
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const view = mkSearch(mkHandlers());
    await view.open(account);
    await view.setQuery('alpha');
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha One'));
    const resets = () => workerMock.run.mock.calls.filter(
      ([task, payload]) => task === 'search.index' && (payload as SearchIndexRequest).reset,
    ).length;
    const before = resets();

    channels.push(chan('Alpha Two'));
    playlistMock.complete = true;
    const refreshing = view.refreshChannels();
    expect(container.textContent).toContain('Alpha One');
    await refreshing;
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Two'));
    expect(resets()).toBe(before);

    releaseVod([vod('10', 'Alpha Movie')]);
    await indexReady(view);
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Movie'));
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await view.open(account);
    await view.setQuery('alpha');
    expect(diagEvents(info, 'search.index.ready')).toEqual([expect.stringContaining('mode=reused')]);
    info.mockRestore();
  });

  it('does not hold a new session\'s query behind the last session\'s channel repost', async () => {
    const fillers = Array.from({ length: CONFIG.SEARCH.INDEX_CHUNK_SIZE }, (_, i) => chan(`Filler ${i}`));
    const channels = [chan('Alpha One'), ...fillers];
    playlistMock.channels = channels;
    playlistMock.complete = false;
    const { view } = await openWith({ vod: [] });
    await view.setQuery('alpha');

    channels.push(chan('Alpha Two'));
    playlistMock.complete = true;
    const hold = holdWorkerTask((task, payload) => task === 'search.index'
      && payload.chunk?.source === 'channels' && payload.chunk.start > 0);
    try {
      const refreshing = view.refreshChannels();
      await vi.waitFor(() => expect(hold.held).toBe(true));
      view.deactivate();
      hold.restore();
      await view.open(account);
      await indexReady(view);
      await view.setQuery('alpha two');
      expect(container.textContent).toContain('Alpha Two');
      hold.release();
      await refreshing;
    } finally {
      hold.release();
      hold.restore();
    }
  });

  it('recovers from a worker crash while open and reuses the rebuilt index on reopen', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    workerMock.restart();

    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await view.setQuery('alpha');
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Movie'));
    expect(diagEvents(warn, 'search.worker.index.missing')).toHaveLength(1);
    expect(diagEvents(error, 'search.worker.index.missing')).toEqual([]);

    await view.open(account);
    await view.setQuery('alpha');

    expect(diagEvents(info, 'search.index.ready'))
      .toEqual([expect.stringContaining('mode=reused channels=1 programmes=0 items=1')]);
    expect(diagEvents(warn, 'search.worker.index.missing')).toHaveLength(1);
    error.mockRestore();
    warn.mockRestore();
    info.mockRestore();
    expect(container.textContent).toContain('Alpha Movie');
  });

  it('does not reuse an index a catalog refresh completed during a crash rebuild', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    workerMock.restart();
    const originalRun = workerMock.run.getMockImplementation()!;
    let releaseChannels!: () => void;
    const channelsHeld = new Promise<void>(resolve => { releaseChannels = resolve; });
    let held = false;
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      if (task === 'search.index' && payload.chunk?.source === 'channels' && !held) {
        held = true;
        await channelsHeld;
      }
      return originalRun(task, payload);
    });
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // The query finds the new worker empty and rebuilds; its channels post stalls.
      const query = view.setQuery('alpha');
      await vi.waitFor(() => expect(held).toBe(true));
      catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'Alpha Sequel')]);
      const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
      refreshed('x1|vod_all');
      // The refresh lands mid-rebuild; it must not call the index ready.
      await refreshLanded(view, 'Alpha Sequel');
      expect(sequelPosts()).toEqual([]);
      expect(diagEvents(info, 'search.worker.index.ready')).toEqual([]);

      view.deactivate();
      await view.open(account);
      expect(diagEvents(info, 'search.index.ready')).toEqual([]);
      releaseChannels();
      await query;
      await indexReady(view);
      await view.setQuery('alpha');
      expect(container.textContent).not.toContain('Search failed.');
    } finally {
      releaseChannels();
      info.mockRestore();
      warn.mockRestore();
      workerMock.run.mockImplementation(originalRun);
    }

    expect(container.querySelector('.catalog-tile[data-channel-index="0"]')?.textContent)
      .toContain('Alpha');
    expect(container.textContent).toContain('Alpha Sequel');
    expect(container.textContent).not.toContain('Alpha Movie');
  });

  it('keeps a catalog refresh that lands during a crash rebuild', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    workerMock.restart();
    const originalRun = workerMock.run.getMockImplementation()!;
    let releaseChannels!: () => void;
    const channelsHeld = new Promise<void>(resolve => { releaseChannels = resolve; });
    let held = false;
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      if (task === 'search.index' && payload.chunk?.source === 'channels' && !held) {
        held = true;
        await channelsHeld;
      }
      return originalRun(task, payload);
    });
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const query = view.setQuery('alpha');
      await vi.waitFor(() => expect(held).toBe(true));
      catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'Alpha Sequel')]);
      const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
      refreshed('x1|vod_all');
      await refreshLanded(view, 'Alpha Sequel');
      // The rebuild resumes after the refresh replaced the catalog.
      releaseChannels();
      await query;
      await view.setQuery('alpha');
      expect(container.textContent).toContain('Alpha Sequel');
      expect(container.textContent).not.toContain('Alpha Movie');

      info.mockClear();
      await view.open(account);
      await view.setQuery('alpha');
      expect(diagEvents(info, 'search.index.ready'))
        .toEqual([expect.stringContaining('mode=reused')]);
    } finally {
      releaseChannels();
      info.mockRestore();
      workerMock.run.mockImplementation(originalRun);
    }

    expect(container.textContent).toContain('Alpha Sequel');
    expect(container.textContent).not.toContain('Alpha Movie');
  });

  it('maps results onto a catalog refresh that replaced a crash rebuild post', async () => {
    playlistMock.channels = [chan('Alpha')];
    // Two chunks, so the rebuild's movie post spans a frame.
    const fillers = Array.from({ length: CONFIG.SEARCH.INDEX_CHUNK_SIZE }, (_, i) => vod(`f${i}`, `Filler ${i}`));
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie'), ...fillers] });
    workerMock.restart();
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'Alpha Sequel')]);
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    const originalRun = workerMock.run.getMockImplementation()!;
    let fired = false;
    workerMock.run.mockImplementation((task: string, payload: SearchIndexRequest) => {
      if (task === 'search.index' && payload.chunk?.names?.[0] === 'Alpha Movie' && !fired) {
        fired = true;
        refreshed('x1|vod_all');
      }
      return originalRun(task, payload);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await view.setQuery('alpha');
      expect(fired).toBe(true);
      await view.setQuery('alpha');
    } finally {
      workerMock.run.mockImplementation(originalRun);
    }

    expect(container.textContent).toContain('Alpha Sequel');
    expect(container.textContent).not.toContain('Alpha Movie');
  });

  it('completes a crash rebuild that a catalog refresh post crossing its reset fails under', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    // Two chunks, so the refresh's movie post spans a frame.
    const fillers = Array.from({ length: CONFIG.SEARCH.INDEX_CHUNK_SIZE }, (_, i) => vod(`f${i}`, `Filler ${i}`));
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'Alpha Sequel'), ...fillers]);
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    const originalRun = workerMock.run.getMockImplementation()!;
    let query: Promise<void> | null = null;
    let secondChunkSent!: () => void;
    const secondChunk = new Promise<void>(resolve => { secondChunkSent = resolve; });
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      if (task === 'search.index' && payload.chunk?.source === 'movies' && payload.chunk.start > 0) {
        secondChunkSent();
      }
      // The rebuild is busy with channels while the refresh's second chunk goes out.
      if (query && task === 'search.index' && payload.chunk?.source === 'channels') await secondChunk;
      const result = originalRun(task, payload);
      if (!query && task === 'search.index' && payload.chunk?.names?.[0] === 'Alpha Sequel') {
        // The worker crashes after the refresh's first chunk; a query rebuilds
        // it before the second goes out, so the new worker drops that chunk.
        workerMock.restart();
        query = view.setQuery('alpha');
      }
      return result;
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      refreshed('x1|vod_all');
      await vi.waitFor(() => expect(query).not.toBeNull());
      await query;
      expect(diagEvents(warn, 'search.index.lost')).toEqual([expect.stringContaining('source=catalog')]);
      expect(container.textContent).not.toContain('Search failed.');
      const resets = workerMock.run.mock.calls.filter(
        ([task, payload]) => task === 'search.index' && (payload as SearchIndexRequest).reset,
      ).length;
      await view.setQuery('alpha');
      expect(workerMock.run.mock.calls.filter(
        ([task, payload]) => task === 'search.index' && (payload as SearchIndexRequest).reset,
      )).toHaveLength(resets);
    } finally {
      workerMock.run.mockImplementation(originalRun);
    }

    expect(container.textContent).not.toContain('Search failed.');
    expect(container.textContent).toContain('Alpha Sequel');
    expect(container.textContent).not.toContain('Alpha Movie');
  });

  it('posts the programmes an EPG refresh replaced during a crash rebuild', async () => {
    const later = (offset: number) => [Date.now() + offset * 3600000, Date.now() + (offset + 1) * 3600000] as const;
    playlistMock.channels = [chan('Alpha')];
    epgMock.programmes = { Alpha: [prog('Old Report', ...later(1))] };
    const { view } = await openWith();
    workerMock.restart();
    const hold = holdWorkerTask((task, payload) => task === 'search.index' && payload.chunk?.source === 'channels');
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // The query finds the new worker empty and rebuilds; its channels post stalls.
      const query = view.setQuery('report');
      await vi.waitFor(() => expect(hold.held).toBe(true));
      epgMock.programmes = { Alpha: [prog('New Show', ...later(1)), prog('Late Report', ...later(2))] };
      const refresh = view.refreshPrograms();
      await vi.waitFor(() => expect(workerMock.run.mock.calls.some(([task, payload]) => task === 'search.index'
        && JSON.stringify((payload as SearchIndexRequest).chunk?.documents ?? []).includes('Late Report')))
        .toBe(true));
      hold.release();
      await Promise.all([query, refresh]);
      await view.setQuery('report');
      expect(container.querySelector('.search-program-row')?.textContent).toContain('Late Report');

      info.mockClear();
      view.deactivate();
      await view.open(account);
      await view.setQuery('report');
      expect(diagEvents(info, 'search.index.ready')).toEqual([expect.stringContaining('mode=reused')]);
    } finally {
      hold.release();
      hold.restore();
    }

    const rows = Array.from(container.querySelectorAll('.search-program-row'), row => row.textContent);
    expect(rows).toEqual([expect.stringContaining('Late Report')]);
  });

  it('rebuilds the program index for a guide published while closed', async () => {
    const later = (offset: number) => [Date.now() + offset * 3600000, Date.now() + (offset + 1) * 3600000] as const;
    playlistMock.channels = [chan('Alpha')];
    epgMock.programmes = { Alpha: [prog('Old Report', ...later(1))] };
    const { view } = await openWith();
    view.deactivate();
    epgMock.programmes = { Alpha: [prog('New Report', ...later(1))] };

    await view.open(account);
    await indexReady(view);
    await view.setQuery('report');

    expect(container.textContent).toContain('New Report');
    expect(container.textContent).not.toContain('Old Report');
  });

  it('spaces program rows further apart at a larger text size', async () => {
    const later = (offset: number) => [Date.now() + offset * 3600000, Date.now() + (offset + 1) * 3600000] as const;
    playlistMock.channels = [chan('Alpha')];
    epgMock.programmes = { Alpha: [prog('Report 1', ...later(1)), prog('Report 2', ...later(2))] };
    const root = document.documentElement;
    onTestFinished(() => {
      delete root.dataset.textSize;
      root.style.removeProperty('--font-scale');
    });
    const { view } = await openWith();
    const step = () => {
      const cell = container.querySelector<HTMLElement>('[data-search-section="programmes"][data-search-index="1"]');
      return parseFloat(cell!.style.top);
    };
    await view.setQuery('report');
    const normal = step();

    root.dataset.textSize = '150';
    root.style.setProperty('--font-scale', '1.5');
    (view as unknown as { render(): void }).render();

    expect(step()).toBeGreaterThan(normal * 1.3);
  });

  it('posts the channels a playlist change replaced during a crash rebuild', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith();
    workerMock.restart();
    const hold = holdWorkerTask((task, payload) => task === 'search.index' && payload.chunk?.source === 'channels');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const query = view.setQuery('alpha');
      await vi.waitFor(() => expect(hold.held).toBe(true));
      playlistMock.channels = [chan('Bravo'), chan('Alpha')];
      hold.release();
      await query;
      await view.setQuery('alpha');
    } finally {
      hold.release();
      hold.restore();
    }

    expect(container.textContent).toContain('Alpha');
    expect(container.textContent).not.toContain('Bravo');
  });

  it('keeps an older catalog refresh from replacing a crash rebuild post', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    workerMock.restart();
    const channels = holdWorkerTask((task, payload) => task === 'search.index' && payload.chunk?.source === 'channels');
    const older = [vod('20', 'Alpha Old')];
    const newer = [vod('31', 'Bravo Other'), vod('30', 'Alpha Sequel')];
    // Had the older copy been indexed, it would go through the cache, whose
    // round trip would land its fallback post after the rebuild's own.
    cacheMock.refs.set(older, { store: 'catalog-cache', key: 'x1|vod_all', timestamp: 5 });
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let cache: ReturnType<typeof holdWorkerTask> | null = null;
    try {
      const query = view.setQuery('alpha');
      await vi.waitFor(() => expect(channels.held).toBe(true));
      cache = holdWorkerTask((task, payload) => task === 'search.index' && !!payload.cachedMovies);
      catalogMock.loadAllVodStreams.mockResolvedValue(older);
      refreshed('x1|vod_all');
      await refreshLanded(view, 'Alpha Old');
      catalogMock.loadAllVodStreams.mockResolvedValue(newer);
      refreshed('x1|vod_all');
      await refreshLanded(view, 'Bravo Other');
      channels.release();
      await query;
      await new Promise(resolve => setTimeout(resolve, 0));
      await view.setQuery('alpha');
      // Refreshes that land mid-rebuild leave their lists to it; neither copy goes out on its own.
      expect(cache.held).toBe(false);
      expect(workerMock.run.mock.calls.filter(([task, payload]) => task === 'search.index'
        && (payload as SearchIndexRequest).chunk?.names?.indexOf('Alpha Sequel') === 1)).toHaveLength(1);
    } finally {
      channels.release();
      cache?.release();
      cache?.restore();
      channels.restore();
    }

    expect(container.textContent).toContain('Alpha Sequel');
    expect(container.textContent).not.toContain('Alpha Old');
    expect(container.textContent).not.toContain('Bravo Other');
  });

  it('reposts a source whose crash rebuild post another post replaced', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie'), vod('11', 'Bravo Movie')] });
    workerMock.restart();
    const internals = engineOf(view) as {
      workerSession: number;
      postSource(sessionId: number, source: string, total: number, documentAt: (index: number) => string): Promise<boolean>;
    };
    const older = ['Bravo Old', 'Alpha Old'];
    const originalRun = workerMock.run.getMockImplementation()!;
    let replaced: Promise<boolean> | null = null;
    workerMock.run.mockImplementation((task: string, payload: SearchIndexRequest) => {
      const result = originalRun(task, payload);
      // No public writer posts a source mid-rebuild, so this stands in for one
      // that bypassed the rebuild and posts an older list right behind its movies.
      if (!replaced && task === 'search.index' && payload.chunk?.names?.[0] === 'Alpha Movie') {
        replaced = internals.postSource(internals.workerSession, 'movies', older.length, index => older[index]);
      }
      return result;
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await view.setQuery('alpha');
      expect(replaced).not.toBeNull();
      await replaced;
      await view.setQuery('alpha');
    } finally {
      workerMock.run.mockImplementation(originalRun);
    }

    expect(container.textContent).toContain('Alpha Movie');
    expect(container.textContent).not.toContain('Bravo Movie');
  });

  it('maps results onto a crash rebuild post that replaced an older catalog refresh', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    // Two chunks, so the first refresh's post waits a frame between them.
    const fillers = Array.from({ length: CONFIG.SEARCH.INDEX_CHUNK_SIZE }, (_, i) => vod(`f${i}`, `Filler ${i}`));
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    const internals = engineOf(view) as { sourcePosts: Record<string, unknown> };
    const frames = holdFrames();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let reset: ReturnType<typeof holdWorkerTask> | null = null;
    try {
      catalogMock.loadAllVodStreams.mockResolvedValue([vod('20', 'Alpha Old'), ...fillers]);
      refreshed('x1|vod_all');
      await vi.waitFor(() => expect(namePosts('Alpha Old')).toHaveLength(1));
      const older = internals.sourcePosts.movies;
      // The worker crashes; a query rebuilds it while a second refresh lands.
      workerMock.restart();
      reset = holdWorkerTask((task, payload) => task === 'search.index' && !!payload.reset);
      const query = view.setQuery('alpha');
      await vi.waitFor(() => expect(reset!.held).toBe(true));
      catalogMock.loadAllVodStreams.mockResolvedValue([vod('31', 'Bravo Other'), vod('30', 'Alpha Sequel')]);
      refreshed('x1|vod_all');
      await refreshLanded(view, 'Bravo Other');
      reset.release();
      await vi.waitFor(() => expect(internals.sourcePosts.movies).not.toBe(older));
      frames.release();
      await query;
      await new Promise(resolve => setTimeout(resolve, 0));
      await view.setQuery('alpha');
    } finally {
      frames.release();
      reset?.release();
      reset?.restore();
    }

    expect(namePosts('Bravo Other')).toHaveLength(1);
    expect(container.textContent).toContain('Alpha Sequel');
    expect(container.textContent).not.toContain('Filler');
  });

  it('maps results onto the later of two overlapping catalog refreshes', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    // Two chunks, so the first refresh's post waits a frame between them.
    const fillers = Array.from({ length: CONFIG.SEARCH.INDEX_CHUNK_SIZE }, (_, i) => vod(`f${i}`, `Filler ${i}`));
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    const internals = engineOf(view) as { sourcePosts: Record<string, unknown> };
    const frames = holdFrames();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      catalogMock.loadAllVodStreams.mockResolvedValue([vod('20', 'Alpha Old'), ...fillers]);
      refreshed('x1|vod_all');
      await vi.waitFor(() => expect(namePosts('Alpha Old')).toHaveLength(1));
      const older = internals.sourcePosts.movies;
      catalogMock.loadAllVodStreams.mockResolvedValue([vod('31', 'Bravo Other'), vod('30', 'Alpha Sequel')]);
      refreshed('x1|vod_all');
      await vi.waitFor(() => expect(internals.sourcePosts.movies).not.toBe(older));
      frames.release();
      await vi.waitFor(() => expect(namePosts('Bravo Other')).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 0));
      await view.setQuery('alpha');
    } finally {
      frames.release();
    }

    expect(container.textContent).toContain('Alpha Sequel');
    expect(container.textContent).not.toContain('Filler');
  });

  it('keeps the later series list when an older overlapping refresh resumes after it', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')], series: [ser('s1', 'Alpha Show')] });
    const fillers = Array.from({ length: CONFIG.SEARCH.INDEX_CHUNK_SIZE }, (_, i) => vod(`f${i}`, `Filler ${i}`));
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    const internals = engineOf(view) as {
      sourcePosts: Record<string, unknown>;
      indexedSeries: unknown;
      allSeries: unknown;
    };
    const frames = holdFrames();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      catalogMock.loadAllVodStreams.mockResolvedValue([vod('20', 'Alpha Old'), ...fillers]);
      catalogMock.loadAllSeries.mockResolvedValue([ser('s2', 'Alpha Old Show')]);
      refreshed('x1|vod_all');
      await vi.waitFor(() => expect(namePosts('Alpha Old')).toHaveLength(1));
      const older = internals.sourcePosts.movies;
      catalogMock.loadAllVodStreams.mockResolvedValue([vod('31', 'Bravo Other'), vod('30', 'Alpha Sequel')]);
      catalogMock.loadAllSeries.mockResolvedValue([ser('s3', 'Alpha New Show')]);
      refreshed('x1|vod_all');
      await vi.waitFor(() => expect(internals.sourcePosts.movies).not.toBe(older));
      frames.release();
      await vi.waitFor(() => expect(namePosts('Alpha New Show')).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 0));
      await new Promise(resolve => setTimeout(resolve, 0));
      await view.setQuery('alpha');
    } finally {
      frames.release();
    }

    expect(internals.indexedSeries).toBe(internals.allSeries);
    expect(container.textContent).toContain('Alpha New Show');
    expect(container.textContent).not.toContain('Alpha Old Show');
    view.deactivate();
    await view.open(account);
    await indexReady(view);
    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha New Show');
    expect(container.textContent).not.toContain('Alpha Old Show');
    // The superseded refresh never posts its older series list.
    expect(namePosts('Alpha Old Show')).toHaveLength(0);
  });

  it('rebuilds on reopen when a later refresh failed to post the series list a ready mark claimed', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')], series: [ser('s1', 'Alpha Show')] });
    const fillers = Array.from({ length: CONFIG.SEARCH.INDEX_CHUNK_SIZE }, (_, i) => vod(`f${i}`, `Filler ${i}`));
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    const internals = engineOf(view) as { sourcePosts: Record<string, unknown> };
    const originalRun = workerMock.run.getMockImplementation()!;
    let rejectSeries!: () => void;
    const seriesRejected = new Promise<void>(resolve => { rejectSeries = resolve; });
    let seriesHeld = false;
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      if (!seriesHeld && task === 'search.index' && payload.chunk?.names?.[0] === 'Alpha New Show') {
        seriesHeld = true;
        await seriesRejected;
        return { accepted: false };
      }
      return originalRun(task, payload);
    });
    const frames = holdFrames();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      catalogMock.loadAllVodStreams.mockResolvedValue([vod('20', 'Alpha Old'), ...fillers]);
      catalogMock.loadAllSeries.mockResolvedValue([ser('s2', 'Alpha Old Show')]);
      refreshed('x1|vod_all');
      await vi.waitFor(() => expect(namePosts('Alpha Old')).toHaveLength(1));
      const older = internals.sourcePosts.movies;
      catalogMock.loadAllVodStreams.mockResolvedValue([vod('31', 'Bravo Other'), vod('30', 'Alpha Sequel')]);
      catalogMock.loadAllSeries.mockResolvedValue([ser('s3', 'Alpha New Show')]);
      refreshed('x1|vod_all');
      await vi.waitFor(() => expect(internals.sourcePosts.movies).not.toBe(older));
      frames.release();
      // The older refresh settles and marks the index ready while the newer series post is out.
      await vi.waitFor(() => expect(seriesHeld).toBe(true));
      await new Promise(resolve => setTimeout(resolve, 0));
      view.deactivate();
      rejectSeries();
      await new Promise(resolve => setTimeout(resolve, 0));
      workerMock.run.mockImplementation(originalRun);
      const resets = workerMock.run.mock.calls.filter(
        ([task, payload]) => task === 'search.index' && (payload as SearchIndexRequest).reset,
      ).length;
      await view.open(account);
      await indexReady(view);
      await view.setQuery('alpha');
      expect(workerMock.run.mock.calls.filter(
        ([task, payload]) => task === 'search.index' && (payload as SearchIndexRequest).reset,
      )).toHaveLength(resets + 1);
    } finally {
      frames.release();
      rejectSeries();
      workerMock.run.mockImplementation(originalRun);
    }

    expect(container.textContent).toContain('Alpha New Show');
    expect(container.textContent).not.toContain('Alpha Show');
  });

  it('does not fall back to posting an older series list after a later refresh loaded from cache', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ series: [ser('s1', 'Alpha Show')] });
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    const internals = engineOf(view) as { allSeries: Array<{ name: string }> };
    const olderSeries = [ser('s2', 'Alpha Old Show')];
    const newerSeries = [ser('s3', 'Alpha New Show')];
    // The older record is gone from IndexedDB, so its cached load falls back to a post.
    cacheMock.refs.set(olderSeries, { store: 'catalog-cache', key: 'x1|series_old', timestamp: 1 });
    cacheMock.refs.set(newerSeries, { store: 'catalog-cache', key: 'x1|series_new', timestamp: 2 });
    cacheMock.records.set('catalog-cache|x1|series_new', { timestamp: 2, data: newerSeries });
    const held = holdWorkerTask((task, payload) => task === 'search.index'
      && payload.cachedSeries?.record.key === 'x1|series_old');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      catalogMock.loadAllSeries.mockResolvedValue(olderSeries);
      refreshed('x1|series_all');
      await vi.waitFor(() => expect(held.held).toBe(true));
      catalogMock.loadAllSeries.mockResolvedValue(newerSeries);
      refreshed('x1|series_all');
      await vi.waitFor(() => expect(internals.allSeries).toBe(newerSeries));
      await vi.waitFor(() => expect(workerMock.run.mock.calls.some(([task, payload]) => task === 'search.index'
        && (payload as SearchIndexRequest).cachedSeries?.record.key === 'x1|series_new')).toBe(true));
      await new Promise(resolve => setTimeout(resolve, 0));
      held.release();
      await new Promise(resolve => setTimeout(resolve, 0));
      await new Promise(resolve => setTimeout(resolve, 0));
      await view.setQuery('alpha');
    } finally {
      held.release();
      held.restore();
    }

    expect(container.textContent).toContain('Alpha New Show');
    expect(container.textContent).not.toContain('Alpha Old Show');
    expect(namePosts('Alpha Old Show')).toHaveLength(0);
  });

  it('does not reuse an index a crash rebuild finished after the guide refreshed while closed', async () => {
    const later = (offset: number) => [Date.now() + offset * 3600000, Date.now() + (offset + 1) * 3600000] as const;
    playlistMock.channels = [chan('Alpha')];
    epgMock.programmes = { Alpha: [prog('Old Report', ...later(1))] };
    const { view } = await openWith();
    workerMock.restart();
    const hold = holdWorkerTask((task, payload) => task === 'search.index' && payload.chunk?.source === 'channels');
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // The query finds the new worker empty and rebuilds; its channels post stalls.
      const query = view.setQuery('report');
      await vi.waitFor(() => expect(hold.held).toBe(true));
      view.deactivate();
      epgMock.programmes = { Alpha: [prog('New Report', ...later(1))] };
      await view.refreshPrograms();
      hold.release();
      await query;
      // Closed, the rebuild posts nothing more, so it marks no index ready.
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(diagEvents(info, 'search.worker.index.ready')).toEqual([]);

      info.mockClear();
      await view.open(account);
      await indexReady(view);
      await view.setQuery('report');
      expect(diagEvents(info, 'search.index.ready')).toEqual([expect.not.stringContaining('mode=reused')]);
    } finally {
      hold.release();
      hold.restore();
    }

    const rows = Array.from(container.querySelectorAll('.search-program-row'), row => row.textContent);
    expect(rows).toEqual([expect.stringContaining('New Report')]);
  });

  it('does not reuse an index whose channels were replaced before it settled while closed', async () => {
    playlistMock.channels = [chan('Alpha')];
    let finishVod!: (items: unknown[]) => void;
    catalogMock.loadAllVodStreams.mockReturnValue(new Promise((resolve) => { finishVod = resolve; }));
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const view = mkSearch(mkHandlers());
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    // Channels and programmes reach the worker; the catalog is still loading.
    await view.open(account);
    view.deactivate();
    playlistMock.channels = [chan('Bravo')];
    // The closed session caches the catalog but posts none of it, and notes
    // the catalog it left unindexed as no failure.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    finishVod([]);
    await vi.waitFor(() => expect(diagEvents(info, 'search.index.lost'))
      .toEqual([expect.stringMatching(/source=catalog reason=closed/)]));
    expect(diagEvents(warn, 'search.index.lost')).toEqual([]);

    info.mockClear();
    await view.open(account);
    await indexReady(view);
    await view.setQuery('bravo');
    expect(diagEvents(info, 'search.index.ready')).toEqual([expect.not.stringContaining('mode=reused')]);
    expect(container.textContent).toContain('Bravo');
  });

  it('rebuilds the index when playlist data changes while inactive', async () => {
    const { view } = await openWith();
    view.deactivate();
    playlistMock.channels = [chan('Bravo')];

    await view.open(account);
    await view.setQuery('bravo');

    expect(workerMock.run.mock.calls.filter(
      ([task, payload]) => task === 'search.index' && (payload as SearchIndexRequest).reset,
    )).toHaveLength(2);
    expect(container.textContent).toContain('Bravo');
  });

  it('renders Channels / Movies / Series result rails when the query is set', async () => {
    playlistMock.channels = [chan('Channel One')];
    const { view } = await openWith({ vod: [vod('10', 'Movie One')], series: [ser('s1', 'Series One')] });
    await view.setQuery('one');
    expect(container.querySelector('.catalog-tile[data-channel-index="0"]')?.textContent).toContain('Channel One');
    expect(container.querySelector('.catalog-tile[data-stream-id="10"]')?.textContent).toContain('Movie One');
    expect(container.querySelector('.catalog-tile[data-series-id="s1"]')?.textContent).toContain('Series One');
  });

  it('uses thumbnails for movie and series results but leaves channel logos alone', async () => {
    const poster = 'http://host/p.jpg';
    const thumb = 'http://host/t.jpg';
    const resize = vi.spyOn(artwork, 'posterThumbnailUrl').mockReturnValue(thumb);
    onTestFinished(() => { resize.mockRestore(); });
    playlistMock.channels = [{ ...chan('Channel One'), logo: poster }];
    const { view } = await openWith({
      vod: [{ ...vod('10', 'Movie One'), poster }],
      series: [{ ...ser('s1', 'Series One'), poster }],
    });
    await view.setQuery('one');
    const src = (key: string) => container.querySelector(`[${key}] img.catalog-poster`)?.getAttribute('src');
    expect(src('data-channel-index')).toBe(poster);
    expect(src('data-stream-id')).toBe(thumb);
    expect(src('data-series-id')).toBe(thumb);
  });

  it('caps each group at its first results and asks for no more at the rail end', async () => {
    const many = Array.from({ length: 2_000 }, (_, i) => vod(String(i), `Movie ${i}`));
    const { view } = await openWith({ vod: many });
    Focus.setBase(() => view.focusScope);
    await view.setQuery('movie');
    const spacer = () => container.querySelector<HTMLElement>(
      '[data-search-virtual="movies"] .search-virtual-rail-spacer',
    );
    expect(spacer()?.style.width).toBe(`${String(CONFIG.SEARCH.RESULTS * 240)}px`);
    expect(container.querySelectorAll('.catalog-tile[data-stream-id]').length).toBeLessThan(30);

    const start = vi.spyOn(view as unknown as { startQuery(generation: number): Promise<void> }, 'startQuery');
    const rail = container.querySelector<HTMLElement>('[data-search-virtual="movies"]')!;
    rail.scrollLeft = CONFIG.SEARCH.RESULTS * 240;
    rail.dispatchEvent(new Event('scroll', { bubbles: true }));
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const last = container.querySelector<HTMLElement>(
      `[data-search-section="movies"][data-search-index="${String(CONFIG.SEARCH.RESULTS - 1)}"] [data-focusable]`,
    )!;
    (view as unknown as { nav: { focus(el: HTMLElement): void } }).nav.focus(last);
    Focus.flush();
    view.handleAction('right');
    Focus.flush();
    expect(start).not.toHaveBeenCalled();
    expect(spacer()?.style.width).toBe(`${String(CONFIG.SEARCH.RESULTS * 240)}px`);
    expect(container.querySelector('.focused')?.getAttribute('data-key'))
      .toBe(`v:${String(CONFIG.SEARCH.RESULTS - 1)}`);
  });

  it('re-renders a scrolled virtual rail only when its window changes', async () => {
    const many = Array.from({ length: 400 }, (_, i) => vod(String(i), `Movie ${i}`));
    const { view } = await openWith({ vod: many });
    await view.setQuery('movie');
    const rail = container.querySelector<HTMLElement>('[data-search-virtual="movies"]')!;
    const render = vi.spyOn(view as unknown as { render(): void }, 'render');
    const scrollTo = async (left: number): Promise<void> => {
      rail.scrollLeft = left;
      rail.dispatchEvent(new Event('scroll', { bubbles: true }));
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    };
    // An edge scroll moves a few pixels a frame; the same cells stay.
    for (const left of [10, 20, 30]) await scrollTo(left);
    expect(render).not.toHaveBeenCalled();
    await scrollTo(240 * 20);
    expect(render).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-search-index="20"]')).not.toBeNull();
  });

  it('does not open a focused result the rail scrolled out of its window', async () => {
    const many = Array.from({ length: 400 }, (_, i) => vod(String(i), `Movie ${i}`));
    const { view, handlers } = await openWith({ vod: many });
    Focus.setBase(() => view.focusScope);
    await view.setQuery('movie');
    view.focusFirstResult();
    Focus.flush();
    const first = container.querySelector<HTMLElement>('.catalog-tile[data-key="v:0"]')!;
    expect(first.classList.contains('focused')).toBe(true);

    const rail = container.querySelector<HTMLElement>('[data-search-virtual="movies"]')!;
    rail.scrollLeft = 24_000;
    rail.dispatchEvent(new Event('scroll', { bubbles: true }));
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    Focus.flush();
    expect(first.isConnected).toBe(false);
    expect(container.querySelector('.focused')).toBeNull();

    view.handleAction('select');
    expect(handlers.onOpenMovie).not.toHaveBeenCalled();
  });

  it('publishes only the newest query scheduled in one frame', async () => {
    playlistMock.channels = [chan('Alpha'), chan('Bravo')];
    const { view } = await openWith();
    view.scheduleQuery('alpha');
    view.scheduleQuery('bravo');
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(container.textContent).toContain('Bravo');
    expect(container.textContent).not.toContain('Alpha');
  });

  it('discards a slower response from an older query', async () => {
    playlistMock.channels = [chan('Alpha'), chan('Bravo')];
    const { view } = await openWith();
    const originalRun = workerMock.run.getMockImplementation()!;
    let resolveAlpha!: (value: unknown) => void;
    workerMock.run.mockImplementation((task: string, payload: SearchQueryRequest) => {
      if (task === 'search.query' && payload.query === 'alpha') {
        return new Promise(resolve => { resolveAlpha = resolve; });
      }
      return originalRun(task, payload);
    });

    const alpha = view.setQuery('alpha');
    await view.setQuery('bravo');
    resolveAlpha({
      channels: { indices: [0] },
      programmes: { indices: [] },
      movies: { indices: [] },
      series: { indices: [] },
    });
    await alpha;

    expect(container.textContent).toContain('Bravo');
    expect(container.textContent).not.toContain('Alpha');
    workerMock.run.mockImplementation(originalRun);
  });

  it('rebuilds worker indexes after a query failure', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith();
    const originalRun = workerMock.run.getMockImplementation()!;
    let failed = false;
    workerMock.run.mockImplementation((task: string, payload: SearchQueryRequest) => {
      if (task === 'search.query' && !failed) {
        failed = true;
        return Promise.reject(new Error('worker restarted'));
      }
      return originalRun(task, payload);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await view.setQuery('alpha');

    expect(container.textContent).toContain('Alpha');
    expect(diagEvents(info, 'search.worker.recovery.completed'))
      .toEqual([expect.stringMatching(/reason=query_failed elapsedMs=\d+$/)]);
    info.mockRestore();
    expect(workerMock.run).toHaveBeenCalledWith(
      'search.index',
      expect.objectContaining({ reset: true }),
    );
    workerMock.run.mockImplementation(originalRun);
  });

  it('does not rebuild the index for a session dropped under a failing query', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith();
    const internals = engineOf(view) as { workerSession: number };
    const originalRun = workerMock.run.getMockImplementation()!;
    let fail!: () => void;
    const failing = new Promise<void>(resolve => { fail = resolve; });
    let held = false;
    workerMock.run.mockImplementation(async (task: string, payload: SearchQueryRequest) => {
      if (task === 'search.query' && !held) {
        held = true;
        await failing;
        throw new Error('App worker failed');
      }
      return originalRun(task, payload);
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const resets = (session: number) => workerMock.run.mock.calls.filter(([task, payload]) =>
      task === 'search.index'
      && (payload as SearchIndexRequest).reset
      && (payload as SearchIndexRequest).sessionId === session);
    try {
      const stale = view.setQuery('alpha');
      await vi.waitFor(() => expect(held).toBe(true));
      const staleSession = internals.workerSession;
      // Settings drop the catalog under the live view; no query has started since.
      view.invalidateCatalog();
      const staleResets = resets(staleSession).length;
      fail();
      await stale;
      // Its reset would wipe whatever index the worker holds for a newer session.
      expect(resets(staleSession)).toHaveLength(staleResets);
      expect(diagEvents(error, 'search.worker.query.failed')).toEqual([]);

      await view.setQuery('alpha');
      expect(resets(internals.workerSession)).toHaveLength(1);
      expect(diagEvents(error, 'search.worker.recovery.failed')).toEqual([]);
    } finally {
      fail();
      workerMock.run.mockImplementation(originalRun);
    }

    expect(container.textContent).toContain('Alpha');
  });

  it.each([
    ['completes', true],
    ['fails', false],
  ])('drops a query superseded while the rebuild of its missing index %s', async (_outcome, rebuilt) => {
    const alpha = chan('Alpha');
    const bravo = chan('Bravo');
    playlistMock.channels = [alpha, bravo];
    vi.mocked(playlistMock.indexOf).mockImplementation(
      ((channel: unknown) => playlistMock.channels.indexOf(channel)) as () => number,
    );
    const { view } = await openWith();
    // The new worker is empty, so the query finds no index and rebuilds it.
    workerMock.restart();
    const originalRun = workerMock.run.getMockImplementation()!;
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let held = false;
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      if (task === 'search.index' && payload.reset && !held) {
        held = true;
        await released;
        if (!rebuilt) return { accepted: false };
      }
      return originalRun(task, payload);
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failures = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const internals = view as unknown as { render: () => void };
    const render = internals.render.bind(view);
    const rendered: string[] = [];
    try {
      const stale = view.setQuery('alpha');
      await vi.waitFor(() => expect(held).toBe(true));
      internals.render = () => {
        render();
        rendered.push(container.textContent ?? '');
      };
      const current = view.setQuery('bravo');
      release();
      await Promise.all([stale, current]);

      expect(diagEvents(warn, 'search.worker.index.missing')).toHaveLength(1);
      expect(diagEvents(failures, 'search.worker.recovery.failed')).toEqual(rebuilt ? [] : [
        expect.stringContaining('reason=missing stage=rebuild outcome=rejected'),
      ]);
      expect(rendered.filter(text => text.includes('Alpha'))).toEqual([]);
    } finally {
      release();
      Reflect.deleteProperty(view, 'render');
      workerMock.run.mockImplementation(originalRun);
    }

    expect(container.textContent).toContain(rebuilt ? 'Bravo' : 'Search failed. Try again.');
    expect(container.textContent).not.toContain('Alpha');
  });

  it('shows a retry hint instead of ranking locally or showing stale results after recovery fails', async () => {
    playlistMock.channels = [chan('Alpha'), chan('Bravo')];
    const { view } = await openWith();
    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha');
    workerMock.restart();
    const originalRun = workerMock.run.getMockImplementation()!;
    workerMock.run.mockImplementation(async () => { throw new Error('App worker failed'); });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await view.setQuery('bravo');
      expect(container.querySelector('.search-empty')?.textContent).toBe('Search failed. Try again.');
      expect(container.querySelector('.search-channel-tile')).toBeNull();
      expect(container.querySelector('.search-view')?.getAttribute('data-search-pending')).toBe('false');
      await view.setQuery('');
      expect(container.textContent).not.toContain('Search failed.');
    } finally {
      workerMock.run.mockImplementation(originalRun);
    }
  });

  it('drops stale results for the same query and backs off when the rebuilt worker has no answer', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith();
    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha');
    playlistMock.channels = [chan('Bravo')];
    const run = workerMock.run.getMockImplementation()!;
    onTestFinished(() => { workerMock.run.mockImplementation(run); });
    workerMock.run.mockImplementation(async (task: string, payload: unknown) =>
      task === 'search.query' ? null : run(task, payload));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await view.setQuery('alpha');
    expect(container.querySelector('.search-channel-tile')).toBeNull();
    expect(container.textContent).toContain('Search failed. Try again.');
    const resets = () => workerMock.run.mock.calls.filter(([task, payload]) =>
      task === 'search.index' && (payload as SearchIndexRequest).reset).length;
    const count = resets();
    await view.setQuery('bravo');
    expect(resets()).toBe(count);
    expect(diagEvents(error, 'search.worker.recovery.failed')).toEqual([
      expect.stringContaining('reason=missing stage=query outcome=no_response retryMs=5000'),
    ]);
  });

  it('shows failure without rebuilding until the retry delay passes', async () => {
    const alpha = chan('Alpha');
    playlistMock.channels = [alpha];
    const { view } = await openWith();
    // The new worker is empty and fails every rebuild.
    workerMock.restart();
    const originalRun = workerMock.run.getMockImplementation()!;
    let failing = true;
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      if (failing && task === 'search.index' && payload.reset) throw new Error('App worker failed');
      return originalRun(task, payload);
    });
    const resets = () => workerMock.run.mock.calls.filter(
      ([task, payload]) => task === 'search.index' && (payload as SearchIndexRequest).reset,
    ).length;
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      await view.setQuery('alpha');
      const firstResets = resets();
      expect(diagEvents(error, 'search.worker.recovery.failed')).toEqual([
        expect.stringMatching(/scope=unified session=\d+ reason=missing stage=rebuild outcome=error retryMs=5000$/),
      ]);
      expect(container.textContent).toContain('Search failed. Try again.');

      await view.setQuery('alph');
      vi.advanceTimersByTime(CONFIG.SEARCH.INDEX_RETRY_DELAY_MS - 1);
      await view.setQuery('alp');
      expect(resets()).toBe(firstResets);
      expect(container.textContent).toContain('Search failed. Try again.');

      // The worker still fails once the delay passes: one more rebuild, not logged again.
      vi.advanceTimersByTime(1);
      await view.setQuery('al');
      expect(resets()).toBe(firstResets + 1);
      expect(diagEvents(error, 'search.worker.recovery.failed')).toHaveLength(1);
      expect(container.textContent).toContain('Search failed. Try again.');

      // Enter retries without making the viewer edit the query.
      failing = false;
      vi.advanceTimersByTime(CONFIG.SEARCH.INDEX_RETRY_DELAY_MS);
      view.focusFirstResult();
      await vi.waitFor(() => expect(container.textContent).toContain('Alpha'));
      expect(resets()).toBe(firstResets + 2);
      expect(diagEvents(info, 'search.worker.recovery.completed')).toHaveLength(1);
      expect(container.textContent).not.toContain('Search failed.');
      expect(container.textContent).toContain('Alpha');

      // A later failure starts a new streak, logged again and not delayed by the old one.
      workerMock.restart();
      failing = true;
      await view.setQuery('alph');
      expect(resets()).toBe(firstResets + 3);
      expect(diagEvents(error, 'search.worker.recovery.failed')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      workerMock.run.mockImplementation(originalRun);
    }
  });

  it('rebuilds at once on a new worker that replaced the one a rebuild failed on', async () => {
    const alpha = chan('Alpha');
    playlistMock.channels = [alpha];
    const { view } = await openWith();
    workerMock.restart();
    const originalRun = workerMock.run.getMockImplementation()!;
    let failing = true;
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      if (failing && task === 'search.index' && payload.reset) throw new Error('App worker failed');
      return originalRun(task, payload);
    });
    const resets = () => workerMock.run.mock.calls.filter(
      ([task, payload]) => task === 'search.index' && (payload as SearchIndexRequest).reset,
    ).length;
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      await view.setQuery('alpha');
      const firstResets = resets();
      // The failing worker crashed; another task started a new one.
      failing = false;
      workerMock.restart();
      await view.setQuery('alph');
      expect(resets()).toBe(firstResets + 1);
      expect(diagEvents(info, 'search.worker.recovery.completed')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      workerMock.run.mockImplementation(originalRun);
    }
    expect(container.textContent).toContain('Alpha');
  });

  it('plays a channel result on select via its playlist index', async () => {
    playlistMock.channels = [chan('Channel One')];
    playlistMock.indexOf.mockReturnValue(7);
    const { view, handlers } = await openWith();
    await view.setQuery('one');
    const tile = container.querySelector('.catalog-tile[data-channel-index="7"]') as HTMLElement;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onPlayChannel).toHaveBeenCalledWith(7);
  });

  it('routes a movie result to onOpenMovie and a series result to onOpenSeries', async () => {
    const { view, handlers } = await openWith({ vod: [vod('10', 'Movie One')], series: [ser('s1', 'Series One')] });
    await view.setQuery('one');
    const movie = container.querySelector('.catalog-tile[data-stream-id="10"]') as HTMLElement;
    movie.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onOpenMovie).toHaveBeenCalledWith(account, expect.objectContaining({ streamId: '10' }));

    const series = container.querySelector('.catalog-tile[data-series-id="s1"]') as HTMLElement;
    series.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onOpenSeries).toHaveBeenCalledWith(account, expect.objectContaining({ seriesId: 's1' }));
  });

  it('shows channel results while the catalog loads, never No results', async () => {
    playlistMock.channels = [chan('Alpha')];
    let finishVod!: (items: unknown[]) => void;
    catalogMock.loadAllVodStreams.mockReturnValue(new Promise((resolve) => { finishVod = resolve; }));
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const view = mkSearch(mkHandlers());
    await view.open(account, 'alpha');
    await new Promise((resolve) => setTimeout(resolve, 50));

    const searchView = container.querySelector('.search-view')!;
    expect(container.querySelector('.catalog-tile[data-channel-index="0"]')).not.toBeNull();
    expect(container.querySelector('.search-loading-more')?.textContent).toBe('Loading…');
    expect(searchView.getAttribute('data-search-partial')).toBe('true');
    expect(workerMock.run.mock.calls.some(([task, payload]) => task === 'search.query'
      && !(payload as { includeCatalog: boolean }).includeCatalog)).toBe(true);
    // Nothing matched yet, but the catalog may still: no verdict.
    await view.setQuery('zzz');
    expect(container.textContent).toContain('Preparing search…');
    expect(container.textContent).not.toContain('No results');

    view.scheduleQuery('alpha');
    finishVod([vod('10', 'Alpha Movie')]);
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Movie'));
    expect(container.textContent).not.toContain('Preparing search…');
    expect(container.querySelector('.search-loading-more')).toBeNull();
    expect(container.querySelector('.search-view')!.getAttribute('data-search-partial')).toBe('false');
    expect(container.querySelector('.catalog-tile[data-channel-index="0"]')).not.toBeNull();
    const [ready] = diagEvents(info, 'search.index.ready');
    expect(ready).toMatch(/mode=fallback channels=1 programmes=0 items=1 persisted=0 built=0 posted=2/);
    expect(Number(ready.match(/hintMs=(\d+)/)?.[1])).toBeGreaterThanOrEqual(40);
    info.mockRestore();
  });

  it('focuses a channel result before the catalog loads and keeps it after', async () => {
    playlistMock.channels = [chan('Alpha')];
    let finishVod!: (items: unknown[]) => void;
    catalogMock.loadAllVodStreams.mockReturnValue(new Promise((resolve) => { finishVod = resolve; }));
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const box = document.createElement('input');
    box.className = 'tab-bar-search-input';
    document.body.appendChild(box);
    const handlers = mkHandlers();
    handlers.onRevealTabBar.mockImplementation(() => box.focus());
    handlers.onReleaseTabBar.mockImplementation(() => box.blur());
    const view = mkSearch(handlers);
    Focus.setBase(() => view.focusScope);
    await view.open(account, 'alpha');
    await new Promise((resolve) => setTimeout(resolve, 50));
    view.focusFirstResult();
    Focus.flush();
    const channel = (): Element | null => container.querySelector('.catalog-tile[data-channel-index="0"]');
    expect(channel()?.classList.contains('focused')).toBe(true);

    finishVod([vod('10', 'Alpha Two')]);
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Two'));
    Focus.flush();
    expect(channel()?.classList.contains('focused')).toBe(true);
    expect(handlers.onRevealTabBar).not.toHaveBeenCalled();
    box.remove();
  });

  it.each(['same', 'edited', 'replaced'])('handles a channel reply overtaken by a fuller query: %s', async change => {
    playlistMock.channels = [chan('Alpha')];
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('10', 'Alpha Movie')]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const run = workerMock.run.getMockImplementation()!;
    let releaseFirst!: () => void;
    let releaseRest!: () => void;
    const first = new Promise<void>(resolve => { releaseFirst = resolve; });
    const rest = new Promise<void>(resolve => { releaseRest = resolve; });
    let queries = 0;
    workerMock.run.mockImplementation(async (task: string, payload: unknown) => {
      const answer = await run(task, payload);
      if (task === 'search.query' && (payload as SearchQueryRequest).query === 'alpha') {
        await (++queries === 1 ? first : rest);
      }
      return answer;
    });
    const view = mkSearch(mkHandlers());
    void view.open(account, 'alpha');
    try {
      await indexReady(view);
      expect(queries).toBeGreaterThan(1);
      if (change === 'edited') await view.setQuery('bravo');
      if (change === 'replaced') playlistMock.channels = [chan('Charlie')];
      releaseFirst();
      await new Promise(resolve => setTimeout(resolve, 0));
      if (change !== 'same') {
        expect(container.querySelector('[data-channel-index]')).toBeNull();
        return;
      }
      expect(container.querySelector('[data-channel-index="0"]')).not.toBeNull();
      expect(container.querySelector('[data-search-partial="true"]')).not.toBeNull();
      expect(container.textContent).not.toContain('Alpha Movie');
      releaseRest();
      await vi.waitFor(() => expect(container.textContent).toContain('Alpha Movie'));
      expect(container.querySelector('[data-search-partial="false"]')).not.toBeNull();
    } finally {
      releaseRest();
      releaseFirst();
      workerMock.run.mockImplementation(run);
    }
  });

  it('answers with channels while programs index, and loads the catalog after them', async () => {
    const hour = 3600000;
    playlistMock.channels = [chan('Alpha')];
    epgMock.programmes = { Alpha: [prog('Alpha Report', Date.now() + hour, Date.now() + 2 * hour)] };
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('10', 'Alpha Movie')]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const programmes = holdWorkerTask((task, payload) => task === 'search.index'
      && (payload.chunk?.source === 'programmes' || !!payload.cachedProgrammes));
    const view = mkSearch(mkHandlers());
    void view.open(account, 'alpha');

    await vi.waitFor(() => expect(container.querySelector('.catalog-tile[data-channel-index="0"]')).not.toBeNull());
    expect(container.querySelector('.search-view')!.getAttribute('data-search-partial')).toBe('true');
    expect(workerMock.run.mock.calls.some(([task, payload]) => task === 'search.query'
      && (payload as { includeProgrammes?: boolean }).includeProgrammes === false)).toBe(true);
    // A landing catalog would stall the program index, so it waits.
    expect(catalogMock.loadAllVodStreams).not.toHaveBeenCalled();

    programmes.release();
    await indexReady(view);
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Movie'));
    expect(container.textContent).toContain('Alpha Report');
    expect(container.querySelector('.search-view')!.getAttribute('data-search-partial')).toBe('false');
    programmes.restore();
  });

  it('keeps channel answers when the program index fails while the catalog loads', async () => {
    const hour = 3600000;
    playlistMock.channels = [chan('Alpha')];
    epgMock.programmes = { Alpha: [prog('Alpha Report', Date.now() + hour, Date.now() + 2 * hour)] };
    let finishVod!: (items: unknown[]) => void;
    catalogMock.loadAllVodStreams.mockReturnValue(new Promise((resolve) => { finishVod = resolve; }));
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const originalRun = workerMock.run.getMockImplementation()!;
    let queriesAfterLoss = -1;
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      if (queriesAfterLoss < 0 && task === 'search.index'
        && (payload.chunk?.source === 'programmes' || !!payload.cachedProgrammes)) {
        queriesAfterLoss = 0;
        return { accepted: false };
      }
      if (task === 'search.query' && queriesAfterLoss >= 0) queriesAfterLoss++;
      return originalRun(task, payload);
    });
    const view = mkSearch(mkHandlers());
    void view.open(account, 'alpha');

    await vi.waitFor(() => expect(catalogMock.loadAllVodStreams).toHaveBeenCalled());
    await vi.waitFor(() => expect(queriesAfterLoss).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.querySelector('.catalog-tile[data-channel-index="0"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Preparing search…');
    expect(container.textContent).not.toContain('Alpha Report');
    // A rejected build may have left part of its programs in the worker.
    const queries = workerMock.run.mock.calls.filter(([task]) => task === 'search.query');
    expect((queries[queries.length - 1][1] as { includeProgrammes?: boolean }).includeProgrammes).toBe(false);

    finishVod([vod('10', 'Alpha Movie')]);
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Movie'));
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Report'));
    warn.mockRestore();
    error.mockRestore();
  });

  it('settles a partial handoff whose full query a keystroke superseded', async () => {
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() - 1);
    playlistMock.channels = [chan('Alpha')];
    let finishVod!: (items: unknown[]) => void;
    catalogMock.loadAllVodStreams.mockReturnValue(new Promise((resolve) => { finishVod = resolve; }));
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const box = document.createElement('input');
    box.className = 'tab-bar-search-input';
    document.body.appendChild(box);
    const handlers = mkHandlers();
    handlers.onRevealTabBar.mockImplementation(() => box.focus());
    handlers.onReleaseTabBar.mockImplementation(() => box.blur());
    const view = mkSearch(handlers);
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    Focus.setBase(() => view.focusScope);
    await view.open(account, 'alpha');
    await vi.waitFor(() => expect(container.querySelector('.catalog-tile[data-channel-index="0"]')).not.toBeNull());

    const full = holdWorkerTask(task => task === 'search.query');
    finishVod([]);
    await vi.waitFor(() => expect(full.held).toBe(true));
    await view.setQuery('alp');
    full.release();
    await indexReady(view);
    await vi.waitFor(() => expect(container.querySelector('.catalog-tile[data-channel-index="0"]')).not.toBeNull());
    full.restore();

    // Nothing matches and nothing still loads: the handoff ends in the box,
    // so a later refresh that matches does not pull the remote into the results.
    await view.setQuery('zzz');
    view.focusFirstResult();
    expect(handlers.onRevealTabBar).toHaveBeenCalledTimes(1);
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() + 60000);
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'Zzz Movie')]);
    refreshed('x1|vod_all');
    await vi.waitFor(() => expect(container.textContent).toContain('Zzz Movie'));
    expect(handlers.onReleaseTabBar).not.toHaveBeenCalled();
    box.remove();
  });

  it('marks the index ready when the catalog fails to load', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    playlistMock.channels = [chan('Alpha')];
    catalogMock.loadAllVodStreams.mockRejectedValue(new Error('offline'));
    catalogMock.loadAllSeries.mockRejectedValue(new Error('offline'));
    const view = mkSearch(mkHandlers());
    await view.open(account, 'alpha');

    await vi.waitFor(() => expect(container.querySelector('.catalog-tile[data-channel-index="0"]')).not.toBeNull());
    expect(container.textContent).not.toContain('Preparing search…');
    error.mockRestore();
  });

  it('posts a source the worker cannot read in frame-sized chunks', async () => {
    const total = CONFIG.SEARCH.INDEX_CHUNK_SIZE * 2 + 5;
    playlistMock.channels = Array.from({ length: total }, (_, i) => chan(`Channel ${i}`));
    const view = mkSearch(mkHandlers());
    await view.open(null);
    await indexReady(view);

    const chunks = workerMock.run.mock.calls
      .map(([, payload]) => (payload as SearchIndexRequest).chunk)
      .filter(chunk => chunk?.source === 'channels');
    expect(chunks.map(chunk => [chunk!.start, chunk!.documents!.length, chunk!.total])).toEqual([
      [0, CONFIG.SEARCH.INDEX_CHUNK_SIZE, total],
      [CONFIG.SEARCH.INDEX_CHUNK_SIZE, CONFIG.SEARCH.INDEX_CHUNK_SIZE, total],
      [CONFIG.SEARCH.INDEX_CHUNK_SIZE * 2, 5, total],
    ]);
    await view.setQuery(`channel ${total - 1}`);
    expect(container.querySelector('[data-channel-index]')).not.toBeNull();
  });

  it('re-indexes a stale catalog once its background refresh lands', async () => {
    const view = mkSearch(mkHandlers());
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() - 1);
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('10', 'Old Movie')]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    await view.open(account, 'movie');
    await vi.waitFor(() => expect(container.textContent).toContain('Old Movie'));

    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() + 60000);
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'New Movie')]);
    refreshed('x1|vod_all');

    await vi.waitFor(() => expect(container.textContent).toContain('New Movie'));
    expect(container.textContent).not.toContain('Old Movie');
  });

  it('rebuilds the index when a background catalog refresh fails to reach the worker', async () => {
    const view = mkSearch(mkHandlers());
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() - 1);
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('10', 'Old Movie')]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    await view.open(account, 'movie');
    await vi.waitFor(() => expect(container.textContent).toContain('Old Movie'));

    const run = workerMock.run.getMockImplementation()!;
    onTestFinished(() => { workerMock.run.mockImplementation(run); });
    let rejected = false;
    workerMock.run.mockImplementation(async (task: string, payload: unknown) => {
      if (!rejected && (payload as SearchIndexRequest).chunk?.source === 'movies') {
        rejected = true;
        return { accepted: false };
      }
      return run(task, payload);
    });
    try {
      catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() + 60000);
      catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'New Movie')]);
      refreshed('x1|vod_all');

      await vi.waitFor(() => expect(container.textContent).toContain('New Movie'));
      expect(rejected).toBe(true);
    } finally {
      workerMock.run.mockImplementation(run);
    }
  });

  it('maps a query answered mid-refresh onto the catalog the worker ranked', async () => {
    const handlers = mkHandlers();
    const view = mkSearch(handlers);
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() - 1);
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('10', 'Alpha Movie')]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    await view.open(account);
    await indexReady(view);

    let expire: (value: number) => void = () => undefined;
    catalogMock.getSearchCatalogExpiresAt.mockReturnValue(new Promise(resolve => { expire = resolve; }));
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'Bravo Movie'), vod('10', 'Alpha Movie')]);
    const asked = catalogMock.getSearchCatalogExpiresAt.mock.calls.length;
    refreshed('x1|vod_all');
    await vi.waitFor(() => expect(catalogMock.getSearchCatalogExpiresAt.mock.calls.length).toBe(asked + 1));

    // The page holds the new list; the worker still ranks the old one.
    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha Movie');
    expect(container.textContent).not.toContain('Bravo Movie');
    const tile = container.querySelector('.catalog-tile[data-stream-id]') as HTMLElement;
    expect(tile.dataset.streamId).toBe('10');
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onOpenMovie).toHaveBeenCalledWith(account, expect.objectContaining({ streamId: '10' }));

    expire(Date.now() + 60000);
    await vi.waitFor(() => expect(catalogMock.loadAllVodStreams).toHaveBeenCalledTimes(2));
    await view.setQuery('movie');
    await vi.waitFor(() => expect(container.textContent).toContain('Bravo Movie'));
    expect(container.querySelectorAll('.catalog-tile[data-stream-id]')).toHaveLength(2);
  });

  it('logs each source a rejected channel post leaves incomplete', async () => {
    playlistMock.channels = [chan('Alpha')];
    const run = workerMock.run.getMockImplementation()!;
    onTestFinished(() => { workerMock.run.mockImplementation(run); });
    let rejected = false;
    workerMock.run.mockImplementation(async (task: string, payload: unknown) => {
      if (!rejected && (payload as SearchIndexRequest).chunk?.source === 'channels') {
        rejected = true;
        return { accepted: false };
      }
      return run(task, payload);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const view = mkSearch(mkHandlers());
      await view.open(null);
      await indexReady(view);
      expect(diagEvents(warn, 'search.index.lost')).toEqual([
        expect.stringMatching(/source=channels reason=rejected$/),
        expect.stringMatching(/source=programmes reason=rejected$/),
      ]);
    } finally {
      warn.mockRestore();
      workerMock.run.mockImplementation(run);
    }
  });

  it('runs one rebuild of a lost index for queries typed while it runs', async () => {
    playlistMock.channels = [chan('Alpha')];
    epgMock.programmes = { Alpha: [prog('Evening Report', Date.now() + 3600000, Date.now() + 7200000)] };
    const run = workerMock.run.getMockImplementation()!;
    onTestFinished(() => { workerMock.run.mockImplementation(run); });
    let rejected = false;
    const held: Array<() => void> = [];
    let resets = 0;
    workerMock.run.mockImplementation(async (task: string, payload: unknown) => {
      const request = payload as SearchIndexRequest;
      if (!rejected && request.chunk?.source === 'programmes') {
        rejected = true;
        return { accepted: false };
      }
      if (rejected && request.reset) {
        resets++;
        await new Promise<void>(resolve => held.push(resolve));
      }
      return run(task, payload);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const view = mkSearch(mkHandlers());
      await view.open(null, 'report');
      await vi.waitFor(() => expect(held).toHaveLength(1));
      void view.setQuery('evening');
      void view.setQuery('evening report');
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(resets).toBe(1);
      expect((engineOf(view) as { workerIndexReady: boolean }).workerIndexReady).toBe(false);

      held.splice(0).forEach(release => release());
      await vi.waitFor(() => expect(container.querySelector('.search-program-row')?.textContent)
        .toContain('Evening Report'));
      expect(resets).toBe(1);
      expect((engineOf(view) as { workerIndexReady: boolean }).workerIndexReady).toBe(true);
      await view.setQuery('alpha');
      expect(container.textContent).toContain('Alpha');
      expect(resets).toBe(1);
    } finally {
      held.splice(0).forEach(release => release());
      warn.mockRestore();
      workerMock.run.mockImplementation(run);
    }
  });

  it('runs one recovery when a program refresh settles the last pending source', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith();
    await view.setQuery('report');
    const internals = engineOf(view) as { pendingSources: unknown; workerIndexLost: boolean };
    internals.pendingSources = { channels: false, programmes: true, catalog: false };
    internals.workerIndexLost = true;
    epgMock.programmes = { Alpha: [prog('Late Report', Date.now() + 3600000, Date.now() + 7200000)] };
    workerMock.run.mockClear();

    await view.refreshPrograms();
    await vi.waitFor(() => expect(container.querySelector('.search-program-row')?.textContent)
      .toContain('Late Report'));
    await new Promise(resolve => setTimeout(resolve, 50));
    const calls = workerMock.run.mock.calls;
    expect(calls.filter(([task, payload]) => task === 'search.index'
      && (payload as SearchIndexRequest).reset)).toHaveLength(1);
    expect(calls.filter(([task]) => task === 'search.query')).toHaveLength(1);
  });

  it('focuses a result that appears only once the catalog loads', async () => {
    let finishVod!: (items: unknown[]) => void;
    catalogMock.loadAllVodStreams.mockReturnValue(new Promise((resolve) => { finishVod = resolve; }));
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const box = document.createElement('input');
    box.className = 'tab-bar-search-input';
    document.body.appendChild(box);
    const handlers = mkHandlers();
    handlers.onRevealTabBar.mockImplementation(() => box.focus());
    handlers.onReleaseTabBar.mockImplementation(() => box.blur());
    const view = mkSearch(handlers);
    Focus.setBase(() => view.focusScope);
    const opening = view.open(account);
    view.scheduleQuery('movie');
    view.focusFirstResult();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(container.querySelector('.catalog-tile')).toBeNull();
    // The remote waits in the box rather than on nothing.
    expect(document.activeElement).toBe(box);

    finishVod([vod('10', 'Movie One')]);
    await opening;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(handlers.onReleaseTabBar).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.catalog-tile[data-stream-id="10"]')?.classList.contains('focused')).toBe(true);
    box.remove();
  });

  it('leaves the remote where it went while the catalog loaded', async () => {
    let finishVod!: (items: unknown[]) => void;
    catalogMock.loadAllVodStreams.mockReturnValue(new Promise((resolve) => { finishVod = resolve; }));
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const box = document.createElement('input');
    box.className = 'tab-bar-search-input';
    document.body.appendChild(box);
    const handlers = mkHandlers();
    handlers.onRevealTabBar.mockImplementation(() => box.focus());
    const view = mkSearch(handlers);
    Focus.setBase(() => view.focusScope);
    const opening = view.open(account);
    view.scheduleQuery('movie');
    view.focusFirstResult();
    await new Promise((resolve) => setTimeout(resolve, 50));
    box.blur();

    finishVod([vod('10', 'Movie One')]);
    await opening;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(handlers.onRevealTabBar).toHaveBeenCalledTimes(1);
    expect(handlers.onReleaseTabBar).not.toHaveBeenCalled();
    expect(container.querySelector('.catalog-tile.focused')).toBeNull();
    box.remove();
  });

  it('hands focus back to the search box when the query matches nothing', async () => {
    const { view, handlers } = await openWith({ vod: [vod('10', 'Movie One')] });
    await view.setQuery('zzz');
    view.focusFirstResult();
    expect(handlers.onRevealTabBar).toHaveBeenCalledTimes(1);
  });

  it('records the query when a result is opened', async () => {
    const { view } = await openWith({ vod: [vod('10', 'Movie One')] });
    await view.setQuery('  one ');
    container.querySelector<HTMLElement>('.catalog-tile[data-stream-id="10"]')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(storageMock.addSearchHistory).toHaveBeenCalledWith('  one ');
  });

  it('indexes channels, programmes, and the catalog from IndexedDB records', async () => {
    const source = [chan('Bravo'), chan('Alpha')];
    const alpha = { ...source[1], name: 'Alpha Prime', sourceName: 'Alpha' };
    playlistMock.channels = [alpha];
    const programmes = [prog('Evening Report', Date.now() + 3600000, Date.now() + 7200000)];
    epgMock.programmes = { Alpha: programmes };
    const movies = [vod('10', 'Alpha Movie'), vod('11', 'Bravo Movie')];
    const playlistRef = { store: 'playlist-cache', key: 'k', timestamp: 1 };
    const epgRef = { url: 'http://host/epg.xml', id: 'Alpha', timestamp: 2 };
    const vodRef = { store: 'catalog-cache', key: 'x1|vod_all', timestamp: 3 };
    cacheMock.records.set('playlist-cache|k', { timestamp: 1, data: { channels: source } });
    cacheMock.records.set('epg-cache|http://host/epg.xml', {
      timestamp: 2,
      data: { programmes: { Alpha: programmes } },
    });
    cacheMock.records.set('catalog-cache|x1|vod_all', { timestamp: 3, data: movies });
    cacheMock.refs.set(movies, vodRef);
    playlistMock.getChannelCacheSource.mockReturnValue({
      record: playlistRef,
      length: 2,
      selection: new Uint32Array([1]),
    });
    epgMock.programmeCacheOrigin.mockReturnValue(epgRef);
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const { view } = await openWith({ vod: movies });
    expect(diagEvents(info, 'search.index.ready')).toEqual([expect.stringMatching(
      /mode=cache channels=1 programmes=1 items=2 persisted=0 built=3 posted=0 elapsedMs=\d+ hintMs=0 catalog=list$/,
    )]);
    const requests = workerMock.run.mock.calls
      .filter(([task]) => task === 'search.index')
      .map(([, payload]) => payload as SearchIndexRequest);
    expect(requests.some(request => request.chunk && request.chunk.source !== 'series')).toBe(false);
    expect(requests.some(request => request.cachedChannels)).toBe(true);
    expect(requests.some(request => request.cachedProgrammes)).toBe(true);
    expect(requests.some(request => request.cachedMovies)).toBe(true);

    await view.setQuery('prime');
    expect(container.textContent).toContain('Alpha Prime');
    await view.setQuery('report');
    expect(container.querySelector('.search-program-row')?.textContent).toContain('Alpha Prime');
    await view.setQuery('bravo');
    expect(container.textContent).toContain('Bravo Movie');

    // Store the offered indexes as the app does, so a new worker can load them.
    const offered = persistMock.mock.calls.flatMap(([candidates]) => candidates ?? []);
    await workerMock.run('search.persist', {
      entries: offered.map(({ key, prefix }) => ({ key, prefix, fields: {} })),
    });
    view.deactivate();
    workerMock.terminate();
    await view.open(account);
    await indexReady(view);
    expect(diagEvents(info, 'search.index.ready')[1])
      .toContain('mode=persisted channels=1 programmes=1 items=2 persisted=3 built=0 posted=0');
    info.mockRestore();
  });

  it('offers the indexes the worker built from IndexedDB records for storing', async () => {
    const source = [chan('Bravo'), chan('Alpha')];
    playlistMock.channels = [source[1]];
    cacheMock.records.set('playlist-cache|offer', { timestamp: 4, data: { channels: source } });
    playlistMock.getChannelCacheSource.mockReturnValue({
      record: { store: 'playlist-cache', key: 'offer', timestamp: 4 },
      length: 2,
      selection: new Uint32Array([1]),
    });

    await openWith();
    expect(persistMock).toHaveBeenCalledWith([
      expect.objectContaining({ key: `playlist-cache|offer|4|v${SEARCH_INDEX_FORMAT}`, prefix: 'playlist-cache|offer|' }),
    ], expect.any(Function));
  });

  describe('guide matching in the worker', () => {
    const url = 'http://host/epg.xml';
    afterEach(() => {
      epgMock.searchGuideSources.mockReturnValue(null);
      epgMock.searchMatchSample.mockReturnValue(['', 0]);
    });
    const later = (hours: number): number => Date.now() + hours * 3600000;

    function guideSetup(): { programmes: Record<string, Programme[]> } {
      const source = [chan('Bravo'), chan('Alpha')];
      playlistMock.channels = source;
      const programmes = {
        Alpha: [prog('Alpha Report', later(1), later(2))],
        Bravo: [prog('Bravo Morning', later(1), later(2)), prog('Bravo Report', later(2), later(3))],
      };
      epgMock.programmes = programmes;
      cacheMock.records.set('playlist-cache|k', { timestamp: 1, data: { channels: source } });
      cacheMock.records.set(`epg-cache|${url}`, {
        timestamp: 2,
        data: { channels: { Alpha: { name: 'Alpha' }, Bravo: { name: 'Bravo' } }, programmes },
      });
      playlistMock.getChannelCacheSource.mockReturnValue({
        record: { store: 'playlist-cache', key: 'k', timestamp: 1 },
        length: 2,
        selection: new Uint32Array([0, 1]),
      });
      epgMock.searchGuideSources.mockReturnValue([{
        url, kind: 'manual', playlistIds: [], record: { store: 'epg-cache', key: url, timestamp: 2 },
      }]);
      return { programmes };
    }

    it('lets the worker match the channels, and looks up only the programmes it shows', async () => {
      const { programmes } = guideSetup();
      epgMock.searchMatchSample.mockImplementation(((channel: { id: string }) =>
        [`${encodeURIComponent(url)}::${channel.id}`, programmes[channel.id].length]) as never);
      const { view, handlers } = await openWith();
      const requests = workerMock.run.mock.calls
        .filter(([task]) => task === 'search.index')
        .map(([, payload]) => payload as SearchIndexRequest);
      expect(requests.some(request => request.guideProgrammes)).toBe(true);
      expect(requests.some(request => request.cachedProgrammes || request.chunk?.source === 'programmes')).toBe(false);

      epgMock.findChannelId.mockClear();
      await view.setQuery('bravo report');
      const rows = Array.from(container.querySelectorAll('.search-program-row'));
      expect(rows.map(row => row.textContent)).toEqual([expect.stringContaining('Bravo Report')]);
      expect(epgMock.findChannelId.mock.calls.length).toBeLessThanOrEqual(rows.length);

      await view.setQuery('alpha report');
      const row = container.querySelector<HTMLElement>('.search-program-row')!;
      expect(row.textContent).toContain('Alpha Report');
      (view as unknown as { nav: { focus(el: HTMLElement): void } }).nav.focus(row);
      view.handleAction('select');
      expect(handlers.onPlayChannel).not.toHaveBeenCalled();
      expect(reminderMock.add).toHaveBeenCalledWith(expect.objectContaining({ channelName: 'Alpha', title: 'Alpha Report' }));
    });

    it('lists a worker-matched program that two AI keywords find once', async () => {
      const { programmes } = guideSetup();
      epgMock.searchMatchSample.mockImplementation(((channel: { id: string }) =>
        [`${encodeURIComponent(url)}::${channel.id}`, programmes[channel.id].length]) as never);
      llmMock.isReady.mockImplementation((feature?: string) => feature === 'search-ask');
      askMock.mockResolvedValue({ filter: {
        types: ['program'], keywords: ['bravo', 'report'], groups: [], categories: [], genres: [],
        time: 'any', fromHour: -1, toHour: -1,
      }, dropped: 0, cached: false });
      const { view } = await openWith();
      await view.setQuery('bravo report programs');
      container.querySelector('[data-search-ask]')!.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      view.handleAction('select');
      await vi.waitFor(() => expect(container.querySelector('.search-ask-summary')).not.toBeNull());
      const titles = Array.from(container.querySelectorAll('.search-program-title'), el => el.textContent);
      expect(titles.sort()).toEqual(['Alpha Report', 'Bravo Morning', 'Bravo Report']);
    });

    function matchAll(programmes: Record<string, Programme[]>): void {
      epgMock.searchMatchSample.mockImplementation(((channel: { id: string }) =>
        [`${encodeURIComponent(url)}::${channel.id}`, programmes[channel.id].length]) as never);
    }

    it('shows no programme of a newer guide until it is matched again', async () => {
      const { programmes } = guideSetup();
      matchAll(programmes);
      const { view } = await openWith();
      // A guide refresh published; Search has not matched it yet.
      epgMock.programmes = {
        ...programmes,
        Bravo: [prog('Bravo Morning', later(1), later(2)), prog('Bravo Weather', later(2), later(3))],
      };
      await view.setQuery('bravo report');
      expect(container.querySelector('.search-program-row')).toBeNull();
    });

    it('rebuilds the programmes on the page once a result no longer matches the guide', async () => {
      const { programmes } = guideSetup();
      matchAll(programmes);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { view } = await openWith();
      // The shown guide lost a programme the worker indexed, under the same revision.
      epgMock.published = { ...programmes, Bravo: [prog('Bravo Report', later(2), later(3))] };
      await view.setQuery('bravo report');
      expect(diagEvents(warn, 'search.programmes.stale'))
        .toEqual([expect.stringMatching(/missed=1$/)]);
      await vi.waitFor(() =>
        expect(container.querySelector('.search-program-row')?.textContent).toContain('Bravo Report'));
    });

    it('reopens with a fresh index, matched on the page, after programme results went stale', async () => {
      const { programmes } = guideSetup();
      matchAll(programmes);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const { view } = await openWith();
      epgMock.published = { ...programmes, Bravo: [prog('Bravo Report', later(2), later(3))] };
      await view.setQuery('bravo report');
      expect(diagEvents(warn, 'search.programmes.stale')).toHaveLength(1);
      // Closed before the page rebuilt the programmes.
      view.deactivate();
      workerMock.run.mockClear();
      await view.open(account);
      await indexReady(view);
      expect(diagEvents(info, 'search.index.ready').pop()).not.toContain('mode=reused');
      const requests = workerMock.run.mock.calls
        .filter(([task]) => task === 'search.index')
        .map(([, payload]) => payload as SearchIndexRequest);
      expect(requests.some(request => request.guideProgrammes)).toBe(false);
      await view.setQuery('bravo report');
      expect(container.querySelector('.search-program-row')?.textContent).toContain('Bravo Report');
    });

    it('searches again once the page rebuilt stale programmes after the catalog settled', async () => {
      const { programmes } = guideSetup();
      matchAll(programmes);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      catalogMock.loadAllVodStreams.mockResolvedValue([]);
      catalogMock.loadAllSeries.mockResolvedValue([]);
      const catalog = holdWorkerTask((task, payload) => task === 'search.index'
        && (payload.chunk?.source === 'movies' || !!payload.cachedMovies));
      const view = mkSearch(mkHandlers());
      await view.open(account);
      await vi.waitFor(() => expect(catalog.held).toBe(true));
      epgMock.published = { ...programmes, Bravo: [prog('Bravo Report', later(2), later(3))] };
      await view.setQuery('bravo report');
      // The catalog settles while the page rebuilds the programmes.
      catalog.release();
      await vi.waitFor(() =>
        expect(container.querySelector('.search-program-row')?.textContent).toContain('Bravo Report'));
      catalog.restore();
    });

    it('waits for the newest session before a shared catalog load lands on the page', async () => {
      const view = mkSearch(mkHandlers());
      const internals = engineOf(view) as { catalogGate: Promise<unknown>; awaitCatalogGate(): Promise<void> };
      let first!: () => void;
      let second!: () => void;
      internals.catalogGate = new Promise<void>(resolve => { first = resolve; });
      let passed = false;
      void internals.awaitCatalogGate().then(() => { passed = true; });
      internals.catalogGate = new Promise<void>(resolve => { second = resolve; });
      first();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(passed).toBe(false);
      second();
      await vi.waitFor(() => expect(passed).toBe(true));
    });

    async function staleMiss(): Promise<{ view: Search; programmes: Record<string, Programme[]> }> {
      const { programmes } = guideSetup();
      matchAll(programmes);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { view } = await openWith();
      epgMock.published = { ...programmes, Bravo: [prog('Bravo Report', later(2), later(3))] };
      await view.setQuery('bravo report');
      await vi.waitFor(() =>
        expect(container.querySelector('.search-program-row')?.textContent).toContain('Bravo Report'));
      return { view, programmes };
    }

    it('keeps the results when an unchanged playlist lands after programme results went stale', async () => {
      const { view } = await staleMiss();
      const open = vi.spyOn(view, 'open');
      await view.refreshChannels();
      expect(open).not.toHaveBeenCalled();
      expect(container.querySelector('.search-program-row')?.textContent).toContain('Bravo Report');
    });

    it('forgets the stale verdict once the channel list it was for is replaced', async () => {
      const { view } = await staleMiss();
      const internals = engineOf(view) as { pageProgrammesFor: unknown };
      expect(internals.pageProgrammesFor).not.toBeNull();
      playlistMock.channels = [...playlistMock.channels];
      await view.refreshPrograms();
      expect(internals.pageProgrammesFor).toBeNull();
    });

    it('settles the programmes when a recovery supersedes the worker match of a reopen', async () => {
      const { programmes } = guideSetup();
      matchAll(programmes);
      const { view } = await openWith();
      view.deactivate();
      // A newer guide revision: the reopen indexes afresh.
      epgMock.programmes = { ...programmes };
      const run = workerMock.run.getMockImplementation()!;
    onTestFinished(() => { workerMock.run.mockImplementation(run); });
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      let matching = false;
      let failed = false;
      // The worker matches in order; only its answer is slow to come back.
      workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
        if (task === 'search.query' && !failed) {
          failed = true;
          throw new Error('worker query failed');
        }
        const result = await run(task, payload);
        if (task === 'search.index' && payload.guideProgrammes && !matching) {
          matching = true;
          await released;
        }
        return result;
      });
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      void view.open(account, 'bravo report');
      await vi.waitFor(() => expect(failed).toBe(true));
      release();
      await indexReady(view);
      await vi.waitFor(() =>
        expect(container.querySelector('.search-program-row')?.textContent).toContain('Bravo Report'));
      workerMock.run.mockImplementation(run);
    });

    it('settles the programmes when the recovery that superseded the worker match fails', async () => {
      const { programmes } = guideSetup();
      matchAll(programmes);
      const { view } = await openWith();
      view.deactivate();
      epgMock.programmes = { ...programmes };
      const run = workerMock.run.getMockImplementation()!;
      onTestFinished(() => { workerMock.run.mockImplementation(run); });
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      let matching = false;
      let failed = false;
      let reset = false;
      let rejected = false;
      workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
        if (task === 'search.query' && !failed) {
          failed = true;
          throw new Error('worker query failed');
        }
        // The worker restarts mid-rebuild: it refuses the rebuild's channels.
        if (failed && task === 'search.index' && payload.reset) reset = true;
        if (reset && !rejected && payload.chunk?.source === 'channels') {
          rejected = true;
          return { accepted: false };
        }
        const result = await run(task, payload);
        if (task === 'search.index' && payload.guideProgrammes && !matching) {
          matching = true;
          await released;
        }
        return result;
      });
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      void view.open(account, 'bravo report');
      await vi.waitFor(() => expect(rejected).toBe(true));
      release();
      await indexReady(view);
      await vi.waitFor(() => expect(container.textContent).toContain('Search failed. Try again.'));
    });

    it('carries a recovery on when a newer page program build replaces its own', async () => {
      const { programmes } = guideSetup();
      matchAll(programmes);
      const { view } = await openWith();
      const internals = engineOf(view) as {
        workerSession: number;
        collectProgramIndex(): Promise<boolean>;
        rebuildWorkerIndex(sessionId: number): Promise<boolean>;
      };
      vi.spyOn(internals, 'collectProgramIndex').mockResolvedValueOnce(false);
      expect(await internals.rebuildWorkerIndex(internals.workerSession)).toBe(true);
    });

    it('leaves the query to a newer program build that replaced this one', async () => {
      const { programmes } = guideSetup();
      matchAll(programmes);
      const { view } = await openWith();
      await view.setQuery('bravo');
      const engine = engineOf(view) as {
        buildProgramIndex(force: boolean, sessionId: number): Promise<boolean | null>;
      };
      vi.spyOn(engine, 'buildProgramIndex').mockResolvedValueOnce(null);
      const query = vi.spyOn(view as unknown as { startQuery(generation: number): Promise<void> }, 'startQuery');
      await view.refreshPrograms();
      expect(query).not.toHaveBeenCalled();
    });

    it('lands a catalog fallback on the page only after channels and programs index', async () => {
      const { programmes } = guideSetup();
      matchAll(programmes);
      const { view } = await openWith();
      const internals = engineOf(view) as {
        workerSession: number;
        catalogGate: Promise<unknown>;
        fallBack(sessionId: number, source: 'movies' | 'series'): Promise<unknown>;
      };
      let open!: () => void;
      internals.catalogGate = new Promise<void>(resolve => { open = resolve; });
      catalogMock.loadAllVodStreams.mockClear();
      catalogMock.loadAllVodStreams.mockResolvedValue([vod('10', 'Alpha Movie')]);
      const landed = internals.fallBack(internals.workerSession, 'movies');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(catalogMock.loadAllVodStreams).not.toHaveBeenCalled();
      open();
      await landed;
      expect(catalogMock.loadAllVodStreams).toHaveBeenCalled();
    });

    it('lets two callers that retry a replaced program build both finish', async () => {
      const { programmes } = guideSetup();
      matchAll(programmes);
      const { view } = await openWith();
      const internals = engineOf(view) as { collectProgramIndex(): Promise<boolean> };
      // Enough channels that each build takes several frames.
      playlistMock.channels = Array.from({ length: 20000 }, (_, i) => chan(i % 2 ? 'Alpha' : 'Bravo'));
      // As a channel repost and a recovery rebuild each retry a build that was replaced.
      const retrying = async (): Promise<void> => {
        while (!await internals.collectProgramIndex()) { /* retry */ }
      };
      const outcome = await Promise.race([
        Promise.all([retrying(), retrying()]).then(() => 'done'),
        new Promise(resolve => setTimeout(() => resolve('stuck'), 8000)),
      ]);
      view.deactivate();
      expect(outcome).toBe('done');
    });

    it('shows the newest guide when one programme refresh replaces another', async () => {
      const { programmes } = guideSetup();
      matchAll(programmes);
      const { view } = await openWith();
      await view.setQuery('bravo');
      epgMock.programmes = { ...programmes, Bravo: [prog('Bravo Interim', later(1), later(2))] };
      const first = view.refreshPrograms();
      epgMock.programmes = { ...programmes, Bravo: [prog('Bravo Latest', later(1), later(2))] };
      matchAll(epgMock.programmes);
      const second = view.refreshPrograms();
      await Promise.all([first, second]);
      await vi.waitFor(() => {
        const rows = Array.from(container.querySelectorAll('.search-program-row')).map(row => row.textContent);
        expect(rows.some(text => text?.includes('Bravo Latest'))).toBe(true);
        expect(rows.some(text => text?.includes('Bravo Interim'))).toBe(false);
      });
    });

    it('reuses the index on a reopen once the page rebuilt the stale programmes', async () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const { view } = await staleMiss();
      view.deactivate();
      await view.open(account);
      expect(diagEvents(info, 'search.index.ready').pop()).toContain('mode=reused');
    });

    it('drops a recovery whose page program index Search closed before it was built', async () => {
      const { programmes } = guideSetup();
      matchAll(programmes);
      const { view } = await openWith();
      const internals = engineOf(view) as {
        workerSession: number;
        workerIndexReady: boolean;
        rebuildWorkerIndex(sessionId: number): Promise<boolean>;
      };
      view.deactivate();
      expect(await internals.rebuildWorkerIndex(internals.workerSession)).toBe(false);
      expect(internals.workerIndexReady).toBe(false);
    });

    it('loads a catalog the worker cannot hold only after channels and programs index', async () => {
      vi.stubGlobal('Worker', class {});
      try {
        const { programmes } = guideSetup();
        matchAll(programmes);
        catalogMock.loadAllVodStreams.mockResolvedValue([vod('10', 'Alpha Movie')]);
        catalogMock.loadAllSeries.mockResolvedValue([]);
        const held = holdWorkerTask((task, payload) => task === 'search.index' && !!payload.guideProgrammes);
        const view = mkSearch(mkHandlers());
        void view.open(account, 'alpha');
        await vi.waitFor(() => expect(held.held).toBe(true));
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(catalogMock.syncAllVodStreams).toHaveBeenCalled();
        expect(catalogMock.loadAllVodStreams).not.toHaveBeenCalled();
        held.release();
        await indexReady(view);
        await vi.waitFor(() => expect(container.textContent).toContain('Alpha Movie'));
        held.restore();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('builds the program index on the page when the worker disagrees with its samples', async () => {
      guideSetup();
      epgMock.searchMatchSample.mockReturnValue([`${encodeURIComponent(url)}::Alpha`, 9]);
      const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const { view } = await openWith();
      expect(diagEvents(info, 'search.worker.cache.fallback'))
        .toEqual([expect.stringMatching(/source=programmes reason=sample_mismatch$/)]);
      await view.setQuery('bravo report');
      expect(container.querySelector('.search-program-row')?.textContent).toContain('Bravo Report');
    });
  });

  it('posts the documents a stale IndexedDB record cannot provide', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const channel = chan('Alpha');
    playlistMock.channels = [channel];
    epgMock.programmes = {
      Alpha: [prog('Evening Report', Date.now() + 3600000, Date.now() + 7200000)],
    };
    cacheMock.records.set('playlist-cache|stale', { timestamp: 9, data: { channels: [channel] } });
    playlistMock.getChannelCacheSource.mockReturnValue({
      record: { store: 'playlist-cache', key: 'stale', timestamp: 1 },
      length: 1,
      selection: new Uint32Array([0]),
    });
    epgMock.programmeCacheOrigin.mockReturnValue({ url: 'http://host/stale.xml', id: 'Alpha', timestamp: 2 });

    const { view } = await openWith();
    const posted = workerMock.run.mock.calls
      .filter(([task]) => task === 'search.index')
      .map(([, payload]) => payload as SearchIndexRequest);
    expect(posted.some(request => request.chunk?.source === 'channels'
      && request.chunk.documents?.length === 1)).toBe(true);
    expect(posted.some(request => request.chunk?.source === 'programmes'
      && request.chunk.documents?.length === 1)).toBe(true);
    expect(diagEvents(info, 'search.worker.cache.fallback')).toEqual([
      expect.stringMatching(/source=channels reason=record_changed$/),
      expect.stringMatching(/source=programmes reason=\w+$/),
    ]);
    expect(diagEvents(info, 'search.index.ready')[0]).toContain('mode=fallback');

    await view.setQuery('report');
    expect(container.querySelector('.search-program-row')?.textContent).toContain('Evening Report');
    info.mockRestore();
  });

  it('searches EPG program metadata and shows its channel and airtime', async () => {
    const channel = chan('Alpha');
    playlistMock.channels = [channel];
    epgMock.programmes = { Alpha: [prog('Evening Report', Date.now() + 3600000, Date.now() + 7200000)] };
    const { view } = await openWith();
    await view.setQuery('report');
    const row = container.querySelector('.search-program-row');
    expect(row?.textContent).toContain('Evening Report');
    expect(row?.textContent).toContain('Alpha');
    expect(row?.textContent).toContain('Set reminder');
  });

  it('lets overlapping chunked program posts take turns instead of colliding', async () => {
    const total = CONFIG.SEARCH.INDEX_CHUNK_SIZE * 2 + 5;
    const start = Date.now() + 3600000;
    playlistMock.channels = [chan('Alpha')];
    epgMock.programmes = {
      Alpha: Array.from({ length: total }, (_, i) => prog(`Show ${i}`, start + i * 60000, start + (i + 1) * 60000)),
    };
    const view = mkSearch(mkHandlers());
    await view.open(null);
    await indexReady(view);
    const internals = engineOf(view) as {
      workerSession: number;
      postSource(sessionId: number, source: string, total: number, at: (i: number) => string[]): Promise<boolean>;
    };
    const sessionId = internals.workerSession;
    const older = internals.postSource(sessionId, 'programmes', total, i => [`Old ${i}`]);
    const newer = internals.postSource(sessionId, 'programmes', total, i => [`Show ${i}`]);

    expect(await Promise.all([older, newer])).toEqual([true, true]);
    await view.setQuery(`show ${total - 1}`);
    expect(container.querySelector('.search-program-row')?.textContent).toContain(`Show ${total - 1}`);
  });

  it('runs a query typed while preparing once a program post is rejected', async () => {
    playlistMock.channels = [chan('Alpha')];
    epgMock.programmes = { Alpha: [prog('Evening Report', Date.now() + 3600000, Date.now() + 7200000)] };
    const run = workerMock.run.getMockImplementation()!;
    onTestFinished(() => { workerMock.run.mockImplementation(run); });
    let rejected = false;
    workerMock.run.mockImplementation(async (task: string, payload: unknown) => {
      if (!rejected && (payload as SearchIndexRequest).chunk?.source === 'programmes') {
        rejected = true;
        return { accepted: false };
      }
      return run(task, payload);
    });
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const view = mkSearch(mkHandlers());
      await view.open(null, 'report');
      await vi.waitFor(() => expect(container.querySelector('.search-program-row')?.textContent)
        .toContain('Evening Report'));
      expect(container.textContent).not.toContain('Preparing search…');
      expect(diagEvents(warn, 'search.index.lost'))
        .toEqual([expect.stringMatching(/source=programmes reason=rejected$/)]);
      expect(diagEvents(info, 'search.index.ready')).toEqual([expect.stringContaining('mode=lost')]);
      expect(diagEvents(info, 'search.worker.recovery.completed'))
        .toEqual([expect.stringContaining('reason=lost')]);
      warn.mockRestore();
      info.mockRestore();
    } finally {
      workerMock.run.mockImplementation(run);
    }
  });

  it('rebuilds an index whose catalog post failed and never reuses it', async () => {
    const run = workerMock.run.getMockImplementation()!;
    onTestFinished(() => { workerMock.run.mockImplementation(run); });
    let rejected = false;
    workerMock.run.mockImplementation(async (task: string, payload: unknown) => {
      if (!rejected && (payload as SearchIndexRequest).chunk?.source === 'movies') {
        rejected = true;
        return { accepted: false };
      }
      return run(task, payload);
    });
    try {
      const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
      const resets = (): number => workerMock.run.mock.calls.filter(
        ([task, payload]) => task === 'search.index' && (payload as SearchIndexRequest).reset,
      ).length;
      const before = resets();
      view.deactivate();
      await view.open(account);
      await indexReady(view);
      expect(resets()).toBeGreaterThan(before);

      await view.setQuery('alpha movie');
      expect(container.textContent).toContain('Alpha Movie');
    } finally {
      workerMock.run.mockImplementation(run);
    }
  });

  it('recovers movies when the catalog post fails during open', async () => {
    const run = workerMock.run.getMockImplementation()!;
    onTestFinished(() => { workerMock.run.mockImplementation(run); });
    let rejected = false;
    workerMock.run.mockImplementation(async (task: string, payload: unknown) => {
      if (!rejected && (payload as SearchIndexRequest).chunk?.source === 'movies') {
        rejected = true;
        return { accepted: false };
      }
      return run(task, payload);
    });
    try {
      const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
      await view.setQuery('alpha movie');
      expect(container.textContent).toContain('Alpha Movie');
    } finally {
      workerMock.run.mockImplementation(run);
    }
  });

  it('recovers program results when a refresh loses its worker post', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith();
    await view.setQuery('report');
    epgMock.programmes = { Alpha: [prog('Late Report', Date.now() + 3600000, Date.now() + 7200000)] };
    const run = workerMock.run.getMockImplementation()!;
    onTestFinished(() => { workerMock.run.mockImplementation(run); });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let crashed = false;
    workerMock.run.mockImplementation(async (task: string, payload: unknown) => {
      if (!crashed && (payload as SearchIndexRequest).chunk?.source === 'programmes') {
        crashed = true;
        throw new Error('worker crashed');
      }
      return run(task, payload);
    });
    try {
      await view.refreshPrograms();
      await vi.waitFor(() => expect(container.querySelector('.search-program-row')?.textContent)
        .toContain('Late Report'));
    } finally {
      workerMock.run.mockImplementation(run);
      error.mockRestore();
    }
  });

  it('refreshes program results when EPG finishes loading after Search opens', async () => {
    const channel = chan('Alpha');
    playlistMock.channels = [channel];
    const { view } = await openWith();
    await view.setQuery('report');
    expect(container.querySelector('.search-program-row')).toBeNull();

    epgMock.programmes = { Alpha: [prog('Late Report', Date.now() + 3600000, Date.now() + 7200000)] };
    await view.refreshPrograms();
    expect(container.querySelector('.search-program-row')?.textContent).toContain('Late Report');
  });

  it('keeps the focused program row while a guide refresh reruns the query', async () => {
    playlistMock.channels = [chan('Alpha')];
    epgMock.programmes = { Alpha: [prog('Late Report', Date.now() + 3600000, Date.now() + 7200000)] };
    const { view } = await openWith();
    Focus.setBase(() => view.focusScope);
    await view.setQuery('report');
    view.focusFirstResult();
    Focus.flush();
    const row = (): Element | null => container.querySelector('.search-program-row.focused');
    const key = row()?.getAttribute('data-key');
    expect(key).toBeTruthy();

    const hold = holdWorkerTask(task => task === 'search.query');
    try {
      const refresh = view.refreshPrograms();
      await vi.waitFor(() => expect(hold.held).toBe(true));
      Focus.flush();
      expect(row()?.getAttribute('data-key')).toBe(key);
      hold.release();
      await refresh;
    } finally {
      hold.restore();
    }
    Focus.flush();
    expect(view.focusScope.focusKey).toBe(key);
    expect(row()?.getAttribute('data-key')).toBe(key);
  });

  it('keeps the focused result while a catalog refresh reruns the query', async () => {
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() + 60000);
    const { view } = await openWith({ vod: [vod('10', 'Alpha One')] });
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls.at(-1)![0] as (key: string) => void;
    Focus.setBase(() => view.focusScope);
    await view.setQuery('alpha');
    view.focusFirstResult();
    Focus.flush();
    const focused = (): Element | null => container.querySelector('.catalog-tile.focused');
    expect(focused()?.getAttribute('data-key')).toBe('v:10');

    const hold = holdWorkerTask(task => task === 'search.query');
    try {
      catalogMock.loadAllVodStreams.mockResolvedValue([vod('10', 'Alpha One'), vod('11', 'Alpha Two')]);
      refreshed('x1|vod_all');
      await vi.waitFor(() => expect(hold.held).toBe(true));
      Focus.flush();
      expect(view.focusScope.focusKey).toBe('v:10');
      expect(focused()?.getAttribute('data-key')).toBe('v:10');
      hold.release();
      await vi.waitFor(() => expect(container.textContent).toContain('Alpha Two'));
    } finally {
      hold.restore();
    }
    Focus.flush();
    expect(view.focusScope.focusKey).toBe('v:10');
    expect(focused()?.getAttribute('data-key')).toBe('v:10');
  });

  it('moves focus to the first remaining result when a catalog refresh removes the focused one', async () => {
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() + 60000);
    const { view } = await openWith({ vod: [vod('10', 'Alpha One'), vod('11', 'Alpha Two')] });
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls.at(-1)![0] as (key: string) => void;
    Focus.setBase(() => view.focusScope);
    await view.setQuery('alpha');
    view.focusFirstResult();
    Focus.flush();
    expect(container.querySelector('.catalog-tile.focused')?.getAttribute('data-key')).toBe('v:10');

    catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'Alpha Two')]);
    refreshed('x1|vod_all');
    await vi.waitFor(() => expect(container.querySelector('[data-key="v:10"]')).toBeNull());
    Focus.flush();
    expect(view.focusScope.focusKey).toBe('v:11');
    expect(container.querySelector('.catalog-tile.focused')?.getAttribute('data-key')).toBe('v:11');
  });

  it('does not paint a focus ring when a catalog refresh removes a result while the ring is concealed', async () => {
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() + 60000);
    const { view, handlers } = await openWith({ vod: [vod('10', 'Alpha One'), vod('11', 'Alpha Two')] });
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls.at(-1)![0] as (key: string) => void;
    Focus.setBase(() => view.focusScope);
    await view.setQuery('alpha');
    view.focusFirstResult();
    Focus.flush();
    view.focusScope.conceal();
    Focus.flush();
    expect(container.querySelector('.catalog-tile.focused')).toBeNull();

    catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'Alpha Two')]);
    refreshed('x1|vod_all');
    await vi.waitFor(() => expect(container.querySelector('[data-key="v:10"]')).toBeNull());
    Focus.flush();
    expect(view.focusScope.concealed).toBe(true);
    expect(view.focusScope.focusKey).toBe('v:11');
    expect(container.querySelector('.catalog-tile.focused')).toBeNull();
    expect(handlers.onRevealTabBar).not.toHaveBeenCalled();
  });

  it('keeps focus in the search box when Down is pressed while a query is running', async () => {
    const box = document.createElement('input');
    box.className = 'tab-bar-search-input';
    document.body.appendChild(box);
    try {
      const { view, handlers } = await openWith({ vod: [vod('10', 'Alpha One')] });
      handlers.onRevealTabBar.mockImplementation(() => box.focus());
      handlers.onReleaseTabBar.mockImplementation(() => box.blur());
      Focus.setBase(() => view.focusScope);

      const hold = holdWorkerTask(task => task === 'search.query');
      try {
        const querying = view.setQuery('alpha');
        await vi.waitFor(() => expect(hold.held).toBe(true));

        // Down from the search box while results are still loading keeps the ring in the box.
        box.blur();
        view.focusFirstResult();
        expect(handlers.onRevealTabBar).toHaveBeenCalledTimes(1);
        expect(document.activeElement).toBe(box);

        // A second Down from the box (TabBar blurs the input before handoff) restores box focus too.
        box.blur();
        view.focusFirstResult();
        expect(handlers.onRevealTabBar).toHaveBeenCalledTimes(2);
        expect(document.activeElement).toBe(box);

        // A Down routed directly to Search while the box is already active does not re-reveal.
        view.handleAction('down');
        expect(handlers.onRevealTabBar).toHaveBeenCalledTimes(2);
        expect(document.activeElement).toBe(box);

        hold.release();
        await querying;
      } finally {
        hold.restore();
      }
      Focus.flush();
      expect(handlers.onReleaseTabBar).toHaveBeenCalledTimes(1);
      expect(container.querySelector('.catalog-tile.focused')?.getAttribute('data-key')).toBe('v:10');
    } finally {
      box.remove();
    }
  });

  it('resets virtual rail offsets when a catalog refresh lands before a scheduled query frame runs', async () => {
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() + 60000);
    const many = Array.from({ length: 40 }, (_, i) => vod(String(i), `Alpha ${i}`));
    const { view } = await openWith({ vod: many });
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls.at(-1)![0] as (key: string) => void;
    await view.setQuery('alpha');

    const rail = container.querySelector<HTMLElement>('[data-search-virtual="movies"]')!;
    rail.scrollLeft = 2400;
    rail.dispatchEvent(new Event('scroll', { bubbles: true }));
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(rail.scrollLeft).toBe(2400);

    // Type a new query (deferred to rAF) and receive a catalog refresh before that frame fires.
    view.scheduleQuery('alpha 1');
    catalogMock.loadAllVodStreams.mockResolvedValue(many.slice(0, 20));
    refreshed('x1|vod_all');
    await vi.waitFor(() => {
      const nextRail = container.querySelector<HTMLElement>('[data-search-virtual="movies"]');
      expect(nextRail).not.toBeNull();
      expect(nextRail!.scrollLeft).toBe(0);
    });
  });

  it('keeps focus on a movie pushed outside the virtual rail window by prepended refresh results', async () => {
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() + 60000);
    const { view } = await openWith({ vod: [vod('target', 'Alpha Target')] });
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls.at(-1)![0] as (key: string) => void;
    Focus.setBase(() => view.focusScope);
    await view.setQuery('alpha');
    view.focusFirstResult();
    Focus.flush();
    expect(container.querySelector('.catalog-tile.focused')?.getAttribute('data-key')).toBe('v:target');

    // Prepend 30 higher-ranked movies so `v:target` moves past the initial virtual window.
    const prepended = Array.from({ length: 30 }, (_, i) => vod(String(i), `Alpha ${String(i).padStart(2, '0')}`));
    catalogMock.loadAllVodStreams.mockResolvedValue([...prepended, vod('target', 'Alpha Target')]);
    refreshed('x1|vod_all');
    await vi.waitFor(() => expect(container.querySelector('[data-key="v:target"]')?.classList.contains('focused')).toBe(true));
    Focus.flush();
    expect(view.focusScope.focusKey).toBe('v:target');
  });

  it('resets virtual rail offsets when a catalog refresh overtakes a pending query', async () => {
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() + 60000);
    const many = Array.from({ length: 40 }, (_, i) => vod(String(i), `Alpha ${i}`));
    const { view } = await openWith({ vod: many });
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls.at(-1)![0] as (key: string) => void;
    await view.setQuery('alpha');

    const rail = container.querySelector<HTMLElement>('[data-search-virtual="movies"]')!;
    rail.scrollLeft = 2400;
    rail.dispatchEvent(new Event('scroll', { bubbles: true }));
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(rail.scrollLeft).toBe(2400);

    const hold = holdWorkerTask(task => task === 'search.query');
    try {
      const querying = view.setQuery('alpha 1');
      await vi.waitFor(() => expect(hold.held).toBe(true));

      catalogMock.loadAllVodStreams.mockResolvedValue(many.slice(0, 20));
      refreshed('x1|vod_all');
      hold.release();
      await querying;
      await vi.waitFor(() => {
        const nextRail = container.querySelector<HTMLElement>('[data-search-virtual="movies"]');
        expect(nextRail).not.toBeNull();
        expect(nextRail!.scrollLeft).toBe(0);
      });
    } finally {
      hold.restore();
    }
  });

  it('lets go of a guide replaced while Search is closed, then finds the new one', async () => {
    playlistMock.channels = [chan('Alpha')];
    const replaced = prog('Old Report', Date.now() + 3600000, Date.now() + 7200000);
    epgMock.programmes = { Alpha: [replaced] };
    const { view } = await openWith();
    await view.setQuery('report');
    expect(container.querySelector('.search-program-row')?.textContent).toContain('Old Report');
    view.deactivate();

    epgMock.programmes = { Alpha: [prog('New Report', Date.now() + 3600000, Date.now() + 7200000)] };
    await view.refreshPrograms();

    expect(retains(view, replaced)).toBe(false);
    await view.open(account);
    await indexReady(view);
    await view.setQuery('report');
    const rows = Array.from(container.querySelectorAll('.search-program-row'), row => row.textContent);
    expect(rows).toEqual([expect.stringContaining('New Report')]);
  });

  it('lets go of a replaced guide when Search closed while rebuilding its index', async () => {
    playlistMock.channels = [chan('Alpha')];
    const replaced = prog('Old Report', Date.now() + 3600000, Date.now() + 7200000);
    epgMock.programmes = { Alpha: [replaced] };
    const { view } = await openWith();
    await view.setQuery('report');
    view.deactivate();
    // An idle worker was stopped, so the reopen rebuilds; it closes mid-build.
    workerMock.terminate();
    const hold = holdWorkerTask((task, payload) => task === 'search.index' && payload.chunk?.source === 'channels');
    try {
      const reopening = view.open(account, 'report');
      await vi.waitFor(() => expect(hold.held).toBe(true));
      view.deactivate();
      hold.release();
      await reopening;
      await new Promise(resolve => setTimeout(resolve, 0));
    } finally {
      hold.release();
      hold.restore();
    }

    epgMock.programmes = { Alpha: [prog('New Report', Date.now() + 3600000, Date.now() + 7200000)] };
    await view.refreshPrograms();

    expect(retains(view, replaced)).toBe(false);
    await view.open(account);
    await indexReady(view);
    await view.setQuery('report');
    const rows = Array.from(container.querySelectorAll('.search-program-row'), row => row.textContent);
    expect(rows).toEqual([expect.stringContaining('New Report')]);
  });

  it('keeps its index for a reopen while the guide and channels stay the same', async () => {
    playlistMock.channels = [chan('Alpha')];
    const kept = prog('Late Report', Date.now() + 3600000, Date.now() + 7200000);
    epgMock.programmes = { Alpha: [kept] };
    const { view } = await openWith();
    await view.setQuery('report');
    view.deactivate();

    await view.refreshPrograms();

    expect(retains(view, kept)).toBe(true);
  });

  it('refreshes a query typed while the initial program index is building', async () => {
    const channel = chan('Alpha');
    playlistMock.channels = [channel];
    epgMock.programmes = {
      Alpha: [prog('Late Report', Date.now() + 3600000, Date.now() + 7200000)],
    };
    catalogMock.loadAllVodStreams.mockResolvedValue([]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const view = mkSearch(mkHandlers());

    const opening = view.open(account);
    await view.setQuery('report');
    await opening;

    expect(container.querySelector('.search-program-row')?.textContent)
      .toContain('Late Report');
  });

  it('does not build the program index until Search opens', async () => {
    const channel = chan('Alpha');
    playlistMock.channels = [channel];
    epgMock.programmes = {
      Alpha: [prog('Late Report', Date.now() + 3600000, Date.now() + 7200000)],
    };
    const view = mkSearch(mkHandlers());

    await view.refreshPrograms();
    expect(epgMock.findChannelId).not.toHaveBeenCalled();

    catalogMock.loadAllVodStreams.mockResolvedValue([]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    await view.open(null);
    expect(epgMock.findChannelId).toHaveBeenCalledWith(channel);
  });

  it('plays a current program and starts catch-up for an aired program', async () => {
    const now = Date.now();
    const liveChannel = chan('Alpha');
    const catchupChannel = { ...chan('Bravo'), catchupSource: '{utc}' };
    playlistMock.channels = [liveChannel, catchupChannel];
    epgMock.programmes = {
      Alpha: [prog('Live Report', now - 60000, now + 60000)],
      Bravo: [prog('Past Report', now - 120000, now - 60000)],
    };
    const { view, handlers } = await openWith();
    await view.setQuery('report');

    const rows = container.querySelectorAll<HTMLElement>('.search-program-row');
    rows[0].dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onPlayChannel).toHaveBeenCalledWith(0, undefined);

    rows[1].dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onPlayChannel).toHaveBeenCalledWith(1, expect.objectContaining({ title: 'Past Report' }));
  });

  it('opens a vod channel live for an aired program without a catch-up id', async () => {
    const now = Date.now();
    playlistMock.channels = [{ ...chan('Bravo'), catchup: 'vod', catchupSource: '' }];
    epgMock.programmes = { Bravo: [prog('Past Report', now - 120000, now - 60000)] };
    archiveMock.isAvailable.mockImplementation(
      (_channel, _start, _now, catchupId) => !!catchupId);
    const { view, handlers } = await openWith();
    await view.setQuery('report');

    const row = container.querySelector<HTMLElement>('.search-program-row')!;
    expect(row.textContent).toContain('Open channel');
    row.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve();
    expect(handlers.onPlayChannel).toHaveBeenCalledWith(0, undefined);
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('starts catch-up with the program catch-up id', async () => {
    const now = Date.now();
    const channel = { ...chan('Bravo'), catchup: 'vod', catchupSource: '' };
    playlistMock.channels = [channel];
    epgMock.programmes = {
      Bravo: [{ ...prog('Past Report', now - 120000, now - 60000), catchupId: 'p1' }],
    };
    archiveMock.isAvailable.mockImplementation(
      (_channel, _start, _now, catchupId) => !!catchupId);
    const { view, handlers } = await openWith();
    await view.setQuery('report');

    container.querySelector<HTMLElement>('.search-program-row')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onPlayChannel).toHaveBeenCalledWith(0, expect.objectContaining({ catchupId: 'p1' }));
  });

  it('offers resume or start over for a partially watched catch-up program', async () => {
    const now = Date.now();
    const start = now - 120000;
    const channel = { ...chan('Alpha'), catchupSource: '{utc}' };
    playlistMock.channels = [channel];
    epgMock.programmes = { Alpha: [prog('Past Report', start, now - 60000)] };
    storageMock.getCatchupProgressList.mockReturnValue([{
      channelKey: 'key',
      progStart: start,
      progEnd: now - 60000,
      position: 30,
      duration: 60,
      updatedAt: now,
      completed: false,
    }]);
    const { view, handlers } = await openWith();
    await view.setQuery('past');
    const row = container.querySelector('.search-program-row') as HTMLElement;
    row.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(document.querySelector('.catchup-resume-prompt')?.classList.contains('hidden')).toBe(false);
    expect(storageMock.addSearchHistory).not.toHaveBeenCalled();

    view.handleAction('select');
    expect(handlers.onPlayChannel).toHaveBeenCalledWith(0, expect.objectContaining({ resumeSecs: 30 }));
    expect(storageMock.addSearchHistory).toHaveBeenCalledWith('past');
  });

  it('does not resume another catch-up program that starts at the same time', async () => {
    const now = Date.now();
    const start = now - 120000;
    const channel = { ...chan('Alpha'), catchupSource: '{utc}' };
    playlistMock.channels = [channel];
    epgMock.programmes = { Alpha: [prog('Past Report', start, now - 60000)] };
    storageMock.getCatchupProgressList.mockReturnValue([{
      channelKey: 'key',
      progStart: start,
      progEnd: now - 90000,
      title: 'Other',
      position: 20,
      duration: 30,
      updatedAt: now,
      completed: false,
    }]);
    const { view, handlers } = await openWith();
    await view.setQuery('past');
    const row = container.querySelector('.search-program-row') as HTMLElement;
    row.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(document.querySelector('.catchup-resume-prompt:not(.hidden)')).toBeNull();
    expect(handlers.onPlayChannel).toHaveBeenCalledWith(0, expect.objectContaining({ title: 'Past Report' }));
    expect(handlers.onPlayChannel.mock.calls[0][1]?.resumeSecs).toBeUndefined();
  });

  it('does not play an Xtream program whose has_archive flag is false', async () => {
    const now = Date.now();
    const channel = {
      ...chan('Alpha'),
      catchupSource: '{utc}',
      catchupAccountId: 'x1',
      catchupStreamId: '101',
    };
    playlistMock.channels = [channel];
    epgMock.programmes = { Alpha: [prog('Past Report', now - 120000, now - 60000)] };
    archiveMock.load.mockResolvedValue(new Set());
    archiveMock.isAvailable.mockReturnValue(false);
    const { view, handlers } = await openWith();
    await view.setQuery('past');
    const row = container.querySelector('.search-program-row') as HTMLElement;
    row.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve();

    expect(handlers.onPlayChannel).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledWith("This program isn't available for catch-up.");
    expect(storageMock.addSearchHistory).not.toHaveBeenCalled();
  });

  it('opens an Xtream channel without catch-up live for an aired program', async () => {
    const now = Date.now();
    playlistMock.channels = [{ ...chan('Alpha'), catchupAccountId: 'x1', catchupStreamId: '101' }];
    epgMock.programmes = { Alpha: [prog('Past Report', now - 120000, now - 60000)] };
    archiveMock.load.mockResolvedValue(new Set());
    archiveMock.isAvailable.mockReturnValue(false);
    const { view, handlers } = await openWith();
    await view.setQuery('past');
    container.querySelector<HTMLElement>('.search-program-row')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve();

    expect(toastMock).not.toHaveBeenCalled();
    expect(handlers.onPlayChannel).toHaveBeenCalledWith(0, undefined);
  });

  it('toggles a reminder for a future program', async () => {
    const now = Date.now();
    const channel = chan('Alpha');
    playlistMock.channels = [channel];
    epgMock.programmes = { Alpha: [prog('Future Report', now + 60000, now + 120000)] };
    const { view } = await openWith();
    await view.setQuery('future');
    const row = container.querySelector('.search-program-row') as HTMLElement;
    row.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(reminderMock.add).toHaveBeenCalledWith(expect.objectContaining({
      channelName: 'Alpha',
      title: 'Future Report',
    }));
    expect(storageMock.addSearchHistory).not.toHaveBeenCalled();
  });

  it('opens an Xtream movie result on a pointer click', async () => {
    const { view, handlers } = await openWith({ vod: [vod('10', 'Movie One')] });
    await view.setQuery('one');
    const movie = container.querySelector('.catalog-tile[data-stream-id="10"]') as HTMLElement;
    const orig = document.elementFromPoint;
    document.elementFromPoint = () => movie;
    container.dispatchEvent(new MouseEvent('click', { clientX: 100, clientY: 50, bubbles: true }));
    document.elementFromPoint = orig;
    expect(handlers.onOpenMovie).toHaveBeenCalledWith(account, expect.objectContaining({ streamId: '10' }));
  });

  it('shows a no-results message when nothing matches', async () => {
    const { view } = await openWith();
    await view.setQuery('zzz');
    expect(container.textContent).toContain('No results');
  });

  it('focusFirstResult moves focus into the first result (tab bar handoff)', async () => {
    playlistMock.channels = [chan('Channel One')];
    const { view } = await openWith();
    Focus.setBase(() => view.focusScope);
    await view.setQuery('one');
    view.focusFirstResult();
    Focus.flush();
    expect(container.querySelector('.catalog-tile.focused')).not.toBeNull();
  });

  it('reveals the tab bar when Up cannot move within the view', async () => {
    const { view, handlers } = await openWith();
    view.handleAction('up');
    expect(handlers.onRevealTabBar).toHaveBeenCalled();
  });

  it('goes back to Live from Search', async () => {
    const { view, handlers } = await openWith();
    view.handleAction('back');
    expect(handlers.onBack).toHaveBeenCalled();
  });

  it('stops a catalog load when Search closes, and loads it again when it reopens', async () => {
    playlistMock.channels = [chan('Alpha')];
    catalogMock.loadAllVodStreams.mockReturnValueOnce(new Promise(() => undefined));
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('10', 'Alpha Movie')]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const view = mkSearch(mkHandlers());
    await view.open(account);
    await vi.waitFor(() => expect(catalogMock.loadAllVodStreams).toHaveBeenCalled());
    const signal = catalogMock.loadAllVodStreams.mock.calls[0][1] as AbortSignal;

    // The download stops with the session, so its worker can idle out.
    view.deactivate();
    expect(signal.aborted).toBe(true);
    await view.open(account, 'alpha');

    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Movie'));
    expect(catalogMock.loadAllVodStreams).toHaveBeenCalledTimes(2);
  });

  it('aborts a catalog load when Search reopens for another account', async () => {
    catalogMock.loadAllVodStreams.mockReturnValue(new Promise(() => undefined));
    catalogMock.loadAllSeries.mockReturnValue(new Promise(() => undefined));
    const view = mkSearch(mkHandlers());
    await view.open(account);
    await vi.waitFor(() => expect(catalogMock.loadAllVodStreams).toHaveBeenCalled());
    const signal = catalogMock.loadAllVodStreams.mock.calls[0][1] as AbortSignal;

    view.deactivate();
    await view.open({ ...account, id: 'x2' });

    expect(signal.aborted).toBe(true);
  });

  it('a superseded a1 load cannot clobber a2 catalog (account-switch race)', async () => {
    const a1: PlaylistEntry = { id: 'a1', name: 'A1', url: 'http://host/a', source: 'xtream', xtream: { username: 'u1', password: 'p1' } };
    const a2: PlaylistEntry = { id: 'a2', name: 'A2', url: 'http://host/a', source: 'xtream', xtream: { username: 'u2', password: 'p2' } };

    let resolveA1Vod!: (v: unknown) => void;
    let resolveA2Vod!: (v: unknown) => void;
    let resolveA1Series!: (v: unknown) => void;
    let resolveA2Series!: (v: unknown) => void;

    catalogMock.loadAllVodStreams
      .mockReturnValueOnce(new Promise((r) => { resolveA1Vod = r; }))
      .mockReturnValueOnce(new Promise((r) => { resolveA2Vod = r; }));
    catalogMock.loadAllSeries
      .mockReturnValueOnce(new Promise((r) => { resolveA1Series = r; }))
      .mockReturnValueOnce(new Promise((r) => { resolveA2Series = r; }));

    const view = mkSearch(mkHandlers());

    // The catalog starts after channels and programs; neither load has resolved yet.
    await view.open(a1);
    await vi.waitFor(() => expect(catalogMock.loadAllVodStreams).toHaveBeenCalledTimes(1));
    const a1Signal = catalogMock.loadAllVodStreams.mock.calls[0][1] as AbortSignal;
    await view.open(a2);
    expect(a1Signal.aborted).toBe(true);
    await vi.waitFor(() => expect(catalogMock.loadAllVodStreams).toHaveBeenCalledTimes(2));
    expect(catalogMock.loadAllVodStreams.mock.calls[1][1]).toBeInstanceOf(AbortSignal);

    // Resolve a2's load first — it should commit as the current account.
    resolveA2Vod([vod('v2', 'Bravo Movie')]);
    resolveA2Series([]);
    await indexReady(view);

    // Resolve a1's stale load last — the guard should discard it.
    resolveA1Vod([vod('v1', 'Alpha Movie')]);
    resolveA1Series([]);
    await new Promise(resolve => setTimeout(resolve, 0));

    await view.setQuery('movie');
    expect(container.textContent).toContain('Bravo Movie');
    expect(container.textContent).not.toContain('Alpha Movie');
  });

  it('does not retain the previous account catalog when the next load fails', async () => {
    const { view } = await openWith({ vod: [vod('v1', 'Alpha Movie')] });
    const a2: PlaylistEntry = {
      id: 'a2',
      name: 'A2',
      url: 'http://host/a',
      source: 'xtream',
      xtream: { username: 'u2', password: 'p2' },
    };
    catalogMock.loadAllVodStreams.mockRejectedValue(new Error('failed'));
    catalogMock.loadAllSeries.mockRejectedValue(new Error('failed'));

    await view.open(a2);
    await indexReady(view);
    await view.setQuery('movie');

    expect(container.textContent).not.toContain('Alpha Movie');
  });

  it('keeps movie search available when the series catalog fails', async () => {
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('v1', 'Alpha Movie')]);
    catalogMock.loadAllSeries.mockRejectedValue(new Error('failed'));
    const view = mkSearch(mkHandlers());

    await view.open(account);
    await indexReady(view);
    await view.setQuery('movie');

    expect(container.textContent).toContain('Alpha Movie');
  });
});

describe('Search (M3U-only, no account)', () => {
  async function openM3U() {
    const handlers = mkHandlers();
    const view = mkSearch(handlers);
    await view.open(null);
    return { view, handlers };
  }

  it('does not load a catalog for an M3U-only account', async () => {
    await openM3U();
    expect(catalogMock.loadAllVodStreams).not.toHaveBeenCalled();
    expect(catalogMock.loadAllSeries).not.toHaveBeenCalled();
  });

  it('renders channel results as the tile rail, with initials for a missing logo', async () => {
    playlistMock.channels = [chan('Alpha News'), chan('Beta News')];
    playlistMock.indexOf.mockImplementation((ch: { name: string }) => (ch.name === 'Alpha News' ? 0 : 1));
    const { view } = await openM3U();
    await view.setQuery('news');
    const rail = container.querySelector('.search-channel-rail');
    expect(rail?.querySelectorAll('.search-channel-tile').length).toBe(2);
    expect(rail?.closest('.catalog-rail')?.querySelector('.catalog-rail-title')?.textContent).toBe('Channels');
    expect(Array.from(rail?.querySelectorAll('.catalog-poster-empty') ?? [], el => el.textContent).sort())
      .toEqual(['A', 'B']);
    const cells = container.querySelectorAll<HTMLElement>('.search-virtual-rail-cell');
    expect(cells[0].style.left).toBe('0px');
    expect(cells[1].style.left).toBe('240px');
  });

  it('plays a channel tile on select', async () => {
    playlistMock.channels = [chan('Alpha News')];
    playlistMock.indexOf.mockReturnValue(3);
    const { view, handlers } = await openM3U();
    await view.setQuery('news');
    const row = container.querySelector('.search-channel-tile') as HTMLElement;
    row.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onPlayChannel).toHaveBeenCalledWith(3);
  });

  it('plays a channel tile on a pointer click', async () => {
    playlistMock.channels = [chan('Alpha News')];
    playlistMock.indexOf.mockReturnValue(5);
    const { handlers, view } = await openM3U();
    await view.setQuery('news');
    const row = container.querySelector('.search-channel-tile') as HTMLElement;
    const orig = document.elementFromPoint;
    document.elementFromPoint = () => row;
    container.dispatchEvent(new MouseEvent('click', { clientX: 100, clientY: 50, bubbles: true }));
    document.elementFromPoint = orig;
    expect(handlers.onPlayChannel).toHaveBeenCalledWith(5);
  });
});

describe('Search with worker-held catalog records', () => {
  const vodRef = { store: 'catalog-cache' as const, key: 'x1|vod_all', timestamp: 3 };
  const seriesRef = { store: 'catalog-cache' as const, key: 'x1|series_all', timestamp: 4 };

  function syncRecords(movies: unknown[], series: unknown[] = []): void {
    cacheMock.records.set('catalog-cache|x1|vod_all', { timestamp: 3, data: movies });
    cacheMock.records.set('catalog-cache|x1|series_all', { timestamp: 4, data: series });
    catalogMock.syncAllVodStreams.mockResolvedValue(vodRef);
    catalogMock.syncAllSeries.mockResolvedValue(seriesRef);
  }

  async function queryAnswers(): Promise<SearchQueryResponse[]> {
    const answers: SearchQueryResponse[] = [];
    workerMock.run.mock.calls.forEach(([task], call) => {
      if (task === 'search.query') answers.push(workerMock.run.mock.results[call].value as SearchQueryResponse);
    });
    return Promise.all(answers);
  }

  it('ranks the record in the worker and receives each shown item once', async () => {
    syncRecords([vod('10', 'Alpha Movie'), vod('11', 'Bravo Movie')], [ser('s1', 'Alpha Series')]);
    const { view, handlers } = await openWith();

    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha Movie');
    expect(container.textContent).toContain('Alpha Series');
    expect(container.textContent).not.toContain('Bravo Movie');
    await view.setQuery('movie');
    expect(container.textContent).toContain('Bravo Movie');
    await view.setQuery('alpha');

    expect(catalogMock.loadAllVodStreams).not.toHaveBeenCalled();
    expect(catalogMock.loadAllSeries).not.toHaveBeenCalled();
    expect(workerMock.run.mock.calls.some(([task, payload]) =>
      task === 'search.index' && ['movies', 'series']
        .indexOf((payload as SearchIndexRequest).chunk?.source ?? '') >= 0)).toBe(false);
    const sent = (await queryAnswers()).map(answer => [
      answer.items?.movies.map(([index]) => index),
      answer.items?.series.map(([index]) => index),
    ]);
    expect(sent).toEqual([[[0], [0]], [[1], []], [[], []]]);

    const movie = container.querySelector('.catalog-tile[data-stream-id="10"]') as HTMLElement;
    movie.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onOpenMovie).toHaveBeenCalledWith(account, expect.objectContaining({ streamId: '10' }));
  });

  it('reuses the worker\'s record index when Search reopens before idle termination', async () => {
    playlistMock.channels = [chan('Alpha')];
    syncRecords([vod('10', 'Alpha Movie')]);
    const { view } = await openWith();
    const resets = (): number => workerMock.run.mock.calls.filter(
      ([task, payload]) => task === 'search.index' && (payload as SearchIndexRequest).reset,
    ).length;
    const initialResets = resets();

    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    view.deactivate();
    await view.open(account);
    await view.setQuery('alpha');

    expect(resets()).toBe(initialResets);
    expect(diagEvents(info, 'search.index.ready'))
      .toEqual([expect.stringContaining('mode=reused channels=1 programmes=0')]);
    info.mockRestore();
    expect(catalogMock.syncAllVodStreams).toHaveBeenCalledTimes(1);
    expect(catalogMock.loadAllVodStreams).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Alpha Movie');
  });

  it('keeps the worker record results when a query expansion fails', async () => {
    syncRecords([vod('10', 'Zorb Movie')]);
    llmMock.isReady.mockReturnValue(true);
    llmMock.run.mockResolvedValue({
      value: { alternatives: [{ text: 'quix', lang: 'l1', kind: 'translation' }] }, dropped: 0, cached: false,
    });
    const { view } = await openWith();
    await view.setQuery('zorb');
    expect(container.textContent).toContain('Zorb Movie');

    // The worker is lost and cannot be rebuilt before the alternatives arrive.
    workerMock.restart();
    const originalRun = workerMock.run.getMockImplementation()!;
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      if (task === 'search.index' && payload.reset) throw new Error('App worker failed');
      return originalRun(task, payload);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await vi.waitFor(() => expect(diagEvents(error, 'search.worker.recovery.failed')).toHaveLength(1), { timeout: 3000 });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(container.textContent).toContain('Zorb Movie');
    } finally {
      workerMock.run.mockImplementation(originalRun);
    }
  });

  it('sends the parental rules with the record, so the worker leaves hidden items out', async () => {
    syncRecords([vod('10', 'Alpha Movie'), vod('11', 'Alpha Sequel')]);
    vi.spyOn(ParentalControlService, 'catalogConcealment').mockImplementation(kind => kind === 'vod'
      ? {
        sourceApproved: true,
        lockedCategories: [],
        allowedItems: [],
        protectedItems: ['11'],
        uncategorizedLocked: false,
      }
      : null);
    const { view } = await openWith();

    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha Movie');
    expect(container.textContent).not.toContain('Alpha Sequel');
    vi.mocked(ParentalControlService.catalogConcealment).mockRestore();
  });

  it('loads and posts the list when the worker cannot read the record', async () => {
    syncRecords([]);
    cacheMock.records.delete('catalog-cache|x1|vod_all');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });

    await view.setQuery('alpha');
    expect(catalogMock.loadAllVodStreams).toHaveBeenCalledTimes(1);
    expect(catalogMock.loadAllSeries).not.toHaveBeenCalled();
    // Syncing again returned the same reference, so the worker is not asked to read it again.
    expect(catalogMock.syncAllVodStreams).toHaveBeenCalledTimes(2);
    expect(workerMock.run.mock.calls.filter(([task, payload]) =>
      task === 'search.index' && (payload as SearchIndexRequest).catalogMovies)).toHaveLength(1);
    expect(namePosts('Alpha Movie')).toHaveLength(1);
    expect(container.textContent).toContain('Alpha Movie');
  });

  it('posts the list without waiting for an unreadable record to be cleaned up', async () => {
    syncRecords([]);
    cacheMock.records.delete('catalog-cache|x1|vod_all');
    cacheMock.discard.mockImplementationOnce(() => new Promise(() => undefined));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });

    await view.setQuery('alpha');
    expect(cacheMock.discard).toHaveBeenCalledWith('x1|vod_all', vodRef.timestamp);
    expect(namePosts('Alpha Movie')).toHaveLength(1);
    expect(container.textContent).toContain('Alpha Movie');
  });

  it('reports a failed cleanup of an unreadable record and still posts the list', async () => {
    syncRecords([]);
    cacheMock.records.delete('catalog-cache|x1|vod_all');
    cacheMock.discard.mockRejectedValueOnce(new Error('cleanup failed'));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });

    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha Movie');
    await vi.waitFor(() => expect(diagEvents(warn, 'search.worker.cache.discard.failed'))
      .toEqual([expect.stringContaining('source=movies')]));
  });

  it('syncs an unreadable record again so the worker reads it instead of the page', async () => {
    syncRecords([]);
    cacheMock.records.delete('catalog-cache|x1|vod_all');
    catalogMock.syncAllVodStreams.mockResolvedValueOnce(vodRef).mockImplementation(async () => {
      cacheMock.records.set('catalog-cache|x1|vod_all', { timestamp: 5, data: [vod('10', 'Alpha Movie')] });
      return { ...vodRef, timestamp: 5 };
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { view } = await openWith();

    await view.setQuery('alpha');
    expect(catalogMock.loadAllVodStreams).not.toHaveBeenCalled();
    expect(namePosts('Alpha Movie')).toHaveLength(0);
    expect(container.textContent).toContain('Alpha Movie');
  });

  it('shares one fallback between two indexings that both lost the record', async () => {
    syncRecords([vod('10', 'Alpha Movie')]);
    const { view } = await openWith();
    const internals = engineOf(view) as {
      workerSession: number;
      vodRecord: { record: typeof vodRef } | null;
      indexCatalog(sessionId: number, movies: boolean, series: boolean): Promise<boolean>;
    };
    // A reference the worker has not kept, to a record evicted since.
    internals.vodRecord!.record = { ...vodRef, timestamp: 4 };
    cacheMock.records.delete('catalog-cache|x1|vod_all');
    let release = (): void => {};
    const synced = new Promise<void>(resolve => { release = resolve; });
    catalogMock.syncAllVodStreams.mockImplementation(async () => {
      await synced;
      cacheMock.records.set('catalog-cache|x1|vod_all', { timestamp: 5, data: [vod('10', 'Alpha Movie')] });
      return { ...vodRef, timestamp: 5 };
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const session = internals.workerSession;
    const syncs = catalogMock.syncAllVodStreams.mock.calls.length;

    // The second indexing loses the record while the first one syncs it again.
    const first = internals.indexCatalog(session, true, false);
    await vi.waitFor(() => expect(catalogMock.syncAllVodStreams).toHaveBeenCalledTimes(syncs + 1));
    const reads = workerMock.run.mock.calls.length;
    const second = internals.indexCatalog(session, true, false);
    await vi.waitFor(() => expect(workerMock.run.mock.calls.length).toBeGreaterThan(reads));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    release();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(catalogMock.syncAllVodStreams).toHaveBeenCalledTimes(syncs + 1);
    expect(catalogMock.loadAllVodStreams).not.toHaveBeenCalled();
    expect(namePosts('Alpha Movie')).toHaveLength(0);
  });

  it('stops loading a stand-in list when Search closes', async () => {
    syncRecords([]);
    cacheMock.records.delete('catalog-cache|x1|vod_all');
    let signal: AbortSignal | undefined;
    catalogMock.loadAllVodStreams.mockImplementation((_account: unknown, given?: AbortSignal) => {
      signal = given;
      return new Promise(() => undefined);
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const view = mkSearch(mkHandlers());
    await view.open(account);
    await vi.waitFor(() => expect(signal).toBeDefined());
    view.deactivate();
    expect(signal!.aborted).toBe(true);
  });

  it('holds no stand-in list that lands after Search closed', async () => {
    syncRecords([]);
    cacheMock.records.delete('catalog-cache|x1|vod_all');
    const movies = [vod('10', 'Alpha Movie')];
    let land!: (list: unknown[]) => void;
    catalogMock.loadAllVodStreams.mockReturnValue(new Promise(resolve => { land = resolve; }));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const view = mkSearch(mkHandlers());
    await view.open(account);
    await vi.waitFor(() => expect(catalogMock.loadAllVodStreams).toHaveBeenCalled());

    view.deactivate();
    // A cached list is served at once, whatever the abort.
    land(movies);
    for (let i = 0; i < 20; i++) await Promise.resolve();

    expect(retains(view, movies)).toBe(false);
  });

  it('keeps indexing a stand-in list a catalog refresh landed while Search is open', async () => {
    syncRecords([]);
    cacheMock.records.delete('catalog-cache|x1|vod_all');
    let land!: (list: unknown[]) => void;
    catalogMock.loadAllVodStreams.mockReturnValue(new Promise(resolve => { land = resolve; }));
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const view = mkSearch(mkHandlers());
    await view.open(account);
    await vi.waitFor(() => expect(catalogMock.loadAllVodStreams).toHaveBeenCalled());

    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;
    refreshed('x1|vod_all');
    land([vod('10', 'Alpha Movie')]);
    await indexReady(view);
    await view.setQuery('alpha');

    expect(diagEvents(warn, 'search.index.lost')).toEqual([]);
    expect(container.textContent).toContain('Alpha Movie');
  });

  it('holds no page list the worker last served once a refresh moved it to a record', async () => {
    playlistMock.channels = [chan('Alpha')];
    const movies = [vod('10', 'Alpha Movie')];
    const { view } = await openWith({ vod: movies });
    expect(retains(view, movies[0])).toBe(true);
    syncRecords([vod('10', 'Alpha Movie')], [ser('s1', 'Alpha Show')]);
    // The series record can't be read, so its list loads on the page, slowly.
    cacheMock.records.delete('catalog-cache|x1|series_all');
    catalogMock.loadAllSeries.mockReturnValue(new Promise(() => undefined));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const internals = engineOf(view) as { indexedVod: unknown[]; allVod: unknown[] };
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string) => void;

    refreshed('x1|vod_all');
    await vi.waitFor(() => expect(catalogMock.loadAllSeries).toHaveBeenCalledTimes(2));
    expect(internals.indexedVod).toBe(internals.allVod);
    view.deactivate();

    expect(retains(view, movies[0])).toBe(false);
  });

  it('does not adopt a list that a newer refresh replaced while the worker read it', async () => {
    syncRecords([vod('10', 'Alpha Movie')]);
    const { view } = await openWith();
    const internals = engineOf(view) as {
      workerSession: number;
      allVod: unknown[];
      indexedVod: unknown[];
      indexCatalog(sessionId: number, movies: boolean, series: boolean): Promise<boolean>;
    };
    const originalRun = workerMock.run.getMockImplementation()!;
    let resume: (() => void) | null = null;
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      if (task === 'search.index' && payload.catalogMovies) await new Promise<void>(done => { resume = done; });
      return originalRun(task, payload);
    });
    try {
      const sentinel: unknown[] = [];
      internals.indexedVod = sentinel;
      const pending = internals.indexCatalog(internals.workerSession, true, false);
      await vi.waitFor(() => expect(resume).not.toBeNull());
      internals.allVod = [];
      resume!();
      await pending;
      expect(internals.indexedVod).toBe(sentinel);
    } finally {
      workerMock.run.mockImplementation(originalRun);
    }
  });

  it('keeps the catalog answer only when the same query fails', async () => {
    syncRecords([vod('10', 'Alpha Movie'), vod('11', 'Bravo Movie')]);
    const { view } = await openWith();
    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha Movie');

    const originalRun = workerMock.run.getMockImplementation()!;
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      if (task === 'search.query' || (task === 'search.index' && payload.reset)) throw new Error('App worker failed');
      return originalRun(task, payload);
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await view.setQuery('alpha');
      expect(container.textContent).toContain('Alpha Movie');

      await view.setQuery('bravo');
      expect(container.textContent).not.toContain('Alpha Movie');
    } finally {
      workerMock.run.mockImplementation(originalRun);
    }
  });

  it('starts a new epoch once superseded queries left many items behind', async () => {
    const per = CONFIG.SEARCH.RESULTS;
    const groups = CONFIG.SEARCH.DELIVERED_KEEP / per + 2;
    syncRecords(Array.from({ length: groups * per }, (_, i) => (
      vod(String(i), `Q${String.fromCharCode(97 + Math.floor(i / per))}z ${String(i)}`)
    )));
    const { view } = await openWith();
    for (let group = 0; group < groups; group++) {
      await view.setQuery(`q${String.fromCharCode(97 + group)}z`);
    }
    const reported = workerMock.run.mock.calls
      .filter(([task]) => task === 'search.query')
      .map(([, payload]) => (payload as { delivered?: { movies: number } }).delivered?.movies ?? 0);
    expect(Math.max(...reported)).toBeLessThanOrEqual(CONFIG.SEARCH.DELIVERED_KEEP);
    expect(reported).toContain(-1);
  });

  it('reports no delivered items after Search closes', async () => {
    syncRecords([vod('10', 'Alpha Movie')]);
    const { view } = await openWith();
    await view.setQuery('alpha');
    view.deactivate();
    await view.open(account, 'alpha');
    await view.setQuery('alpha');
    const queries = workerMock.run.mock.calls
      .filter(([task]) => task === 'search.query')
      .map(([, payload]) => (payload as { delivered?: { epoch: number } }).delivered?.epoch);
    expect(queries[queries.length - 1]).toBe(-1);
    expect(container.textContent).toContain('Alpha Movie');
  });

  it('reports no delivered items to a worker that did not send them', async () => {
    syncRecords([vod('10', 'Alpha Movie')]);
    const { view } = await openWith();
    await view.setQuery('alpha');
    const before = workerMock.run.mock.calls.length;

    workerMock.restart();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await view.setQuery('alph');
    const first = workerMock.run.mock.calls.slice(before).find(([task]) => task === 'search.query');
    expect((first?.[1] as { delivered?: { epoch: number } }).delivered?.epoch).toBe(-1);
    expect(container.textContent).toContain('Alpha Movie');
  });

  it('reads the record again when a new worker lost the index', async () => {
    syncRecords([vod('10', 'Alpha Movie')]);
    const { view } = await openWith();
    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha Movie');

    workerMock.restart();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await view.setQuery('alph');

    expect(container.textContent).toContain('Alpha Movie');
    expect(catalogMock.loadAllVodStreams).not.toHaveBeenCalled();
    expect(workerMock.run.mock.calls.filter(([task, payload]) =>
      task === 'search.index' && (payload as SearchIndexRequest).catalogMovies)).toHaveLength(2);
  });
});

describe('Search program translation', () => {
  const hour = 60 * 60 * 1000;
  const sentTitles = () => translateMock.mock.calls.map(([items]) => items.map(item => item.title).sort());
  const titles = () => Array.from(container.querySelectorAll('.search-program-title'), el => el.textContent).sort();
  const settle = () => new Promise(resolve => setTimeout(resolve, TRANSLATION_DWELL_MS + 50));

  beforeEach(() => {
    resetProgramTranslationForTests();
    llmMock.isReady.mockImplementation((feature?: string) => feature === 'epg-translation');
    playlistMock.channels = [chan('Alpha'), chan('Bravo')];
    epgMock.programmes = {
      Alpha: [prog('Evening Report', Date.now() + hour, Date.now() + 2 * hour)],
      Bravo: [prog('Late Report', Date.now() + 3 * hour, Date.now() + 4 * hour)],
    };
  });
  afterEach(() => resetProgramTranslationForTests());

  it('translates the program rows on screen in one request once typing settles', async () => {
    ProgramTranslation.toggle();
    const { view } = await openWith();
    for (const query of ['r', 're', 'rep', 'report']) await view.setQuery(query);
    expect(translateMock).not.toHaveBeenCalled();

    await settle();
    expect(sentTitles()).toEqual([['Evening Report', 'Late Report']]);
    await vi.waitFor(() => expect(titles()).toEqual(['Evening Report (de)', 'Late Report (de)']));
    expect(container.querySelectorAll('.search-program-title .ai-icon.is-title-mark')).toHaveLength(2);
  });

  it('sends nothing for results a pending query has taken off the screen', async () => {
    ProgramTranslation.toggle();
    const { view } = await openWith();
    await view.setQuery('report');
    const hold = holdWorkerTask(task => task === 'search.query');
    const late = view.setQuery('late');
    await settle();
    expect(translateMock).not.toHaveBeenCalled();

    hold.release();
    await late;
    hold.restore();
    await settle();
    expect(sentTitles()).toEqual([['Late Report']]);
  });

  it('shows a translation it already has without asking again', async () => {
    ProgramTranslation.toggle();
    const { view } = await openWith();
    await view.setQuery('report');
    await settle();
    await vi.waitFor(() => expect(titles()).toEqual(['Evening Report (de)', 'Late Report (de)']));

    await view.setQuery('late');
    expect(titles()).toEqual(['Late Report (de)']);
    await settle();
    expect(translateMock).toHaveBeenCalledTimes(1);
  });

  it('sends nothing while translation is off or once Search closes', async () => {
    const { view } = await openWith();
    await view.setQuery('report');
    await settle();
    expect(translateMock).not.toHaveBeenCalled();
    expect(container.querySelector('.search-program-title .ai-icon')).toBeNull();

    ProgramTranslation.toggle();
    await view.setQuery('late');
    view.deactivate();
    await settle();
    expect(translateMock).not.toHaveBeenCalled();
  });
});

describe('Search AI search', () => {
  const filter = (patch: Partial<AskFilter>): AskFilter => ({
    types: [], keywords: [], groups: [], categories: [], genres: [],
    time: 'any', fromHour: -1, toHour: -1, ...patch,
  });
  const reply = (patch: Partial<AskFilter>): AskReply => ({ filter: filter(patch), dropped: 0, cached: false });
  const grouped = (name: string, group: string) => ({ ...chan(name), group });
  const hour = 60 * 60 * 1000;

  async function openReady(withAccount = false) {
    llmMock.isReady.mockImplementation((feature?: string) => feature === 'search-ask');
    const handlers = mkHandlers();
    const view = mkSearch(handlers);
    if (withAccount) {
      catalogMock.loadAllVodStreams.mockResolvedValue([]);
      catalogMock.loadAllSeries.mockResolvedValue([]);
    }
    await view.open(withAccount ? account : null);
    await indexReady(view);
    return { view, handlers };
  }

  const askButton = () => container.querySelector<HTMLElement>('[data-search-ask]');

  function pressAsk(view: Search): void {
    askButton()!.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
  }

  async function asked(view: Search, state: string): Promise<void> {
    void view;
    await vi.waitFor(() => {
      expect(container.querySelector('.search-ask')?.getAttribute('data-search-ask-state')).toBe(state);
    });
  }

  it('offers AI search for any query, with or without results, and sends nothing while typing', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openReady();
    await view.setQuery('alpha');
    expect(container.querySelector('.search-channel-tile')).not.toBeNull();
    expect(askButton()?.textContent).toContain('alpha');
    await view.setQuery('zulu');
    expect(container.textContent).toContain('No results found.');
    expect(askButton()).not.toBeNull();
    expect(askMock).not.toHaveBeenCalled();

    llmMock.isReady.mockReturnValue(false);
    await view.setQuery('alpha bravo');
    expect(askButton()).toBeNull();
  });

  for (const workerLost of [false, true]) {
    it(`keeps shown AI results across leaving and resuming Search${workerLost ? ' on a new worker' : ''}`, async () => {
      const now = Date.now();
      playlistMock.channels = [grouped('ch1', 'Group A'), grouped('ch2', 'Group B')];
      playlistMock.indexOf.mockImplementation((ch: { name: string }) => (ch.name === 'ch1' ? 0 : 1));
      epgMock.programmes = {
        ch1: [prog('Alpha Cup', now + hour, now + 2 * hour)],
        ch2: [prog('Alpha News', now + hour, now + 2 * hour)],
      };
      askMock.mockResolvedValue(reply({ types: ['program'], groups: ['Group A'], keywords: ['alpha'] }));
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const { view } = await openReady();
      await view.setQuery('alpha');
      pressAsk(view);
      await asked(view, 'shown');
      const rows = () => Array.from(container.querySelectorAll('.search-program-title'), el => el.textContent);
      expect(rows()).toEqual(['Alpha Cup']);

      view.deactivate();
      if (workerLost) workerMock.terminate();
      await view.resume(null);
      await indexReady(view);
      await asked(view, 'shown');
      await vi.waitFor(() => expect(rows()).toEqual(['Alpha Cup']));
      expect(askMock).toHaveBeenCalledTimes(1);

      view.handleAction('back');
      await asked(view, 'idle');
      await vi.waitFor(() => expect(rows()).toEqual(['Alpha Cup', 'Alpha News']));
    });
  }

  it('filters the programs the page index holds, without copying the guide again', async () => {
    const now = Date.now();
    playlistMock.channels = [grouped('ch1', 'Group A'), grouped('ch2', 'Group B')];
    playlistMock.indexOf.mockImplementation((ch: { name: string }) => (ch.name === 'ch1' ? 0 : 1));
    epgMock.programmes = {
      ch1: [prog('Alpha Cup', now + hour, now + 2 * hour), prog('Bravo Cup', now + 2 * hour, now + 3 * hour)],
      ch2: [prog('Alpha News', now + hour, now + 2 * hour)],
    };
    // An offset guide channel outside the service's cache is copied on every scan.
    const scan = vi.spyOn(epgMock, 'scanProgrammes')
      .mockImplementation(id => epgMock.published[id]?.map(programme => ({ ...programme })) ?? null);
    const unshifted = vi.spyOn(epgMock, 'getUnshiftedProgrammes')
      .mockImplementation(id => ({ programmes: epgMock.published[id].slice(), offsetMs: 0 }));
    askMock.mockResolvedValue(reply({ types: ['program'], groups: ['Group A'] }));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const { view } = await openReady();
      await view.setQuery('cup');
      const scans = scan.mock.calls.length;
      expect(scans).toBeGreaterThan(0);

      pressAsk(view);
      await asked(view, 'shown');

      expect(Array.from(container.querySelectorAll('.search-program-title'), el => el.textContent))
        .toEqual(['Alpha Cup', 'Bravo Cup']);
      expect(scan.mock.calls.length).toBe(scans);
    } finally {
      unshifted.mockRestore();
      scan.mockRestore();
    }
  });

  it('shows the filtered programs with the filter, and Back returns to all results', async () => {
    const now = Date.now();
    playlistMock.channels = [grouped('ch1', 'Group A'), grouped('ch2', 'Group B')];
    playlistMock.indexOf.mockImplementation((ch: { name: string }) => (ch.name === 'ch1' ? 0 : 1));
    epgMock.programmes = {
      ch1: [prog('Alpha Cup', now + hour, now + 2 * hour)],
      ch2: [prog('Alpha News', now + hour, now + 2 * hour)],
    };
    askMock.mockResolvedValue(reply({ types: ['program'], groups: ['Group A'], keywords: ['alpha'] }));
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { view, handlers } = await openReady();
    await view.setQuery('alpha news ch2');
    expect(container.textContent).toContain('Alpha News');

    pressAsk(view);
    await asked(view, 'shown');
    const [query, types, vocabulary, signal] = askMock.mock.calls[0] as [string, string[], { groups: string[]; genres: string[] }, AbortSignal];
    expect(query).toBe('alpha news ch2');
    expect(types).toEqual(['channel', 'program']);
    expect(vocabulary.groups.sort()).toEqual(['Group A', 'Group B']);
    expect(vocabulary.genres).toEqual(['Drama']);
    expect(signal.aborted).toBe(false);
    expect(container.querySelector('.search-ask-summary')?.textContent)
      .toBe('AI search · Group A · “alpha”');
    const rows = Array.from(container.querySelectorAll('.search-program-title'), el => el.textContent);
    expect(rows).toEqual(['Alpha Cup']);
    // A program that has not started yet offers its reminder, as any search result does.
    expect(container.querySelector('.search-program-action')?.textContent).toBe('Set reminder');
    expect(diagEvents(info, 'search.ask.outcome')).toEqual([expect.stringContaining(
      'outcome=results types=1 filters=1 time=any keywords=1 dropped=0 cached=0 results=1',
    )]);
    info.mockRestore();

    view.handleAction('back');
    expect(handlers.onBack).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha News'));
    expect(container.querySelector('.search-ask-summary')).toBeNull();
    expect(askButton()?.dataset.searchAsk).toBe('run');
    view.handleAction('back');
    expect(handlers.onBack).toHaveBeenCalledTimes(1);
  });

  it('drops a reply that arrives after the query changed', async () => {
    playlistMock.channels = [grouped('ch1', 'Group A')];
    let answer!: (value: AskReply) => void;
    askMock.mockImplementation(() => new Promise<AskReply>(resolve => { answer = resolve; }));
    const { view } = await openReady();
    await view.setQuery('alpha bravo');
    pressAsk(view);
    await asked(view, 'loading');
    await vi.waitFor(() => expect(askMock).toHaveBeenCalled());
    const signal = askMock.mock.calls[0][3] as AbortSignal;

    await view.setQuery('alpha bravo charlie');
    expect(signal.aborted).toBe(true);
    answer(reply({ groups: ['Group A'] }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(container.querySelector('.search-ask')?.getAttribute('data-search-ask-state')).toBe('idle');
    expect(container.querySelector('.search-ask-summary')).toBeNull();
  });

  it('keeps all results and says so when the daily AI limit is reached', async () => {
    playlistMock.channels = [chan('Alpha Tonight Show')];
    askMock.mockRejectedValue(new LlmError('cap', 'Daily cap reached'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { view } = await openReady();
    await view.setQuery('alpha tonight show');
    pressAsk(view);
    await asked(view, 'failed');
    expect(container.querySelector('.search-ask-note')?.textContent).toBe('Daily AI limit reached. Showing all results.');
    expect(container.querySelector('.search-channel-tile')).not.toBeNull();
    expect(diagEvents(warn, 'search.ask.outcome')).toEqual([expect.stringContaining('outcome=failed reason=cap')]);
    warn.mockRestore();
  });

  it('says the daily AI limit is reached when the AI server\'s quota is spent', async () => {
    playlistMock.channels = [chan('Alpha Tonight Show')];
    askMock.mockRejectedValue(new LlmError('quota', 'HTTP 429', 429));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { view } = await openReady();
    await view.setQuery('alpha tonight show');
    pressAsk(view);
    await asked(view, 'failed');
    expect(container.querySelector('.search-ask-note')?.textContent).toBe('Daily AI limit reached. Showing all results.');
    warn.mockRestore();
  });

  it('searches each keyword when nothing else narrows the results', async () => {
    playlistMock.channels = [chan('Alpha'), chan('Bravo'), chan('Charlie')];
    playlistMock.indexOf.mockImplementation((ch: { name: string }) => ['Alpha', 'Bravo', 'Charlie'].indexOf(ch.name));
    askMock.mockResolvedValue(reply({ keywords: ['bravo', 'alpha'] }));
    const { view } = await openReady();
    await view.setQuery('alpha or bravo');
    pressAsk(view);
    await asked(view, 'shown');
    const tiles = Array.from(container.querySelectorAll('.search-channel-tile .catalog-tile-name'), el => el.textContent);
    expect(tiles).toEqual(['Bravo', 'Alpha']);
    const keywordQueries = workerMock.run.mock.calls
      .filter(([task, payload]) => task === 'search.query' && ['bravo', 'alpha'].indexOf((payload as SearchQueryRequest).query) >= 0)
      .map(([, payload]) => (payload as SearchQueryRequest).strict);
    expect(keywordQueries).toEqual([true, true]);
  });

  it('lists movies of the named categories from the catalog Search holds', async () => {
    catalogMock.loadVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' }]);
    catalogMock.loadSeriesCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
    askMock.mockResolvedValue(reply({ types: ['movie', 'series'], categories: ['Cat A'] }));
    llmMock.isReady.mockImplementation((feature?: string) => feature === 'search-ask');
    const { view } = await openWith({
      vod: [vod('10', 'Alpha Movie'), { ...vod('11', 'Bravo Movie'), categoryId: '2' }],
      series: [ser('20', 'Alpha Series')],
    });
    await view.setQuery('cat a films');
    pressAsk(view);
    await asked(view, 'shown');
    expect((askMock.mock.calls[0][2] as { categories: string[] }).categories).toEqual(['Cat A', 'Cat B']);
    expect(catalogMock.loadVodStreams).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Alpha Movie');
    expect(container.textContent).toContain('Alpha Series');
    expect(container.textContent).not.toContain('Bravo Movie');
  });

  it('loads a named category on the TV when the worker\'s whole list lacks it', async () => {
    catalogMock.loadVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' }]);
    catalogMock.loadSeriesCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
    cacheMock.records.set('catalog-cache|x1|vod_all', {
      timestamp: 3, data: [vod('10', 'Alpha Movie')], state: { complete: false, refreshAfter: 0 },
    });
    cacheMock.records.set('catalog-cache|x1|series_all', { timestamp: 4, data: [] });
    catalogMock.syncAllVodStreams.mockResolvedValue({ store: 'catalog-cache', key: 'x1|vod_all', timestamp: 3 });
    catalogMock.syncAllSeries.mockResolvedValue({ store: 'catalog-cache', key: 'x1|series_all', timestamp: 4 });
    catalogMock.loadVodStreams.mockImplementationOnce(async (_account: unknown, id: string) => (
      id === '2' ? [{ ...vod('11', 'Bravo Movie'), categoryId: '2' }] : []
    ));
    askMock.mockResolvedValue(reply({ types: ['movie'], categories: ['Cat B'] }));
    llmMock.isReady.mockImplementation((feature?: string) => feature === 'search-ask');
    const { view } = await openWith();
    await view.setQuery('cat b films');
    pressAsk(view);
    await asked(view, 'shown');
    expect(catalogMock.loadVodStreams.mock.calls.map(call => call[1])).toEqual(['2']);
    expect(container.textContent).toContain('Bravo Movie');
    expect(container.textContent).not.toContain('Alpha Movie');
  });

  it('loads a named category on the TV when the list it loaded itself lacks categories', async () => {
    catalogMock.loadVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' }]);
    catalogMock.loadSeriesCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
    const partial = [vod('10', 'Alpha Movie')];
    catalogMock.isPartialCatalogList.mockImplementation(list => list === partial);
    onTestFinished(() => { catalogMock.isPartialCatalogList.mockImplementation(() => false); });
    catalogMock.loadVodStreams.mockImplementationOnce(async (_account: unknown, id: string) => (
      id === '2' ? [{ ...vod('11', 'Bravo Movie'), categoryId: '2' }] : []
    ));
    askMock.mockResolvedValue(reply({ types: ['movie'], categories: ['Cat B'] }));
    llmMock.isReady.mockImplementation((feature?: string) => feature === 'search-ask');
    const { view } = await openWith({ vod: partial });
    await view.setQuery('cat b films');
    pressAsk(view);
    await asked(view, 'shown');
    expect(catalogMock.loadVodStreams.mock.calls.map(call => call[1])).toEqual(['2']);
    expect(container.textContent).toContain('Bravo Movie');
  });

  it('never names a locked group or its guide to the AI, even in lock mode', async () => {
    const now = Date.now();
    playlistMock.channels = [grouped('ch1', 'Group A'), grouped('ch2', 'Group B')];
    epgMock.programmes = {
      ch1: [{ ...prog('Alpha Cup', now + hour, now + 2 * hour), category: 'Genre A' }],
      ch2: [{ ...prog('Alpha Late', now + hour, now + 2 * hour), category: 'Genre B' }],
    };
    const enabled = vi.spyOn(ParentalControlService, 'enabled', 'get').mockReturnValue(true);
    const protects = vi.spyOn(ParentalControlService, 'protects').mockImplementation(request => (
      (request as { label?: string }).label === 'ch2'
    ));
    askMock.mockResolvedValue(reply({ groups: ['Group A'] }));
    try {
      const { view } = await openReady();
      await view.setQuery('alpha tonight');
      pressAsk(view);
      await asked(view, 'shown');
      const vocabulary = askMock.mock.calls[0][2] as { groups: string[]; genres: string[] };
      expect(vocabulary.groups).toEqual(['Group A']);
      expect(vocabulary.genres).toEqual(['Genre A']);
    } finally {
      enabled.mockRestore();
      protects.mockRestore();
    }
  });

  it('names no group of a source locked again since the last AI search', async () => {
    const now = Date.now();
    playlistMock.channels = [grouped('ch1', 'Group A'), grouped('ch2', 'Group B')];
    epgMock.programmes = {
      ch1: [{ ...prog('Alpha Cup', now + hour, now + 2 * hour), category: 'Genre A' }],
      ch2: [{ ...prog('Alpha Late', now + hour, now + 2 * hour), category: 'Genre B' }],
    };
    let relocked = false;
    const enabled = vi.spyOn(ParentalControlService, 'enabled', 'get').mockReturnValue(true);
    const approved = vi.spyOn(ParentalControlService, 'approvedSources', 'get')
      .mockImplementation(() => (relocked ? [] : ['s1']));
    const protects = vi.spyOn(ParentalControlService, 'protects').mockImplementation(request => (
      relocked && (request as { label?: string }).label === 'ch2'
    ));
    askMock.mockResolvedValue(reply({ groups: ['Group A'] }));
    try {
      const { view } = await openReady();
      await view.setQuery('alpha tonight');
      pressAsk(view);
      await asked(view, 'shown');
      expect((askMock.mock.calls[0][2] as { groups: string[] }).groups.sort()).toEqual(['Group A', 'Group B']);
      relocked = true;
      await view.setQuery('alpha later');
      pressAsk(view);
      await vi.waitFor(() => expect(askMock).toHaveBeenCalledTimes(2));
      const vocabulary = askMock.mock.calls[1][2] as { groups: string[]; genres: string[] };
      expect(vocabulary.groups).toEqual(['Group A']);
      expect(vocabulary.genres).toEqual(['Genre A']);
    } finally {
      enabled.mockRestore();
      approved.mockRestore();
      protects.mockRestore();
    }
  });

  it('plays the right channel after the channel list changes under AI results', async () => {
    const now = Date.now();
    const ch1 = grouped('ch1', 'Group A');
    const ch2 = grouped('ch2', 'Group B');
    playlistMock.channels = [ch1, ch2];
    playlistMock.indexOf.mockImplementation((ch: { name: string }) => (
      (playlistMock.channels as Array<{ name: string }>).findIndex(item => item.name === ch.name)
    ));
    epgMock.programmes = { ch2: [prog('Bravo Live', now - hour, now + hour)] };
    askMock.mockResolvedValue(reply({ types: ['program'], groups: ['Group B'] }));
    const { view, handlers } = await openReady();
    await view.setQuery('group b now');
    pressAsk(view);
    await asked(view, 'shown');
    expect(container.querySelector('.search-program-title')?.textContent).toBe('Bravo Live');

    playlistMock.channels = [ch2, ch1];
    await view.refreshChannels();
    await vi.waitFor(() => {
      expect(container.querySelector('.search-program-row')?.getAttribute('data-key')).toMatch(/^p:0:/);
    });
    expect(askMock).toHaveBeenCalledTimes(1);
    const row = container.querySelector('.search-program-row') as HTMLElement;
    row.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await vi.waitFor(() => expect(handlers.onPlayChannel).toHaveBeenCalledWith(0, undefined));
  });

  it('shows the right channels when the list changes while the AI search runs', async () => {
    const alpha = chan('Alpha');
    const bravo = chan('Bravo');
    playlistMock.channels = [alpha, bravo];
    playlistMock.indexOf.mockImplementation((ch: { name: string }) => (
      (playlistMock.channels as Array<{ name: string }>).findIndex(item => item.name === ch.name)
    ));
    askMock.mockResolvedValue(reply({ types: ['channel'], keywords: ['alpha'] }));
    const { view, handlers } = await openReady();
    const run = workerMock.run.getMockImplementation()!;
    onTestFinished(() => { workerMock.run.mockImplementation(run); });
    let swapped = false;
    workerMock.run.mockImplementation(async (task: string, payload: unknown) => {
      const answer = await run(task, payload);
      if (!swapped && task === 'search.query' && (payload as SearchQueryRequest).query === 'alpha') {
        swapped = true;
        playlistMock.channels = [bravo, alpha];
        // The new list is indexed and searched again before this answer lands.
        await view.refreshChannels();
      }
      return answer;
    });
    await view.setQuery('alpha first channel');
    pressAsk(view);
    await asked(view, 'shown');
    const tiles = Array.from(container.querySelectorAll('.search-channel-tile'));
    expect(tiles.map(tile => tile.querySelector('.catalog-tile-name')?.textContent)).toEqual(['Alpha']);
    tiles[0].dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onPlayChannel).toHaveBeenCalledWith(1);
  });

  it('drops shown AI hits when neither normal nor AI search can refresh them', async () => {
    playlistMock.channels = [chan('Alpha')];
    askMock.mockResolvedValue(reply({ types: ['channel'], keywords: ['alpha'] }));
    const { view } = await openReady();
    await view.setQuery('alpha first channel');
    pressAsk(view);
    await asked(view, 'shown');
    expect(container.querySelector('.search-channel-tile')).not.toBeNull();
    const run = workerMock.run.getMockImplementation()!;
    onTestFinished(() => { workerMock.run.mockImplementation(run); });
    workerMock.run.mockImplementation(async (task: string, payload: unknown) =>
      task === 'search.query' ? null : run(task, payload));
    await view.setQuery('alpha first channel');
    expect(container.querySelector('.search-channel-tile')).toBeNull();
    expect(container.textContent).toContain('Search failed. Try again.');
    expect(container.textContent).not.toContain('Showing all results.');
  });

  it('reports AI failure instead of ranking keywords on the page when recovery fails', async () => {
    const alpha = chan('Alpha');
    playlistMock.channels = [alpha, chan('Bravo')];
    askMock.mockResolvedValue(reply({ types: ['channel'], keywords: ['alpha'] }));
    const { view } = await openReady();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const run = workerMock.run.getMockImplementation()!;
    onTestFinished(() => { workerMock.run.mockImplementation(run); });
    workerMock.run.mockImplementation(async (task: string, payload: unknown) => (
      task === 'search.query' && (payload as SearchQueryRequest).query === 'alpha' ? null : run(task, payload)
    ));
    await view.setQuery('alpha first channel');
    pressAsk(view);
    await asked(view, 'failed');
    expect(diagEvents(error, 'search.worker.recovery.failed')).toEqual([
      expect.stringContaining('reason=keyword stage=query outcome=no_response'),
    ]);
    expect(container.querySelector('.search-channel-tile')).toBeNull();
  });

  it('runs the AI filter again when Search reopens over it, as after a PIN', async () => {
    playlistMock.channels = [grouped('ch1', 'Group A'), grouped('ch2', 'Group B')];
    askMock.mockResolvedValue(reply({ types: ['channel'], groups: ['Group A'] }));
    const { view } = await openReady();
    await view.setQuery('group a channels');
    pressAsk(view);
    await asked(view, 'shown');
    playlistMock.channels = [grouped('ch3', 'Group A'), grouped('ch1', 'Group A'), grouped('ch2', 'Group B')];
    await view.refreshConcealment();
    await vi.waitFor(() => {
      expect(Array.from(container.querySelectorAll('.search-channel-tile .catalog-tile-name'), el => el.textContent))
        .toEqual(['ch3', 'ch1']);
    });
    expect(container.querySelector('.search-ask-summary')).not.toBeNull();
    expect(askMock).toHaveBeenCalledTimes(1);
  });

  it('walks the guide for genre names once while nothing changes, with parental controls on', async () => {
    const now = Date.now();
    playlistMock.channels = [grouped('ch1', 'Group A')];
    epgMock.programmes = { ch1: [prog('Alpha Cup', now + hour, now + 2 * hour)] };
    const enabled = vi.spyOn(ParentalControlService, 'enabled', 'get').mockReturnValue(true);
    const protects = vi.spyOn(ParentalControlService, 'protects').mockReturnValue(false);
    const walk = vi.spyOn(epgMock, 'getUnshiftedProgrammes');
    askMock.mockResolvedValue(reply({ types: ['channel'], groups: ['Group A'] }));
    try {
      const { view } = await openReady();
      await view.setQuery('group a channels');
      pressAsk(view);
      await asked(view, 'shown');
      const walked = walk.mock.calls.length;
      await view.setQuery('group a channels again');
      pressAsk(view);
      await asked(view, 'shown');
      expect(walk.mock.calls.length).toBe(walked);
      expect((askMock.mock.calls[1][2] as { genres: string[] }).genres).toEqual(['Drama']);
    } finally {
      enabled.mockRestore();
      protects.mockRestore();
      walk.mockRestore();
    }
  });

  it('lists the genre names again after the UI language changes, as AI genres are named in it', async () => {
    const now = Date.now();
    playlistMock.channels = [grouped('ch1', 'Group A')];
    epgMock.programmes = { ch1: [prog('Alpha Cup', now + hour, now + 2 * hour)] };
    const walk = vi.spyOn(epgMock, 'getUnshiftedProgrammes');
    askMock.mockResolvedValue(reply({ types: ['channel'], groups: ['Group A'] }));
    try {
      const { view } = await openReady();
      await view.setQuery('group a channels');
      pressAsk(view);
      await asked(view, 'shown');
      const walked = walk.mock.calls.length;
      setLocale('de');
      await view.setQuery('group a channels again');
      pressAsk(view);
      await asked(view, 'shown');
      expect(walk.mock.calls.length).toBeGreaterThan(walked);
    } finally {
      setLocale('en');
      walk.mockRestore();
    }
  });

  it('keeps the AI search button focused on Back while the index rebuilds', async () => {
    playlistMock.channels = [grouped('ch1', 'Group A')];
    askMock.mockResolvedValue(reply({ types: ['channel'], groups: ['Group A'] }));
    const { view } = await openReady();
    await view.setQuery('group a channels');
    pressAsk(view);
    await asked(view, 'shown');
    const hold = holdWorkerTask((task, payload) => task === 'search.index' && !!payload.reset);
    try {
      const reopened = view.refreshConcealment();
      await vi.waitFor(() => expect(hold.held).toBe(true));
      expect(container.querySelector('.search-ask-summary')).not.toBeNull();
      view.handleAction('back');
      const nav = (view as unknown as { nav: { focused: HTMLElement | null } }).nav;
      expect(nav.focused?.dataset.searchAsk).toBe('run');
      expect(nav.focused?.isConnected).toBe(true);
      hold.release();
      await reopened;
    } finally {
      hold.restore();
    }
  });

  it('says so when AI results cannot follow a list that keeps changing', async () => {
    playlistMock.channels = [chan('Alpha')];
    askMock.mockResolvedValue(reply({ types: ['channel'], keywords: ['alpha'] }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { view } = await openReady();
    await view.setQuery('alpha first channel');
    pressAsk(view);
    await asked(view, 'shown');
    const run = workerMock.run.getMockImplementation()!;
    onTestFinished(() => { workerMock.run.mockImplementation(run); });
    workerMock.run.mockImplementation(async (task: string, payload: unknown) => {
      const answer = await run(task, payload);
      if (task === 'search.query' && (payload as SearchQueryRequest).query === 'alpha') {
        playlistMock.channels = [chan('Alpha')];
      }
      return answer;
    });
    const internals = view as unknown as { queryGeneration: number; startQuery(generation: number): Promise<void> };
    await internals.startQuery(++internals.queryGeneration);
    await asked(view, 'failed');
    expect(container.querySelector('.search-ask-note')?.textContent).toBe('AI search failed. Showing all results.');
    expect(diagEvents(warn, 'search.ask.outcome')).toEqual([expect.stringContaining('outcome=failed reason=results')]);
    warn.mockRestore();
  });

  it('drops a group locked after the AI picked it', async () => {
    playlistMock.channels = [grouped('ch1', 'Group A'), grouped('ch2', 'Group B')];
    askMock.mockResolvedValue(reply({ types: ['channel'], groups: ['Group A', 'Group B'] }));
    const { view } = await openReady();
    await view.setQuery('group a and b');
    pressAsk(view);
    await asked(view, 'shown');
    expect(container.querySelector('.search-ask-summary')?.textContent).toContain('Group B');
    const enabled = vi.spyOn(ParentalControlService, 'enabled', 'get').mockReturnValue(true);
    const revision = vi.spyOn(ParentalControlService, 'rulesRevision', 'get').mockReturnValue(99);
    const protects = vi.spyOn(ParentalControlService, 'protects').mockImplementation(request => (
      (request as { label?: string }).label === 'ch2'
    ));
    try {
      await view.refreshConcealment();
      await vi.waitFor(() => {
        expect(container.querySelector('.search-ask-summary')?.textContent).toBe('AI search · Group A');
      });
      expect(Array.from(container.querySelectorAll('.search-channel-tile .catalog-tile-name'), el => el.textContent))
        .toEqual(['ch1']);
    } finally {
      enabled.mockRestore();
      revision.mockRestore();
      protects.mockRestore();
    }
  });

  function lockChannel(name: string): () => void {
    const enabled = vi.spyOn(ParentalControlService, 'enabled', 'get').mockReturnValue(true);
    const revision = vi.spyOn(ParentalControlService, 'rulesRevision', 'get').mockReturnValue(99);
    const protects = vi.spyOn(ParentalControlService, 'protects').mockImplementation(request => (
      (request as { label?: string }).label === name
    ));
    return () => {
      enabled.mockRestore();
      revision.mockRestore();
      protects.mockRestore();
    };
  }

  it('runs the AI filter again when a lock changes without hiding anything', async () => {
    playlistMock.channels = [grouped('ch1', 'Kids'), grouped('ch2', 'Group A')];
    askMock.mockResolvedValue(reply({ types: ['channel'], groups: ['Kids', 'Group A'] }));
    const { view } = await openReady();
    await view.setQuery('kids and group a');
    pressAsk(view);
    await asked(view, 'shown');
    const unlock = lockChannel('ch1');
    try {
      view.refreshLocks();
      await vi.waitFor(() => {
        expect(container.querySelector('.search-ask-summary')?.textContent).toBe('AI search · Group A');
      });
      expect(Array.from(container.querySelectorAll('.search-channel-tile .catalog-tile-name'), el => el.textContent))
        .toEqual(['ch2']);
    } finally {
      unlock();
    }
  });

  it('shows nothing, not everything, when every name the AI picked gets locked', async () => {
    const now = Date.now();
    playlistMock.channels = [grouped('ch1', 'Kids'), grouped('ch2', 'Group A')];
    epgMock.programmes = {
      ch1: [prog('Kids Hour', now + hour, now + 2 * hour)],
      ch2: [prog('Adult Hour', now + hour, now + 2 * hour)],
    };
    askMock.mockResolvedValue(reply({ types: ['program'], groups: ['Kids'], time: 'this_week' }));
    const { view } = await openReady();
    await view.setQuery('kids shows this week');
    pressAsk(view);
    await asked(view, 'shown');
    expect(Array.from(container.querySelectorAll('.search-program-title'), el => el.textContent)).toEqual(['Kids Hour']);
    const unlock = lockChannel('ch1');
    try {
      view.refreshLocks();
      await vi.waitFor(() => {
        expect(container.querySelector('.search-ask-summary')?.textContent).toBe('AI search · This week');
      });
      expect(container.querySelectorAll('.search-program-row')).toHaveLength(0);
      expect(container.textContent).toContain('No results found.');
    } finally {
      unlock();
    }
  });

  it('names the hours of tonight under way in the summary', async () => {
    playlistMock.channels = [grouped('ch1', 'Group A')];
    askMock.mockResolvedValue(reply({ types: ['channel'], groups: ['Group A'], time: 'tonight', fromHour: 21 }));
    const { view } = await openReady();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 0, 7, 1).getTime());
    try {
      await view.setQuery('group a from nine');
      pressAsk(view);
      await asked(view, 'shown');
      expect(container.querySelector('.search-ask-summary')?.textContent)
        .toBe('AI search · Group A · Tonight 21:00–04:00');
    } finally {
      clock.mockRestore();
    }
  });

  it('names the kinds of results in the summary only when the AI understood nothing else', async () => {
    playlistMock.channels = [grouped('ch1', 'Group A')];
    askMock.mockResolvedValue(reply({ types: ['channel'] }));
    const { view } = await openReady();
    await view.setQuery('just the channels please');
    pressAsk(view);
    await asked(view, 'shown');
    expect(container.querySelector('.search-ask-summary')?.textContent).toBe('AI search · Channels');
  });

  it('names a group and a genre that read the same once in the summary', async () => {
    playlistMock.channels = [grouped('ch1', 'Group A')];
    askMock.mockResolvedValue(reply({ types: ['program'], groups: ['Group A'], genres: ['group a'] }));
    const { view } = await openReady();
    await view.setQuery('group a shows');
    pressAsk(view);
    await asked(view, 'shown');
    expect(container.querySelector('.search-ask-summary')?.textContent).toBe('AI search · Group A');
  });

  function expansionTo(text: string): { release: () => void } {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    llmMock.run.mockImplementation(async () => {
      await gate;
      return { value: { alternatives: [{ text, lang: 'l1', kind: 'translation' }] }, dropped: 0, cached: false };
    });
    return { release };
  }

  const expandedQueries = (): number => workerMock.run.mock.calls.filter(([task, payload]) =>
    task === 'search.query' && !!(payload as SearchQueryRequest).alternatives).length;

  it('hides the expansion note while AI results are shown, and Back brings it back', async () => {
    playlistMock.channels = [chan('Alpha Zorb One Two'), chan('Bravo Quix')];
    expansionTo('quix').release();
    askMock.mockResolvedValue(reply({ types: ['channel'], keywords: ['alpha'] }));
    const { view } = await openReady();
    llmMock.isReady.mockReturnValue(true);
    await view.setQuery('zorb one two');
    await vi.waitFor(() => expect(container.querySelector('.search-expanded')?.textContent).toContain('quix'), { timeout: 3000 });
    pressAsk(view);
    await asked(view, 'shown');
    expect(container.querySelector('.search-expanded')).toBeNull();

    view.handleAction('back');
    await vi.waitFor(() => expect(container.querySelector('.search-expanded')?.textContent).toContain('quix'), { timeout: 3000 });
    expect(container.textContent).toContain('Bravo Quix');
  });

  it('does not search again when an expansion settles under AI results, and runs it on Back', async () => {
    playlistMock.channels = [chan('Alpha Zorb One Two'), chan('Bravo Quix')];
    const expansion = expansionTo('quix');
    askMock.mockResolvedValue(reply({ types: ['channel'], keywords: ['alpha'] }));
    const { view } = await openReady();
    llmMock.isReady.mockReturnValue(true);
    await view.setQuery('zorb one two');
    await vi.waitFor(() => expect(llmMock.run).toHaveBeenCalled(), { timeout: 3000 });
    pressAsk(view);
    await asked(view, 'shown');
    const before = expandedQueries();
    expansion.release();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(expandedQueries()).toBe(before);
    expect(container.querySelector('.search-expanded')).toBeNull();
    expect(container.querySelector('.search-ask-summary')).not.toBeNull();

    view.handleAction('back');
    await vi.waitFor(() => expect(container.querySelector('.search-expanded')?.textContent).toContain('quix'), { timeout: 3000 });
    expect(expandedQueries()).toBeGreaterThan(before);
  });

  it('keeps a ring on the AI search button when Back leaves results found only by AI', async () => {
    const now = Date.now();
    playlistMock.channels = [grouped('ch1', 'Group A')];
    epgMock.programmes = { ch1: [prog('Zulu Cup', now + hour, now + 2 * hour)] };
    askMock.mockResolvedValue(reply({ types: ['program'], groups: ['Group A'] }));
    const { view } = await openReady();
    await view.setQuery('alpha tonight');
    pressAsk(view);
    await asked(view, 'shown');
    const row = container.querySelector('.search-program-row') as HTMLElement;
    row.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('back');
    const nav = (view as unknown as { nav: { focused: HTMLElement | null } }).nav;
    expect(nav.focused?.dataset.searchAsk).toBe('run');
    expect(nav.focused?.isConnected).toBe(true);
  });

  it('hands Enter from the box to the AI search when nothing was found', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view, handlers } = await openReady();
    await view.setQuery('zulu');
    expect(container.textContent).toContain('No results found.');
    view.focusFirstResult();
    const nav = (view as unknown as { nav: { focused: HTMLElement | null } }).nav;
    expect(nav.focused?.dataset.searchAsk).toBe('run');
    expect(handlers.onRevealTabBar).not.toHaveBeenCalled();
  });

  it('opens the first result on Enter then OK, not the AI search', async () => {
    playlistMock.channels = [chan('Alpha Tonight Show')];
    const { view, handlers } = await openReady();
    await view.setQuery('alpha tonight show');
    expect(askButton()).not.toBeNull();
    view.focusFirstResult();
    view.handleAction('select');
    expect(handlers.onPlayChannel).toHaveBeenCalledWith(0);
    expect(askMock).not.toHaveBeenCalled();
  });

  it('remembers the asked query, and logs a superseded AI search as canceled', async () => {
    playlistMock.channels = [grouped('ch1', 'Group A')];
    askMock.mockResolvedValue(reply({ groups: ['Group A'] }));
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { view } = await openReady();
    await view.setQuery('alpha tonight');
    pressAsk(view);
    await asked(view, 'shown');
    expect(storageMock.addSearchHistory).toHaveBeenCalledWith('alpha tonight');

    askMock.mockImplementation((_q: string, _t: unknown, _v: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new LlmError('cancelled', 'Canceled')));
    }));
    await view.setQuery('alpha bravo');
    pressAsk(view);
    await asked(view, 'loading');
    await vi.waitFor(() => expect(askMock).toHaveBeenCalledTimes(2));
    await view.setQuery('alpha bravo charlie');
    await vi.waitFor(() => expect(diagEvents(info, 'search.ask.outcome')).toHaveLength(2));
    expect(diagEvents(info, 'search.ask.outcome')[1]).toContain('outcome=cancelled');
    info.mockRestore();
  });

  it('recovers focus when a catalog refresh removes the focused AI result', async () => {
    catalogMock.getSearchCatalogExpiresAt.mockResolvedValue(Date.now() + 60000);
    llmMock.isReady.mockImplementation((feature?: string) => feature === 'search-ask');
    askMock.mockResolvedValue(reply({ types: ['movie'], keywords: ['alpha'] }));
    const { view } = await openWith({ vod: [vod('10', 'Alpha One'), vod('11', 'Alpha Two')] });
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls.at(-1)![0] as (key: string) => void;
    Focus.setBase(() => view.focusScope);
    await view.setQuery('alpha movies');
    pressAsk(view);
    await asked(view, 'shown');
    view.focusFirstResult();
    Focus.flush();
    expect(container.querySelector('.catalog-tile.focused')?.getAttribute('data-key')).toBe('v:10');

    catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'Alpha Two')]);
    refreshed('x1|vod_all');
    await vi.waitFor(() => expect(container.querySelector('[data-key="v:10"]')).toBeNull());
    Focus.flush();
    expect(view.focusScope.focusKey).toBe('v:11');
    expect(container.querySelector('.catalog-tile.focused')?.getAttribute('data-key')).toBe('v:11');
  });
});

describe('SearchSession', () => {
  function mkHost(calls: string[]): SearchSessionHost {
    return {
      expansion: { alternativesFor: () => undefined, settledOn: () => false },
      indexChanged: (wasPartial, settled) => { calls.push(`index partial=${String(wasPartial)} settled=${String(settled)}`); },
      catalogSettled: () => { calls.push('catalog'); },
      catalogRefreshed: async () => { calls.push('catalogRefreshed'); },
      programmesRefreshed: async () => { calls.push('programmesRefreshed'); },
      channelsRefreshed: (reindexed) => { calls.push(`channels reindexed=${String(reindexed)}`); },
      reopen: async () => { calls.push('reopen'); },
      released: () => { calls.push('released'); },
    };
  }

  const sessions: SearchSession[] = [];
  afterEach(() => {
    for (const session of sessions.splice(0)) session.dispose();
  });

  function mkSession(calls: string[]): SearchSession {
    const session = new SearchSession(mkHost(calls), 'search');
    sessions.push(session);
    return session;
  }

  it('reports channels, then programs, then the catalog, and settles the catalog once a session', async () => {
    playlistMock.channels = [chan('Alpha')];
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('1', 'Alpha Movie')]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const calls: string[] = [];
    const session = mkSession(calls);
    expect(session.prepare(account)).toBe(false);
    await session.start('alpha');
    await vi.waitFor(() => expect(session.pendingIndex).toBeNull());
    expect(calls).toEqual([
      'index partial=false settled=false',
      'index partial=true settled=false',
      'index partial=true settled=true',
      'catalog',
    ]);

  });

  it('settles the catalog of only the newest session when an older load lands late', async () => {
    playlistMock.channels = [chan('Alpha')];
    catalogMock.loadAllVodStreams.mockResolvedValue([]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    let release!: () => void;
    catalogMock.syncAllVodStreams.mockImplementationOnce(
      () => new Promise(resolve => { release = () => resolve(null); }),
    );
    const calls: string[] = [];
    const session = mkSession(calls);
    session.prepare(account);
    await session.start('alpha');
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(calls).not.toContain('catalog');

    session.invalidateCatalog();
    session.prepare(account);
    await session.start('alpha');
    await vi.waitFor(() => expect(session.pendingIndex).toBeNull());
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls.filter(call => call === 'catalog')).toEqual(['catalog']);
    expect(calls[calls.length - 1]).toBe('catalog');
  });

  it('reports nothing for sources that settle after the session closed', async () => {
    playlistMock.channels = [chan('Alpha')];
    catalogMock.loadAllVodStreams.mockResolvedValue([]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const calls: string[] = [];
    const session = mkSession(calls);
    session.prepare(account);
    const started = session.start('');
    session.deactivate();
    await started;
    await vi.waitFor(() => expect(session.catalogLoading).toBe(false));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls).toEqual([]);
  });

  it('releases its worker session when it leaves the index for good, not when it closes', async () => {
    playlistMock.channels = [chan('Alpha')];
    catalogMock.loadAllVodStreams.mockResolvedValue([]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const releases = (): unknown[] => workerMock.run.mock.calls
      .filter(([task]) => task === 'search.release')
      .map(([, payload]) => payload);
    const session = mkSession([]);
    session.prepare(account);
    await session.start('');
    await vi.waitFor(() => expect(session.pendingIndex).toBeNull());
    const indexed = session.session;
    workerMock.run.mockClear();

    session.deactivate();
    expect(releases()).toEqual([]);
    session.invalidateCatalog();
    expect(releases()).toEqual([{ owner: 'search', sessionId: indexed }]);
    expect(await workerMock.run('search.query', {
      owner: 'search', sessionId: indexed, query: 'alpha', limit: 10, includeCatalog: false,
    })).toBeNull();

    session.prepare(account);
    await session.start('');
    await vi.waitFor(() => expect(session.pendingIndex).toBeNull());
    const reopened = session.session;
    workerMock.run.mockClear();
    session.dispose();
    expect(releases()).toEqual([{ owner: 'search', sessionId: reopened }]);
  });

  function releasesPosted(): unknown[] {
    return workerMock.run.mock.calls
      .filter(([task]) => task === 'search.release')
      .map(([, payload]) => payload);
  }

  async function indexedSession(): Promise<SearchSession> {
    playlistMock.channels = [chan('Alpha')];
    catalogMock.loadAllVodStreams.mockResolvedValue([]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    const session = mkSession([]);
    session.prepare(account);
    await session.start('');
    await vi.waitFor(() => expect(session.pendingIndex).toBeNull());
    workerMock.run.mockClear();
    return session;
  }

  it('releases a worker session whose reset an abandoned open is still waiting for', async () => {
    playlistMock.channels = [chan('Alpha')];
    catalogMock.loadAllVodStreams.mockResolvedValue([]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    // A running worker, which the real client starts as the reset is sent.
    workerMock.restart();
    const hold = holdWorkerTask((task, payload) => task === 'search.index' && !!payload.reset);
    try {
      const session = mkSession([]);
      session.prepare(account);
      void session.start('');
      await vi.waitFor(() => expect(hold.held).toBe(true));
      const sent = session.session;
      session.abandon();
      expect(releasesPosted()).toEqual([{ owner: 'search', sessionId: sent }]);
    } finally {
      hold.release();
      hold.restore();
    }
  });

  it('releases its worker session when a closed session lets its programs go', async () => {
    const session = await indexedSession();
    const indexed = session.session;
    session.deactivate();
    epgMock.programmes = { Alpha: [] };
    await session.refreshPrograms();
    expect(releasesPosted()).toEqual([{ owner: 'search', sessionId: indexed }]);
  });

  it('posts no release to a worker that replaced the one holding its session', async () => {
    const session = await indexedSession();
    workerMock.restart();
    session.invalidateCatalog();
    expect(releasesPosted()).toEqual([]);
  });

  it('stops its catalog load and refresh subscription once disposed', async () => {
    const unsubscribe = vi.fn();
    catalogMock.onCatalogListRefreshed.mockReturnValueOnce(unsubscribe);
    let signal: AbortSignal | undefined;
    catalogMock.syncAllVodStreams.mockImplementation((_account: unknown, loadSignal: AbortSignal) => {
      signal = loadSignal;
      return new Promise(() => undefined);
    });
    playlistMock.channels = [chan('Alpha')];
    const session = new SearchSession(mkHost([]), 'search');
    session.prepare(account);
    void session.start('');
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(SearchCatalogSources.loadingOther(session, 'x2')).toBe(true);

    session.dispose();
    expect(signal!.aborted).toBe(true);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(SearchCatalogSources.loadingOther(session, 'x2')).toBe(false);
    expect(workerMock.retain.mock.results[0].value).toHaveBeenCalledTimes(1);

    workerMock.retain.mockClear();
    expect(session.prepare(account)).toBe(false);
    await session.start('');
    expect(workerMock.retain).not.toHaveBeenCalled();
    expect(session.active).toBe(false);
  });

  it('aborts its finished catalog load\'s signal once it leaves, so no stale list\'s refresh loads for it', async () => {
    let signal: AbortSignal | undefined;
    catalogMock.syncAllVodStreams.mockImplementation(async (_account: unknown, loadSignal: AbortSignal) => {
      signal = loadSignal;
      return null;
    });
    catalogMock.loadAllVodStreams.mockResolvedValue([]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    playlistMock.channels = [chan('Alpha')];
    const session = mkSession([]);
    session.prepare(account);
    await session.start('');
    await vi.waitFor(() => expect(session.pendingIndex).toBeNull());
    await vi.waitFor(() => expect(SearchCatalogSources.loadingOther(session, 'x2')).toBe(false));
    expect(signal!.aborted).toBe(false);
    session.deactivate();
    expect(signal!.aborted).toBe(true);
    session.dispose();
  });

  it('keeps the other list\'s refresh allowed when one list\'s refresh lands while Search stays open', async () => {
    const seriesSignals: AbortSignal[] = [];
    catalogMock.syncAllVodStreams.mockResolvedValue(null);
    catalogMock.syncAllSeries.mockImplementation(async (_account: unknown, loadSignal: AbortSignal) => {
      seriesSignals.push(loadSignal);
      return null;
    });
    catalogMock.loadAllVodStreams.mockResolvedValue([]);
    catalogMock.loadAllSeries.mockResolvedValue([]);
    playlistMock.channels = [chan('Alpha')];
    const session = mkSession([]);
    session.prepare(account);
    await session.start('');
    await vi.waitFor(() => expect(session.pendingIndex).toBeNull());
    await vi.waitFor(() => expect(SearchCatalogSources.loadingOther(session, 'x2')).toBe(false));
    const lent = seriesSignals[0];
    const listeners = catalogMock.onCatalogListRefreshed.mock.calls;
    const refreshed = listeners[listeners.length - 1][0];

    refreshed('x1|vod_all', true);
    await vi.waitFor(() => expect(seriesSignals.length).toBe(2));
    expect(lent.aborted).toBe(false);

    session.prepare({ ...account, id: 'x2' });
    expect(lent.aborted).toBe(true);
    session.dispose();
  });
});

describe('Search open', () => {
  afterEach(() => {
    for (const view of openViews.splice(0)) view.deactivate();
  });

  it('rejects, rather than throws, when opening fails before the index build', async () => {
    const view = mkSearch(mkHandlers());
    vi.spyOn(engineOf(view) as { prepare(account: PlaylistEntry | null): boolean }, 'prepare')
      .mockImplementation(() => { throw new Error('boom'); });
    let opened: Promise<void> | undefined;
    expect(() => { opened = view.open(account); }).not.toThrow();
    await expect(opened).rejects.toThrow('boom');
  });
});

describe('Search resume', () => {
  const hour = 60 * 60 * 1000;
  const preparing = () => container.querySelector('.search-results .search-empty')?.textContent;

  async function shownFor(query: string) {
    const now = Date.now();
    playlistMock.channels = [chan('ch1')];
    epgMock.programmes = { ch1: [prog('Alpha Show', now + hour, now + 2 * hour)] };
    const { view } = await openWith();
    await view.setQuery(query);
    expect(container.textContent).toContain('Alpha Show');
    return view;
  }

  it('searches again, showing no stale results, when the guide changed while away', async () => {
    const view = await shownFor('alpha');
    view.deactivate();
    const now = Date.now();
    epgMock.programmes = { ch1: [prog('Alpha Late', now + 3 * hour, now + 4 * hour)] };
    await view.refreshPrograms();

    const resumed = view.resume(account);
    expect(container.textContent).not.toContain('Alpha Show');
    expect(preparing()).toBe('Preparing search…');
    await resumed;
    await indexReady(view);
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Late'));
    expect(container.textContent).not.toContain('Alpha Show');
  });

  async function shownWithCatalog(): Promise<Search> {
    const now = Date.now();
    playlistMock.channels = [chan('ch1')];
    epgMock.programmes = { ch1: [prog('Alpha Show', now + hour, now + 2 * hour)] };
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    await view.setQuery('alpha');
    expect(container.textContent).toContain('Alpha Movie');
    return view;
  }

  it('keeps its results over a page catalog let go when the guide refresh changed nothing', async () => {
    const view = await shownWithCatalog();
    view.deactivate();
    await view.refreshPrograms();

    const resumed = view.resume(account);
    expect(container.textContent).toContain('Alpha Movie');
    expect(container.textContent).toContain('Alpha Show');
    await resumed;
    await indexReady(view);
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Movie'));
  });

  it('searches again over a page catalog let go when the guide changed while away', async () => {
    const view = await shownWithCatalog();
    view.deactivate();
    const now = Date.now();
    epgMock.programmes = { ch1: [prog('Alpha Late', now + 3 * hour, now + 4 * hour)] };
    await view.refreshPrograms();

    const resumed = view.resume(account);
    expect(container.textContent).not.toContain('Alpha Show');
    expect(preparing()).toBe('Preparing search…');
    await resumed;
    await indexReady(view);
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Late'));
  });

  it('shows no titles of a page catalog let go once a refresh replaced it while away', async () => {
    const view = await shownWithCatalog();
    view.deactivate();
    catalogMock.loadAllVodStreams.mockResolvedValue([vod('11', 'Alpha Sequel')]);
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string, changed?: boolean) => void;
    refreshed('x1|vod_all');

    const resumed = view.resume(account);
    expect(container.textContent).not.toContain('Alpha Movie');
    await resumed;
    await indexReady(view);
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Sequel'));
    expect(container.textContent).not.toContain('Alpha Movie');
  });

  it('keeps its results over a page catalog let go when only its freshness was renewed', async () => {
    const view = await shownWithCatalog();
    view.deactivate();
    const refreshed = catalogMock.onCatalogListRefreshed.mock.calls[0][0] as (key: string, changed?: boolean) => void;
    refreshed('x1|vod_all', false);

    const resumed = view.resume(account);
    expect(container.textContent).toContain('Alpha Movie');
    await resumed;
    await indexReady(view);
  });

  it('searches again, showing no stale results, when concealment changed while away', async () => {
    const view = await shownFor('alpha');
    view.deactivate();
    view.invalidateCatalog();

    const resumed = view.resume(account);
    expect(container.querySelector('.search-program-row')).toBeNull();
    expect(preparing()).toBe('Preparing search…');
    await resumed;
    await indexReady(view);
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Show'));
  });

  const quixReply = {
    value: { alternatives: [{ text: 'quix', lang: 'l1', kind: 'translation' }] }, dropped: 0, cached: false,
  };
  const queries = () => workerMock.run.mock.calls.filter(([task]) => task === 'search.query').length;

  it('keeps the AI alternatives of the query when it resumes on a rebuilt index', async () => {
    playlistMock.channels = [chan('Bravo Quix'), chan('Alpha Zorb')];
    llmMock.isReady.mockReturnValue(true);
    llmMock.run.mockResolvedValue(quixReply);
    const { view } = await openWith();
    await view.setQuery('zorb');
    await vi.waitFor(() => expect(container.textContent).toContain('Bravo Quix'), { timeout: 3000 });

    view.deactivate();
    workerMock.terminate();
    const before = queries();
    await view.resume(account);
    await indexReady(view);
    await vi.waitFor(() => expect(queries()).toBeGreaterThan(before));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(container.textContent).toContain('Alpha Zorb');
    expect(container.textContent).toContain('Bravo Quix');
    expect(container.querySelector('.search-expanded')?.textContent).toContain('quix');
  });

  it('finishes the expansion leaving interrupted once Search resumes', async () => {
    playlistMock.channels = [chan('Bravo Quix'), chan('Alpha Zorb')];
    llmMock.isReady.mockReturnValue(true);
    llmMock.run.mockResolvedValue(quixReply);
    const { view } = await openWith();
    await view.setQuery('zorb');
    view.deactivate();
    await new Promise(resolve => setTimeout(resolve, CONFIG.SEARCH.EXPANSION_DELAY_MS + 50));
    expect(llmMock.run).not.toHaveBeenCalled();

    await view.resume(account);
    await vi.waitFor(() => expect(container.textContent).toContain('Bravo Quix'), { timeout: 3000 });
    expect(container.textContent).toContain('Alpha Zorb');
  });

  it('runs the query again when it resumes on a reused index with nothing shown', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith();
    await view.setQuery('zulu');
    expect(container.textContent).toContain('No results found.');
    view.deactivate();

    await view.resume(account);
    await vi.waitFor(() => expect(container.querySelector('.search-view')?.getAttribute('data-search-pending')).toBe('false'));
    await vi.waitFor(() => expect(container.textContent).toContain('No results found.'));
  });

  it('focuses the first new result when it resumes from scratch after the remote was on one', async () => {
    const view = await shownFor('alpha');
    Focus.setBase(() => view.focusScope);
    view.focusFirstResult();
    Focus.flush();
    expect(container.querySelector('.search-program-row.focused')).not.toBeNull();
    view.deactivate();
    view.invalidateCatalog();

    await view.resume(account);
    await indexReady(view);
    await vi.waitFor(() => {
      Focus.flush();
      expect(container.querySelector('.search-program-row.focused')).not.toBeNull();
    });
  });

  // Two shows, the remote on the given row, then Search left and its results
  // cleared, so resuming rebuilds them from scratch.
  async function leftFromRow(row: number) {
    const now = Date.now();
    playlistMock.channels = [chan('ch1')];
    epgMock.programmes = { ch1: [
      prog('Alpha Show', now + hour, now + 2 * hour),
      prog('Alpha Late', now + 3 * hour, now + 4 * hour),
    ] };
    const { view, handlers } = await openWith();
    await view.setQuery('alpha');
    Focus.setBase(() => view.focusScope);
    const nav = (view as unknown as { nav: { focus(el: HTMLElement): void; focused: HTMLElement | null } }).nav;
    nav.focus(container.querySelectorAll<HTMLElement>('.search-program-row')[row]);
    Focus.flush();
    const key = view.focusScope.focusKey;
    view.deactivate();
    view.invalidateCatalog();
    return { view, handlers, nav, key };
  }

  for (const action of ['down', 'left'] as const) {
    it(`keeps waiting for results when ${action} is pressed while a resumed Search rebuilds`, async () => {
      const { view, handlers } = await leftFromRow(0);
      const resumed = view.resume(account);
      view.handleAction(action);
      await resumed;
      await indexReady(view);
      await vi.waitFor(() => {
        Focus.flush();
        expect(container.querySelector('.search-program-row.focused')).not.toBeNull();
      });
      expect(handlers.onRevealTabBar).not.toHaveBeenCalled();
    });
  }

  it('gives up the focus it waited for once the keys left Search', async () => {
    const { view, nav } = await leftFromRow(0);
    const resumed = view.resume(account);
    Focus.setBase(() => null);
    await resumed;
    await indexReady(view);
    await vi.waitFor(() => expect(container.querySelector('.search-program-row')).not.toBeNull());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(nav.focused && container.contains(nav.focused)).toBeFalsy();
  });

  it('drops the focus it waited for when Search opens again on a new query', async () => {
    const { view, handlers } = await leftFromRow(0);
    void view.resume(account);
    await view.open(account);
    await indexReady(view);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(handlers.onRevealTabBar).not.toHaveBeenCalled();
  });

  it('focuses the result the remote was on again when it resumes from scratch', async () => {
    const { view, key } = await leftFromRow(1);
    expect(key).toMatch(/^p:/);
    await view.resume(account);
    await indexReady(view);
    await vi.waitFor(() => {
      Focus.flush();
      expect(container.querySelector('.search-program-row.focused')?.getAttribute('data-key')).toBe(key);
    });
  });

  it('waits for the movie the remote was on while the catalog indexes after the channels', async () => {
    playlistMock.channels = [chan('Alpha')];
    const { view } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    await view.setQuery('alpha');
    Focus.setBase(() => view.focusScope);
    const nav = (view as unknown as { nav: { focus(el: HTMLElement): void } }).nav;
    nav.focus(container.querySelector<HTMLElement>('.catalog-tile[data-key="v:10"]')!);
    Focus.flush();
    view.deactivate();
    view.invalidateCatalog();
    let release: (() => void) | undefined;
    catalogMock.loadAllVodStreams.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve([vod('10', 'Alpha Movie')]);
    }));

    await view.resume(account);
    await vi.waitFor(() => expect(release).toBeDefined());
    await vi.waitFor(() => expect(container.querySelector('.search-channel-tile')).not.toBeNull());
    await new Promise(resolve => setTimeout(resolve, 20));
    Focus.flush();
    expect(container.querySelector('.focused')).toBeNull();

    release!();
    await indexReady(view);
    await vi.waitFor(() => {
      Focus.flush();
      expect(container.querySelector('.catalog-tile.focused')?.getAttribute('data-key')).toBe('v:10');
    });
  });

  it('focuses the channel the remote was on again after a reload moved it', async () => {
    playlistMock.channels = [chan('Alpha One'), chan('Alpha Two')];
    playlistMock.indexOf.mockImplementation((channel: { name: string }) => playlistMock.channels.indexOf(channel));
    const { view } = await openWith();
    await view.setQuery('alpha');
    Focus.setBase(() => view.focusScope);
    const nav = (view as unknown as { nav: { focus(el: HTMLElement): void } }).nav;
    nav.focus(container.querySelector<HTMLElement>('.search-channel-tile[data-key="ch:1"]')!);
    Focus.flush();
    view.deactivate();
    // A reload puts the other match where the focused one was.
    playlistMock.channels = [chan('Alpha Two'), chan('Alpha One')];

    await view.resume(account);
    await indexReady(view);
    await vi.waitFor(() => {
      Focus.flush();
      const focused = container.querySelector('.search-channel-tile.focused');
      expect(focused?.textContent).toContain('Alpha Two');
      expect(focused?.getAttribute('data-key')).toBe('ch:0');
    });
  });

  it('hands the keys back once a resumed Search has waited too long', async () => {
    const { view, handlers } = await leftFromRow(0);
    const settings = CONFIG.SEARCH as unknown as { RESUME_FOCUS_WAIT_MS: number };
    const wait = settings.RESUME_FOCUS_WAIT_MS;
    settings.RESUME_FOCUS_WAIT_MS = 50;
    onTestFinished(() => { settings.RESUME_FOCUS_WAIT_MS = wait; });
    const originalRun = workerMock.run.getMockImplementation()!;
    // The rebuild never answers.
    workerMock.run.mockImplementation((task: string, payload: unknown) =>
      task === 'search.index' ? new Promise(() => undefined) : originalRun(task, payload));
    onTestFinished(() => { workerMock.run.mockImplementation(originalRun); });

    void view.resume(account);
    view.handleAction('down');
    expect(handlers.onRevealTabBar).not.toHaveBeenCalled();
    await new Promise(resolve => setTimeout(resolve, 100));
    view.handleAction('down');
    expect(handlers.onRevealTabBar).toHaveBeenCalled();
  });

  it('reports a resume that fails and shows none of the results it kept', async () => {
    const view = await shownFor('alpha');
    view.deactivate();
    vi.spyOn(engineOf(view) as { prepare(account: PlaylistEntry | null): boolean }, 'prepare')
      .mockImplementation(() => { throw new Error('boom'); });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await view.resume(account);
    expect(diagEvents(error, 'search.resume.failed')).toEqual([expect.stringContaining('mode=kept')]);
    expect(container.querySelector('.search-program-row')).toBeNull();
  });

  // Movie Ten focused and Search left with its results cleared; resuming
  // indexes the channels first while the catalog waits for release().
  async function leftOnMovie() {
    playlistMock.channels = [chan('Alpha')];
    const { view, handlers } = await openWith({ vod: [vod('10', 'Alpha Movie')] });
    await view.setQuery('alpha');
    Focus.setBase(() => view.focusScope);
    const nav = (view as unknown as { nav: { focus(el: HTMLElement): void; focused: HTMLElement | null } }).nav;
    nav.focus(container.querySelector<HTMLElement>('.catalog-tile[data-key="v:10"]')!);
    Focus.flush();
    view.deactivate();
    view.invalidateCatalog();
    let release: (() => void) | undefined;
    catalogMock.loadAllVodStreams.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve([vod('10', 'Alpha Movie')]);
    }));
    const resumed = view.resume(account);
    await vi.waitFor(() => expect(release).toBeDefined());
    await vi.waitFor(() => expect(container.querySelector('.search-channel-tile')).not.toBeNull());
    return { view, handlers, nav, resumed, release: () => release!() };
  }

  it('leaves the focus where the pointer moved it while the result it waited for came', async () => {
    const { view, nav, release } = await leftOnMovie();
    const channel = container.querySelector<HTMLElement>('.search-channel-tile')!;
    channel.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    expect(nav.focused).toBe(channel);
    release();
    await indexReady(view);
    await vi.waitFor(() => expect(container.querySelector('.catalog-tile[data-key="v:10"]')).not.toBeNull());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(nav.focused?.getAttribute('data-key')).toBe(channel.getAttribute('data-key'));
  });

  it('gives up the result it waited for once the keys left and came back', async () => {
    const { view, release } = await leftOnMovie();
    Focus.setBase(() => null);
    Focus.owner();
    Focus.setBase(() => view.focusScope);
    Focus.owner();
    release();
    await indexReady(view);
    await vi.waitFor(() => expect(container.querySelector('.catalog-tile[data-key="v:10"]')).not.toBeNull());
    await new Promise(resolve => setTimeout(resolve, 20));
    Focus.flush();
    expect(container.querySelector('.catalog-tile.focused')).toBeNull();
  });

  it('focuses the first result shown once the wait for another one runs out', async () => {
    const settings = CONFIG.SEARCH as unknown as { RESUME_FOCUS_WAIT_MS: number };
    const wait = settings.RESUME_FOCUS_WAIT_MS;
    settings.RESUME_FOCUS_WAIT_MS = 300;
    onTestFinished(() => { settings.RESUME_FOCUS_WAIT_MS = wait; });
    await leftOnMovie();
    Focus.flush();
    expect(container.querySelector('.focused')).toBeNull();
    await vi.waitFor(() => {
      Focus.flush();
      expect(container.querySelector('.search-channel-tile.focused')).not.toBeNull();
    });
  });

  it('keeps the kept results while an expansion reruns the query during the rebuild', async () => {
    playlistMock.channels = [chan('Alpha Zorb')];
    llmMock.isReady.mockReturnValue(true);
    llmMock.run.mockResolvedValue(quixReply);
    const { view } = await openWith({ vod: [vod('10', 'Zorb Movie')] });
    await view.setQuery('zorb');
    const movie = () => container.querySelector('.catalog-tile[data-key="v:10"]');
    expect(movie()).not.toBeNull();
    // Left before typing settled, so the expansion resumes with Search.
    view.deactivate();
    workerMock.terminate();
    const hold = holdWorkerTask((task, payload) => task === 'search.index'
      && !!(payload.cachedMovies || payload.catalogMovies || payload.chunk?.names));
    onTestFinished(() => { hold.release(); hold.restore(); });
    void view.resume(account);
    await new Promise(resolve => setTimeout(resolve, CONFIG.SEARCH.EXPANSION_DELAY_MS + 200));
    expect(llmMock.run).toHaveBeenCalled();
    expect(movie()).not.toBeNull();

    hold.release();
    await indexReady(view);
    await vi.waitFor(() => expect(container.textContent).toContain('Zorb Movie'));
  });

  it('focuses the copy of a channel the remote was on, not another copy with its name', async () => {
    const copy = (token: string, name = 'Alpha') => ({ ...chan(name), url: `http://host/a?token=${token}` });
    playlistMock.channels = [copy('1'), copy('2')];
    playlistMock.indexOf.mockImplementation((channel: { name: string }) => playlistMock.channels.indexOf(channel));
    const { view } = await openWith();
    await view.setQuery('alpha');
    Focus.setBase(() => view.focusScope);
    const nav = (view as unknown as { nav: { focus(el: HTMLElement): void } }).nav;
    nav.focus(container.querySelector<HTMLElement>('.search-channel-tile[data-key="ch:1"]')!);
    Focus.flush();
    view.deactivate();
    playlistMock.channels = [copy('1'), { ...chan('Alpha Beta') }, copy('2')];

    await view.resume(account);
    await indexReady(view);
    await vi.waitFor(() => {
      Focus.flush();
      expect(container.querySelector('.search-channel-tile.focused')?.getAttribute('data-key')).toBe('ch:2');
    });
  });

  it('lets go of a resume that failed after holding the worker, and tries again on the next', async () => {
    const view = await shownFor('alpha');
    view.deactivate();
    workerMock.terminate();
    const engine = engineOf(view) as { start(query: string): Promise<void> };
    const start = vi.spyOn(engine, 'start').mockRejectedValueOnce(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const holds = workerMock.retain.mock.results.length;

    await view.resume(account);
    expect(workerMock.retain.mock.results.length).toBe(holds + 1);
    expect(workerMock.retain.mock.results[holds].value).toHaveBeenCalled();
    expect(view.active).toBe(false);
    expect(container.textContent).not.toContain('Preparing search…');

    start.mockRestore();
    await view.resume(account);
    await indexReady(view);
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Show'));
  });

  it('posts nothing more of an index once Search closes in the middle of posting it', async () => {
    const settings = CONFIG.SEARCH as unknown as { INDEX_CHUNK_SIZE: number };
    const size = settings.INDEX_CHUNK_SIZE;
    settings.INDEX_CHUNK_SIZE = 1;
    onTestFinished(() => { settings.INDEX_CHUNK_SIZE = size; });
    playlistMock.channels = [chan('Alpha'), chan('Bravo'), chan('Charlie')];
    const queue: FrameRequestCallback[] = [];
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      queue.push(callback);
      return queue.length;
    });
    onTestFinished(() => frame.mockRestore());
    const flush = (): void => queue.splice(0).forEach(callback => callback(performance.now()));
    const chunks = () => workerMock.run.mock.calls.filter(([task, payload]) =>
      task === 'search.index' && (payload as SearchIndexRequest).chunk?.source === 'channels');
    const view = mkSearch(mkHandlers());
    void view.open(null);
    flush();
    await vi.waitFor(() => expect(chunks()).toHaveLength(1));

    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    view.deactivate();
    for (let i = 0; i < 4; i++) {
      flush();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect(chunks()).toHaveLength(1);
    // Leaving is no failure: the channels it left unindexed are only noted.
    await vi.waitFor(() => expect(diagEvents(info, 'search.index.lost')).toEqual([
      expect.stringMatching(/source=channels reason=closed/),
      expect.stringMatching(/source=programmes reason=closed/),
    ]));
    expect(diagEvents(warn, 'search.index.lost')).toEqual([]);
  });

  it('runs no query typed just before Search closed', async () => {
    const view = await shownFor('alpha');
    const queries = () => workerMock.run.mock.calls.filter(([task]) => task === 'search.query').length;
    const holds = holdFrames();
    view.scheduleQuery('alp');
    const before = queries();
    view.deactivate();
    holds.release();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(queries()).toBe(before);
  });

  it('opens its session again when typing reaches it after a failed resume', async () => {
    const view = await shownFor('alpha');
    view.deactivate();
    workerMock.terminate();
    vi.spyOn(engineOf(view) as { start(query: string): Promise<void> }, 'start')
      .mockRejectedValueOnce(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await view.resume(account);
    expect(view.active).toBe(false);

    await view.setQuery('alpha');
    expect(view.active).toBe(true);
    await indexReady(view);
    await vi.waitFor(() => expect(container.textContent).toContain('Alpha Show'));
  });

  it('leaves the focus alone once the wheel scrolled the results while it waited', async () => {
    const { view, nav, release } = await leftOnMovie();
    container.querySelector('.search-view')!.dispatchEvent(new CustomEvent('nav:wheel', { bubbles: true, cancelable: true }));
    release();
    await indexReady(view);
    await vi.waitFor(() => expect(container.querySelector('.catalog-tile[data-key="v:10"]')).not.toBeNull());
    await new Promise(resolve => setTimeout(resolve, 20));
    Focus.flush();
    expect(container.querySelector('.catalog-tile.focused')).toBeNull();
    expect(nav.focused && container.contains(nav.focused) ? nav.focused.dataset.key : null).not.toBe('v:10');
  });

  it('stores no index from a reply that lands once Search closed', async () => {
    playlistMock.channels = [chan('Alpha')];
    playlistMock.getChannelCacheSource.mockReturnValue({
      record: { store: 'playlist-cache', key: 'k', timestamp: 1 },
      length: 1,
      selection: new Uint32Array([0]),
    });
    const originalRun = workerMock.run.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    workerMock.run.mockImplementation(async (task: string, payload: SearchIndexRequest) => {
      if (task !== 'search.index' || !payload.cachedChannels) return originalRun(task, payload);
      await held;
      return { accepted: true, persist: [{ key: 'k', prefix: 'k|', bytes: 1 }] };
    });
    onTestFinished(() => { workerMock.run.mockImplementation(originalRun); });
    const view = mkSearch(mkHandlers());
    void view.open(null);
    await vi.waitFor(() => expect(workerMock.run.mock.calls.some(([task, payload]) =>
      task === 'search.index' && !!(payload as SearchIndexRequest).cachedChannels)).toBe(true));

    view.deactivate();
    release();
    await vi.waitFor(() => expect(persistMock).toHaveBeenCalled());
    const [candidates, wanted] = persistMock.mock.calls[persistMock.mock.calls.length - 1];
    expect(candidates).toEqual([{ key: 'k', prefix: 'k|', bytes: 1 }]);
    expect(wanted?.()).toBe(false);
  });

  it('runs the query the box holds again when it resumes on the index it kept', async () => {
    const view = await shownFor('alpha');
    view.scheduleQuery('zulu');
    view.deactivate();
    expect(container.textContent).toContain('Alpha Show');

    await view.resume(account);
    await vi.waitFor(() => expect(container.textContent).toContain('No results found.'));
    expect(container.textContent).not.toContain('Alpha Show');
  });

  it('shows no results of an older query while the one typed before leaving reruns', async () => {
    const view = await shownFor('alpha');
    view.scheduleQuery('zulu');
    view.deactivate();
    const hold = holdWorkerTask(task => task === 'search.query');
    onTestFinished(() => { hold.release(); hold.restore(); });

    void view.resume(account);
    await vi.waitFor(() => expect(hold.held).toBe(true));
    expect(container.querySelector('.search-program-row')).toBeNull();
    expect(container.querySelector('.search-view')?.getAttribute('data-search-pending')).toBe('true');
    hold.release();
    await vi.waitFor(() => expect(container.textContent).toContain('No results found.'));
  });

  it('finishes an expansion that two leaves in a row interrupted', async () => {
    playlistMock.channels = [chan('Bravo Quix'), chan('Alpha Zorb')];
    llmMock.isReady.mockReturnValue(true);
    llmMock.run.mockResolvedValue(quixReply);
    const { view } = await openWith();
    await view.setQuery('zorb');
    view.deactivate();
    view.deactivate();
    await new Promise(resolve => setTimeout(resolve, CONFIG.SEARCH.EXPANSION_DELAY_MS + 50));

    await view.resume(account);
    await vi.waitFor(() => expect(container.textContent).toContain('Bravo Quix'), { timeout: 3000 });
  });

  it('shows what changed while away on the results it kept', async () => {
    const view = await shownFor('alpha');
    expect(container.querySelector('.search-program-action')?.textContent).toBe('Set reminder');
    view.deactivate();
    reminderMock.has.mockReturnValue(true);

    const resumed = view.resume(account);
    expect(container.querySelector('.search-program-action')?.textContent).toBe('Reminder set');
    await resumed;
  });
});
