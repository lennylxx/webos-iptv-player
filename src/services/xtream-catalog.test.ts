import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, it, expect, beforeEach, onTestFinished, vi } from 'vitest';
import type { PlaylistEntry } from '../types';
import type { CatalogCompanion, CatalogListState, CatalogRenewal } from './idb-cache';
import type { HeldRecord } from './held-records';

const { clientMock, cacheStore, cacheState } = vi.hoisted(() => ({
  clientMock: {
    getVodCategories: vi.fn(),
    getVodStreams: vi.fn(),
    getVodInfo: vi.fn(),
    getSeriesCategories: vi.fn(),
    getSeries: vi.fn(),
    getSeriesInfo: vi.fn(),
    getAllVodStreams: vi.fn(),
    getAllSeries: vi.fn(),
    syncAllVodStreams: vi.fn(),
    syncAllSeries: vi.fn(),
  },
  cacheStore: new Map<string, {
    key: string;
    timestamp: number;
    data: unknown;
    state?: CatalogListState;
  }>(),
  cacheState: { generation: 0 },
}));

vi.mock('./storage-service', () => ({
  StorageService: {
    getXtreamCatalogRefreshIntervalMs: vi.fn(() => 6 * 60 * 60 * 1000),
  },
}));

vi.mock('./xtream-client', async (importOriginal) => ({
  ...await importOriginal<typeof import('./xtream-client')>(),
  createXtreamClient: () => clientMock,
}));
vi.mock('./idb-cache', () => ({
  catalogCacheGeneration: vi.fn(() => cacheState.generation),
  getCachedCatalog: vi.fn(async (key: string) => cacheStore.get(key) ?? null),
  getCachedCatalogMetadata: vi.fn(async (key: string) => {
    const entry = cacheStore.get(key);
    return entry ? { timestamp: entry.timestamp, ...(entry.state ? { state: entry.state } : {}) } : null;
  }),
  setCachedCatalog: vi.fn(async (
    key: string,
    data: unknown,
    _ttl?: number | null,
    state?: CatalogListState,
    _refused?: (held: HeldRecord, timestamp: number) => Promise<void>,
    options?: { timestamp?: number; companion?: CatalogCompanion },
  ): Promise<number | null> => {
    const timestamp = options?.timestamp ?? Date.now();
    if (options?.timestamp !== undefined && (cacheStore.get(key)?.timestamp ?? -Infinity) > timestamp) return null;
    cacheStore.set(key, { key, timestamp, data, ...(state ? { state } : {}) });
    const companion = options?.companion;
    if (companion) {
      cacheStore.set(companion.key, { key: companion.key, timestamp: companion.timestamp, data: companion.data });
      companion.settled = 'written';
    }
    return timestamp;
  }),
  setCachedCatalogState: vi.fn(async (
    key: string, timestamp: number, state: CatalogListState, _ttl?: number | null, also: CatalogRenewal[] = [],
  ) => {
    const renew = (renewal: { key: string; timestamp: number; state: CatalogListState }): boolean => {
      const entry = cacheStore.get(renewal.key);
      if (!entry || entry.timestamp !== renewal.timestamp) return false;
      cacheStore.set(renewal.key, { ...entry, state: renewal.state });
      return true;
    };
    for (const renewal of also) if (renew(renewal)) renewal.renewed = true;
    return renew({ key, timestamp, state });
  }),
}));

import {
  setCatalogRefreshDelay,
  getSearchCatalogExpiresAt,
  loadAllSeries,
  loadAllVodStreams,
  loadSeries,
  loadSeriesCategories,
  loadSeriesInfo,
  loadVodCategories,
  loadVodInfo,
  onCatalogListRefreshed,
  onCatalogListWritten,
  loadVodStreams,
  refreshPagedCategory,
  syncAllVodStreams,
  forgetAdoptedList,
  WholeCatalogUnavailable,
} from './xtream-catalog';
import { getCachedCatalog, getCachedCatalogMetadata, setCachedCatalog, setCachedCatalogState } from './idb-cache';
import { CONFIG } from '../config';
import { heldRecord, holdRecord } from './held-records';
import { XtreamRequestError } from './xtream-client';
import { StorageService } from './storage-service';

const account: PlaylistEntry = {
  id: 'x1', name: 'X', url: 'http://host:8080', source: 'xtream', xtream: { username: 'u', password: 'p' },
};

// Background refreshes chain a few promises; a macrotask drains them all.
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function pause() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function seedWholeList(key: string, data: unknown[], timestamp = Date.now()): void {
  cacheStore.set(key, {
    key, timestamp, data,
    state: { complete: true, refreshAfter: timestamp + CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS },
  });
}

beforeEach(() => {
  cacheStore.clear();
  cacheState.generation = 0;
  vi.clearAllMocks();
  vi.mocked(StorageService.getXtreamCatalogRefreshIntervalMs)
    .mockReturnValue(CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS);
  clientMock.getVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
  clientMock.getSeriesCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
});

describe('xtream-catalog', () => {
  it('uses the oldest whole-catalog timestamp for Search memory expiry without reading payloads', async () => {
    const oldest = Date.now() - 2 * 60 * 60 * 1000;
    seedWholeList('x1|vod_all', [], oldest);
    seedWholeList('x1|series_all', [], Date.now() - 60 * 60 * 1000);

    expect(await getSearchCatalogExpiresAt('x1'))
      .toBe(oldest + CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS);
    expect(getCachedCatalog).not.toHaveBeenCalled();
  });

  it('fetches on a cold cache and writes the result under an account-scoped key', async () => {
    clientMock.getVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
    const out = await loadVodCategories(account);
    expect(out).toEqual([{ id: '1', name: 'Cat A' }]);
    expect(clientMock.getVodCategories).toHaveBeenCalledTimes(1);
    expect(setCachedCatalog).toHaveBeenCalledWith(
      'x1|vod_categories',
      out,
      CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
    );
  });

  it('evaluates freshness against the configured catalog interval', async () => {
    vi.mocked(StorageService.getXtreamCatalogRefreshIntervalMs)
      .mockReturnValue(12 * 60 * 60 * 1000);
    const cached = [{ id: '1', name: 'Cached' }];
    cacheStore.set('x1|vod_categories', {
      key: 'x1|vod_categories',
      timestamp: Date.now() - 8 * 60 * 60 * 1000,
      data: cached,
    });

    expect(await loadVodCategories(account)).toEqual(cached);
    expect(clientMock.getVodCategories).not.toHaveBeenCalled();
  });

  it('returns fresh cache without calling the client', async () => {
    cacheStore.set('x1|vod_streams|1', { key: 'x1|vod_streams|1', timestamp: Date.now(), data: [{ accountId: 'x1', streamId: '10' }] });
    const out = await loadVodStreams(account, '1');
    expect(out).toEqual([{ accountId: 'x1', streamId: '10' }]);
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
  });

  it('shares an expired page refresh and honors the renewed snapshot without a body read', async () => {
    const key = 'x1|series|1';
    const data = [{ accountId: 'x1', seriesId: 's1' }];
    const timestamp = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set(key, { key, timestamp, data });
    const gate = pause();
    clientMock.getSeries.mockImplementationOnce(async () => { await gate.wait; return data; });
    const snapshot = { timestamp, count: data.length };
    refreshPagedCategory(account, 'series', '1', snapshot);
    refreshPagedCategory(account, 'series', '1', snapshot);
    await settle();
    expect(clientMock.getSeries).toHaveBeenCalledOnce();
    expect(getCachedCatalog).not.toHaveBeenCalled();
    gate.release();
    await settle();
    expect(setCachedCatalogState).toHaveBeenCalledOnce();
    expect(setCachedCatalog).not.toHaveBeenCalled();
    vi.mocked(getCachedCatalog).mockClear();
    refreshPagedCategory(account, 'series', '1', { ...snapshot, state: cacheStore.get(key)?.state });
    await settle();
    expect(clientMock.getSeries).toHaveBeenCalledOnce();
    expect(getCachedCatalog).not.toHaveBeenCalled();
  });

  it('caches the sorting fields of both category lists', async () => {
    const movies = [{ accountId: 'x1', streamId: '10', addedAt: 1000, year: 2020 }];
    const series = [{ accountId: 'x1', seriesId: 's1', addedAt: 2000 }];
    clientMock.getVodStreams.mockResolvedValue(movies);
    clientMock.getSeries.mockResolvedValue(series);

    expect(await loadVodStreams(account, '1')).toEqual(movies);
    expect(await loadSeries(account, '1')).toEqual(series);
    expect(cacheStore.get('x1|vod_streams|1')?.data).toEqual(movies);
    expect(cacheStore.get('x1|series|1')?.data).toEqual(series);
  });

  it('logs the list resource without account and category IDs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|series|1', { key: 'x1|series|1', timestamp: stale, data: [{ accountId: 'x1', seriesId: 's1' }] });
    clientMock.getSeries.mockRejectedValue(new XtreamRequestError('request_failed', 'down'));
    await loadSeries(account, '1');
    await settle();
    expect(warn).toHaveBeenCalledWith(
      '[Catalog]', expect.any(String), 'event=xtream.catalog.stale', 'resource=series',
      'reason=request_failed', 'items=1', expect.anything(),
    );
    warn.mockRestore();
  });

  it('serves a stale list at once and refreshes it in the background', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_categories', { key: 'x1|vod_categories', timestamp: stale, data: [{ id: 'old', name: 'Old' }] });
    let release!: () => void;
    clientMock.getVodCategories.mockImplementation(() => new Promise(resolve => {
      release = () => resolve([{ id: '1', name: 'Cat A' }]);
    }));

    expect(await loadVodCategories(account)).toEqual([{ id: 'old', name: 'Old' }]);
    expect(clientMock.getVodCategories).toHaveBeenCalledTimes(1);
    expect(setCachedCatalog).not.toHaveBeenCalled();

    release();
    await settle();
    expect(setCachedCatalog).toHaveBeenCalledWith(
      'x1|vod_categories',
      [{ id: '1', name: 'Cat A' }],
      CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
    );
    expect(await loadVodCategories(account)).toEqual([{ id: '1', name: 'Cat A' }]);
    expect(clientMock.getVodCategories).toHaveBeenCalledTimes(1);
  });

  it('notifies refresh listeners once a background refresh replaces a list', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_categories', { key: 'x1|vod_categories', timestamp: stale, data: [{ id: 'old', name: 'Old' }] });
    clientMock.getVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
    const listener = vi.fn();
    const stop = onCatalogListRefreshed(listener);

    await loadVodCategories(account);
    await settle();
    stop();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith('x1|vod_categories');
  });

  it('notifies write listeners for a cold fetch and a background refresh, not a cache hit', async () => {
    const listener = vi.fn();
    const stop = onCatalogListWritten(listener);
    clientMock.getVodStreams.mockResolvedValue([{ accountId: 'x1', streamId: '10', name: 'Movie One' }]);
    await loadAllVodStreams(account);
    expect(listener.mock.calls).toEqual([
      ['x1|vod_categories'], ['x1|vod_streams|1'], ['x1|vod_all'],
    ]);

    await loadAllVodStreams(account);
    expect(listener).toHaveBeenCalledTimes(3);

    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    seedWholeList('x1|series_all', [{ id: 'old' }], stale);
    clientMock.getSeries.mockResolvedValue([{ accountId: 'x1', seriesId: '20', name: 'Series One' }]);
    await loadAllSeries(account);
    await settle();
    stop();
    expect(listener.mock.calls).toEqual([
      ['x1|vod_categories'], ['x1|vod_streams|1'], ['x1|vod_all'],
      ['x1|series_categories'], ['x1|series|1'], ['x1|series_all'],
    ]);
  });

  it('shares one background refresh per key and detaches it from the caller signal', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_streams|1', { key: 'x1|vod_streams|1', timestamp: stale, data: [{ accountId: 'x1', streamId: 'old' }] });
    clientMock.getVodStreams.mockResolvedValue([{ accountId: 'x1', streamId: '10' }]);
    const controller = new AbortController();

    await Promise.all([
      loadVodStreams(account, '1', controller.signal),
      loadVodStreams(account, '1'),
    ]);
    controller.abort();
    await settle();

    expect(clientMock.getVodStreams).toHaveBeenCalledTimes(1);
    expect(clientMock.getVodStreams).toHaveBeenCalledWith('1', undefined);
    expect(cacheStore.get('x1|vod_streams|1')?.data).toEqual([{ accountId: 'x1', streamId: '10' }]);
  });

  it('drops a background refresh that finishes after the catalog cache was cleared', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_categories', { key: 'x1|vod_categories', timestamp: stale, data: [{ id: 'old', name: 'Old' }] });
    let release!: () => void;
    clientMock.getVodCategories.mockImplementation(() => new Promise(resolve => {
      release = () => resolve([{ id: '1', name: 'Cat A' }]);
    }));

    await loadVodCategories(account);
    cacheState.generation++;
    cacheStore.clear();
    release();
    await settle();

    expect(setCachedCatalog).not.toHaveBeenCalled();
    expect(cacheStore.size).toBe(0);
  });

  it('holds stale downloads while tuning and resumes them without delaying an explicit cache miss', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    for (const id of ['1', '2']) {
      const key = 'x1|vod_streams|' + id;
      cacheStore.set(key, { key, timestamp: stale, data: [{ accountId: 'x1', streamId: 'old' }] });
    }
    clientMock.getVodStreams.mockResolvedValue([{ accountId: 'x1', streamId: 'new' }]);
    setCatalogRefreshDelay(() => 10000);
    try {
      await loadVodStreams(account, '1');
      await loadVodStreams(account, '2');
      expect(clientMock.getVodStreams).not.toHaveBeenCalled();
      cacheStore.delete('x1|vod_streams|2');
      expect((await loadVodStreams(account, '2'))[0].streamId).toBe('new');
      expect(clientMock.getVodStreams.mock.calls.map(call => call[0])).toEqual(['2']);
    } finally {
      setCatalogRefreshDelay(() => 0);
    }
    await settle();
    expect(clientMock.getVodStreams.mock.calls.map(call => call[0])).toEqual(['2', '1']);
  });

  it('runs at most two background refreshes at a time and queues the rest', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    for (const id of ['1', '2', '3']) {
      cacheStore.set(`x1|vod_streams|${id}`, { key: `x1|vod_streams|${id}`, timestamp: stale, data: [{ accountId: 'x1', streamId: 'old' }] });
    }
    const releases = new Map<string, () => void>();
    clientMock.getVodStreams.mockImplementation((id: string) => new Promise(resolve => {
      releases.set(id, () => resolve([{ accountId: 'x1', streamId: `new${id}` }]));
    }));

    await Promise.all(['1', '2', '3'].map(id => loadVodStreams(account, id)));
    expect(clientMock.getVodStreams.mock.calls.map(call => call[0])).toEqual(['1', '2']);

    releases.get('1')!();
    await settle();
    expect(clientMock.getVodStreams.mock.calls.map(call => call[0])).toEqual(['1', '2', '3']);

    releases.get('2')!();
    releases.get('3')!();
    await settle();
    expect(cacheStore.get('x1|vod_streams|3')?.data).toEqual([{ accountId: 'x1', streamId: 'new3' }]);
  });

  it('skips a queued background refresh once the catalog cache is cleared', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    for (const id of ['1', '2', '3']) {
      cacheStore.set(`x1|vod_streams|${id}`, { key: `x1|vod_streams|${id}`, timestamp: stale, data: [{ accountId: 'x1', streamId: 'old' }] });
    }
    const releases: Array<() => void> = [];
    clientMock.getVodStreams.mockImplementation(() => new Promise(resolve => {
      releases.push(() => resolve([]));
    }));

    await Promise.all(['1', '2', '3'].map(id => loadVodStreams(account, id)));
    cacheState.generation++;
    releases.forEach(release => release());
    await settle();

    expect(clientMock.getVodStreams).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['vod_categories', loadVodCategories, clientMock.getVodCategories],
    ['series_categories', loadSeriesCategories, clientMock.getSeriesCategories],
  ] as const)('renews standalone %s without rewriting or invalidating it', async (resource, load, fetch) => {
    const key = `x1|${resource}`;
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const rows = [{ id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' }];
    cacheStore.set(key, { key, timestamp: stale, data: rows });
    fetch.mockResolvedValue(rows.map(row => ({ ...row })));
    const refreshed = vi.fn<(key: string, changed?: boolean) => void>();
    const written = vi.fn<(key: string) => void>();
    onTestFinished(onCatalogListRefreshed(refreshed));
    onTestFinished(onCatalogListWritten(written));

    expect(await load(account)).toEqual(rows);
    await settle();
    expect(cacheStore.get(key)?.timestamp).toBe(stale);
    expect(refreshed).toHaveBeenCalledExactlyOnceWith(key, false);
    expect(written).not.toHaveBeenCalled();
    expect(setCachedCatalog).not.toHaveBeenCalled();
    expect(await load(account)).toEqual(rows);
    await settle();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('shares validated rows with an overlapping stale read when renewal fails', async () => {
    const key = 'x1|vod_streams|1';
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const rows = [{ accountId: 'x1', streamId: '10', name: 'Item 1' }];
    const entry = { key, timestamp: stale, data: rows };
    cacheStore.set(key, entry);
    const network = pause(), reading = pause();
    clientMock.getVodStreams.mockImplementation(async () => { await network.wait; return rows; });
    vi.mocked(setCachedCatalogState).mockResolvedValueOnce(false);
    await loadVodStreams(account, '1');
    vi.mocked(getCachedCatalog).mockImplementationOnce(async () => { await reading.wait; return entry; });
    const slow = loadVodStreams(account, '1');
    network.release();
    await settle();
    reading.release();
    expect(await slow).toEqual(rows);
    await settle();
    expect(clientMock.getVodStreams).toHaveBeenCalledOnce();
    expect(setCachedCatalog).not.toHaveBeenCalled();
  });

  it('does not restore an evicted partition if the cache was cleared during renewal', async () => {
    const key = 'x1|vod_streams|1';
    const rows = [{ accountId: 'x1', streamId: '10', name: 'Item 1' }];
    cacheStore.set(key, { key, timestamp: Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1, data: rows });
    clientMock.getVodStreams.mockResolvedValue(rows);
    vi.mocked(setCachedCatalogState).mockImplementationOnce(async () => {
      cacheState.generation++;
      cacheStore.clear();
      return false;
    });
    expect(await loadVodStreams(account, '1')).toEqual(rows);
    await settle();
    expect(setCachedCatalogState).toHaveBeenCalledOnce();
    expect(setCachedCatalog).not.toHaveBeenCalled();
    expect(cacheStore.size).toBe(0);
  });

  it('clears the stale VOD category when a background refresh succeeds with an empty list', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_streams|1', { key: 'x1|vod_streams|1', timestamp: stale, data: [{ accountId: 'x1', streamId: '10' }] });
    clientMock.getVodStreams.mockResolvedValue([]);
    const out = await loadVodStreams(account, '1');
    await settle();
    expect(out).toEqual([{ accountId: 'x1', streamId: '10' }]);
    expect(setCachedCatalog).toHaveBeenCalledWith(
      'x1|vod_streams|1', [], CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
    );
    expect(cacheStore.get('x1|vod_streams|1')?.data).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('falls back to stale VOD info when a stale re-fetch returns null', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const info = { plot: 'old', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0, poster: '', backdrop: '', imdbId: '', tmdbId: '', year: 0 };
    cacheStore.set('x1|vod_info|10', { key: 'x1|vod_info|10', timestamp: stale, data: info });
    clientMock.getVodInfo.mockResolvedValue(null);
    expect(await loadVodInfo(account, '10')).toEqual(info);
    expect(setCachedCatalog).not.toHaveBeenCalled();
  });

  it('caches VOD info and skips the write on a null response', async () => {
    clientMock.getVodInfo.mockResolvedValueOnce({ plot: 'p', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0, poster: '', backdrop: '', imdbId: '', tmdbId: '', year: 0 });
    const ok = await loadVodInfo(account, '10');
    expect(ok?.plot).toBe('p');
    expect(setCachedCatalog).toHaveBeenCalledWith(
      'x1|vod_info|10',
      ok,
      CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
    );

    clientMock.getVodInfo.mockResolvedValueOnce(null);
    (setCachedCatalog as unknown as { mockClear: () => void }).mockClear();
    expect(await loadVodInfo(account, '11')).toBeNull();
    expect(setCachedCatalog).not.toHaveBeenCalled();
  });

  it('reads through getCachedCatalog before fetching', async () => {
    clientMock.getVodCategories.mockResolvedValue([]);
    await loadVodCategories(account);
    expect(getCachedCatalog).toHaveBeenCalledWith('x1|vod_categories');
  });

  it('keeps stale data after a failed background refresh but surfaces cold-cache failures', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_categories', {
      key: 'x1|vod_categories',
      timestamp: stale,
      data: [{ id: 'old', name: 'Old' }],
    });
    clientMock.getVodCategories.mockRejectedValue(new XtreamRequestError(
      'too_large',
      'Xtream response exceeded its size limit',
    ));

    await expect(loadVodCategories(account)).resolves.toEqual([{ id: 'old', name: 'Old' }]);
    await settle();
    expect(cacheStore.get('x1|vod_categories')?.data).toEqual([{ id: 'old', name: 'Old' }]);
    cacheStore.clear();
    await expect(loadVodCategories(account)).rejects.toMatchObject({ code: 'too_large' });
  });

  it('propagates cancellation and never writes the cancelled response', async () => {
    const controller = new AbortController();
    clientMock.getVodCategories.mockImplementation(async (signal: AbortSignal) => {
      controller.abort();
      expect(signal.aborted).toBe(true);
      return [{ id: '1', name: 'Cat A' }];
    });

    await expect(loadVodCategories(account, controller.signal))
      .rejects.toMatchObject({ code: 'cancelled' });
    expect(setCachedCatalog).not.toHaveBeenCalled();
  });

  it('shares a cold list without tying it to the first browser', async () => {
    const controller = new AbortController();
    const rows = [{ id: '1', name: 'Cat A' }];
    let answer!: () => void;
    clientMock.getVodCategories.mockReturnValue(new Promise(resolve => { answer = () => resolve(rows); }));
    const leaving = expect(loadVodCategories(account, controller.signal)).rejects.toMatchObject({ code: 'cancelled' });
    const staying = loadVodCategories(account);
    await settle();
    controller.abort();
    answer();
    await leaving;
    expect(await staying).toEqual(rows);
    expect(clientMock.getVodCategories).toHaveBeenCalledOnce();
    expect(setCachedCatalog).toHaveBeenCalledOnce();
  });

  it('does not let an abandoned download replace a newer result even if the provider ignores cancellation', async () => {
    let finish!: () => void;
    const controller = new AbortController();
    clientMock.getVodStreams.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve([{ streamId: 'old' }]);
    })).mockResolvedValueOnce([{ streamId: 'new' }]);
    const first = expect(loadVodStreams(account, '1', controller.signal)).rejects.toMatchObject({ code: 'cancelled' });
    await settle();
    controller.abort();
    await loadVodStreams(account, '1');
    finish();
    await first;
    await settle();
    expect(cacheStore.get('x1|vod_streams|1')?.data).toEqual([{ streamId: 'new' }]);
    expect(setCachedCatalog).toHaveBeenCalledOnce();
  });

  it('does not serve stale data to a cancelled caller', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_categories', {
      key: 'x1|vod_categories',
      timestamp: stale,
      data: [{ id: 'old', name: 'Old' }],
    });
    const controller = new AbortController();
    controller.abort();

    await expect(loadVodCategories(account, controller.signal))
      .rejects.toMatchObject({ code: 'cancelled' });
    expect(clientMock.getVodCategories).not.toHaveBeenCalled();
  });
});

describe('xtream-catalog series', () => {
  const info = { seasons: [1], episodesBySeason: { 1: [{ id: 'e1', title: 'Episode One', season: 1, episode: 1, containerExtension: 'mp4', durationSecs: 0, plot: '', poster: '' }] } };

  it('fetches series categories on a cold cache and writes an account-scoped key', async () => {
    clientMock.getSeriesCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
    const out = await loadSeriesCategories(account);
    expect(out).toEqual([{ id: '1', name: 'Cat A' }]);
    expect(clientMock.getSeriesCategories).toHaveBeenCalledTimes(1);
    expect(setCachedCatalog).toHaveBeenCalledWith(
      'x1|series_categories',
      out,
      CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
    );
  });

  it('returns a fresh series list without calling the client', async () => {
    cacheStore.set('x1|series|1', { key: 'x1|series|1', timestamp: Date.now(), data: [{ accountId: 'x1', seriesId: 's1' }] });
    const out = await loadSeries(account, '1');
    expect(out).toEqual([{ accountId: 'x1', seriesId: 's1' }]);
    expect(clientMock.getSeries).not.toHaveBeenCalled();
  });

  it('serves a stale series list and refreshes it in the background', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|series|1', { key: 'x1|series|1', timestamp: stale, data: [{ accountId: 'x1', seriesId: 'old' }] });
    clientMock.getSeries.mockResolvedValue([{ accountId: 'x1', seriesId: 's1' }]);
    expect(await loadSeries(account, '1')).toEqual([{ accountId: 'x1', seriesId: 'old' }]);
    await settle();
    expect(clientMock.getSeries).toHaveBeenCalledWith('1', undefined);
    expect(await loadSeries(account, '1')).toEqual([{ accountId: 'x1', seriesId: 's1' }]);
  });

  it('clears the stale series category when a background refresh succeeds with an empty list', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|series|1', { key: 'x1|series|1', timestamp: stale, data: [{ accountId: 'x1', seriesId: 's1' }] });
    clientMock.getSeries.mockResolvedValue([]);
    const out = await loadSeries(account, '1');
    await settle();
    warn.mockRestore();
    expect(out).toEqual([{ accountId: 'x1', seriesId: 's1' }]);
    expect(setCachedCatalog).toHaveBeenCalledWith(
      'x1|series|1', [], CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
    );
    expect(cacheStore.get('x1|series|1')?.data).toEqual([]);
  });

  it('caches series info and skips the write on a null response', async () => {
    clientMock.getSeriesInfo.mockResolvedValueOnce(info);
    const ok = await loadSeriesInfo(account, 's1');
    expect(ok?.seasons).toEqual([1]);
    expect(setCachedCatalog).toHaveBeenCalledWith(
      'x1|series_info|s1',
      ok,
      CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
    );

    clientMock.getSeriesInfo.mockResolvedValueOnce(null);
    (setCachedCatalog as unknown as { mockClear: () => void }).mockClear();
    expect(await loadSeriesInfo(account, 's2')).toBeNull();
    expect(setCachedCatalog).not.toHaveBeenCalled();
  });

  it('reads through getCachedCatalog before fetching series info', async () => {
    clientMock.getSeriesInfo.mockResolvedValue(info);
    await loadSeriesInfo(account, 's1');
    expect(getCachedCatalog).toHaveBeenCalledWith('x1|series_info|s1');
  });

  it('falls back to stale series info when a stale re-fetch returns null', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|series_info|s1', { key: 'x1|series_info|s1', timestamp: stale, data: info });
    clientMock.getSeriesInfo.mockResolvedValue(null);
    expect(await loadSeriesInfo(account, 's1')).toEqual(info);
    expect(setCachedCatalog).not.toHaveBeenCalled();
  });
});

describe('xtream-catalog whole-catalog (search)', () => {
  describe.each([
    {
      resource: 'vod_all',
      load: loadAllVodStreams,
      categories: clientMock.getVodCategories,
      items: clientMock.getVodStreams,
      idKey: 'streamId',
      categoryKey: 'vod_categories',
      itemKey: 'vod_streams',
    },
    {
      resource: 'series_all',
      load: loadAllSeries,
      categories: clientMock.getSeriesCategories,
      items: clientMock.getSeries,
      idKey: 'seriesId',
      categoryKey: 'series_categories',
      itemKey: 'series',
    },
  ])('$resource category partitions', ({ resource, load, categories, items, idKey, categoryKey, itemKey }) => {
    const failure = new XtreamRequestError('too_large', 'Response exceeds limit');
    const first = { accountId: 'x1', [idKey]: '10', name: 'Item One', categoryId: '1' };
    const second = { accountId: 'x1', [idKey]: '20', name: 'Item Two', categoryId: '2' };
    const third = { accountId: 'x1', [idKey]: '30', name: 'Item Three', categoryId: '3' };
    const key = `x1|${resource}`;
    const partitionKey = (id: string) => `x1|${itemKey}|${id}`;

    beforeEach(() => {
      categories.mockResolvedValue([
        { id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' }, { id: '3', name: 'Cat C' },
      ]);
      items.mockImplementation(async (categoryId?: string) => {
        if (categoryId === undefined) throw failure;
        return categoryId === '1' ? [first] : categoryId === '2' ? [second] : [third];
      });
    });

    it.each(['1', '2'])('merges membership when the second partition reports category %s', async reported => {
      items.mockImplementation(async (id: string) => id === '1' ? [first] : id === '2'
        ? [{ ...first, categoryId: reported }] : [third]);
      expect(await load(account)).toEqual([{ ...first, categoryIds: ['1', '2'] }, third]);
      expect(cacheStore.get(partitionKey('1'))?.data).toEqual([first]);
      expect(cacheStore.get(partitionKey('2'))?.data).toEqual([{ ...first, categoryId: reported }]);
      expect(first).not.toHaveProperty('categoryIds');
    });

    it('shares category and item requests between a cold browser and per-category search', async () => {
      const names = resource === 'vod_all' ? loadVodCategories : loadSeriesCategories;
      const browse = resource === 'vod_all' ? loadVodStreams : loadSeries;
      let finish!: () => void;
      items.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve([first]); }));
      const all = load(account);
      const listing = names(account);
      const one = browse(account, '1');
      await settle();
      finish();
      expect(await one).toEqual([first]);
      expect(await listing).toHaveLength(3);
      expect(await all).toEqual([first, second, third]);
      expect(categories).toHaveBeenCalledOnce();
      expect(items.mock.calls.filter(([id]) => id === '1')).toHaveLength(1);
      expect(vi.mocked(setCachedCatalog).mock.calls.filter(([k]) => k === partitionKey('1'))).toHaveLength(1);
    });

    it('joins a stale browser refresh instead of overwriting the same partition from search', async () => {
      const browse = resource === 'vod_all' ? loadVodStreams : loadSeries;
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      const key = partitionKey('1');
      cacheStore.set(key, { key, timestamp: stale, data: [first] });
      const current = { ...first, name: 'Updated' };
      let finish!: () => void;
      items.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve([current]); }));
      expect(await browse(account, '1')).toEqual([first]);
      const all = load(account);
      await settle();
      finish();
      expect(await all).toEqual([current, second, third]);
      await settle();
      expect(cacheStore.get(key)?.data).toEqual([current]);
      expect(items.mock.calls.filter(([id]) => id === '1')).toHaveLength(1);
    });

    it.each(['miss', 'stale'])('ignores a late browser %s after Search wrote the same partition', async kind => {
      const browse = resource === 'vod_all' ? loadVodStreams : loadSeries;
      const part = partitionKey('1');
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      const old = { key: part, timestamp: stale, data: [{ ...first, name: 'Old' }] };
      let release!: () => void;
      const delayed = new Promise<void>(resolve => { release = resolve; });
      vi.mocked(getCachedCatalog).mockImplementationOnce(async () => {
        await delayed;
        return kind === 'stale' ? old : null;
      });
      const page = browse(account, '1');
      expect(await load(account)).toEqual([first, second, third]);
      items.mockResolvedValue([{ ...first, name: 'Duplicate' }]);
      release();
      const served = await page;
      await settle();
      expect(items.mock.calls.filter(([id]) => id === '1')).toHaveLength(1);
      expect(vi.mocked(setCachedCatalog).mock.calls.filter(([k]) => k === part)).toHaveLength(1);
      expect(served).toEqual([first]);
      expect(cacheStore.get(part)?.data).toEqual([first]);
    });

    it('loads two categories at a time and preserves snapshot order despite out-of-order completion', async () => {
      const controller = new AbortController();
      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      items.mockImplementationOnce(() => new Promise(resolve => {
        releaseFirst = () => resolve([first]);
      })).mockImplementationOnce(() => new Promise(resolve => {
        releaseSecond = () => resolve([first, second]);
      }));

      const pending = load(account, controller.signal).then(
        data => ({ data }),
        (error: unknown) => ({ error }),
      );
      await vi.waitFor(() => expect(items).toHaveBeenCalledTimes(2));
      const requestSignal = categories.mock.calls[0][0] as AbortSignal;
      expect(requestSignal).toBeInstanceOf(AbortSignal);
      expect(cacheStore.has(key)).toBe(false);
      releaseSecond();
      await vi.waitFor(() => expect(items).toHaveBeenCalledTimes(3));
      expect(cacheStore.has(key)).toBe(false);
      releaseFirst();

      const merged = [{ ...first, categoryIds: ['1', '2'] }, second, third];
      expect(await pending).toEqual({ data: merged });
      expect(items.mock.calls.map(([id]) => id)).toEqual(['1', '2', '3']);
      expect(items.mock.calls.every(([, signal]) => signal instanceof AbortSignal)).toBe(true);
      expect(cacheStore.get(key)).toMatchObject({
        data: merged, state: { complete: true },
      });
      expect(cacheStore.get(partitionKey('1'))?.data).toEqual([first]);

      expect(await load(account)).toEqual(merged);
      expect(items).toHaveBeenCalledTimes(3);
    });

    it('continues after a category fails and marks the available snapshot incomplete', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      items.mockImplementation(async (categoryId?: string) => {
        if (categoryId === undefined || categoryId === '1') throw failure;
        return categoryId === '2' ? [second] : [third];
      });

      expect(await load(account)).toEqual([second, third]);
      expect(items.mock.calls.map(call => call[0])).toEqual(['1', '2', '3']);
      expect(cacheStore.has(partitionKey('1'))).toBe(false);
      expect(cacheStore.get(partitionKey('2'))?.data).toEqual([second]);
      expect(cacheStore.get(key)).toMatchObject({
        data: [second, third],
        state: { complete: false, refreshAfter: expect.any(Number) },
      });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        '[Catalog]',
        'Catalog is incomplete; failed partitions will be retried',
        'event=xtream.catalog.partial',
        `resource=${resource}`,
        'categories=3',
        'failed=1',
        'stale=0',
        'missing=1',
        'categoryListFailed=false',
        'deferred=0',
        'budgetExhausted=false',
      );
      warn.mockRestore();
    });

    it('retains a failed category cache while refreshing the other categories', async () => {
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      cacheStore.set(partitionKey('1'), { key: partitionKey('1'), timestamp: stale, data: [first] });
      items.mockRejectedValueOnce(failure);

      expect(await load(account)).toEqual([first, second, third]);
      expect(cacheStore.get(partitionKey('1'))?.timestamp).toBe(stale);
      expect(cacheStore.get(key)?.state?.complete).toBe(false);
    });

    it('retains a failed category from the previous whole snapshot when its partition was evicted', async () => {
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      seedWholeList(key, [first], stale);
      items.mockRejectedValueOnce(failure);
      const listener = vi.fn();
      const stop = onCatalogListRefreshed(listener);

      expect(await load(account)).toEqual([first]);
      await settle();
      stop();

      expect(cacheStore.get(key)?.data).toEqual([first, second, third]);
      expect(cacheStore.get(key)?.state?.complete).toBe(false);
      expect(listener).toHaveBeenCalledExactlyOnceWith(key);
    });

    it('holds no served stale list while its refresh runs, and still reuses its categories', async () => {
      setFlagsFromString('--expose-gc');
      const gc = runInNewContext('gc') as () => void;
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      seedWholeList(key, [first], stale);
      // Each read is a copy, as IndexedDB's are.
      const read = vi.mocked(getCachedCatalog);
      const original = read.getMockImplementation()!;
      read.mockImplementation(async (k: string) => {
        const entry = cacheStore.get(k);
        return entry ? { ...entry, data: structuredClone(entry.data) } : null;
      });
      onTestFinished(() => { read.mockImplementation(original); });
      let releaseCategories!: () => void;
      categories.mockImplementationOnce(() => new Promise(resolve => {
        releaseCategories = () => resolve([
          { id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' }, { id: '3', name: 'Cat C' },
        ]);
      }));
      items.mockRejectedValueOnce(failure);

      const served = new WeakRef(await load(account));
      onTestFinished(() => releaseCategories());
      await vi.waitFor(() => expect(categories).toHaveBeenCalled());
      await settle();
      // The mock's own record of each read it served is not the app's.
      read.mockClear();
      gc();
      gc();
      expect(served.deref()).toBeUndefined();

      releaseCategories();
      await vi.waitFor(() => expect(cacheStore.get(key)?.state?.complete).toBe(false));
      expect(cacheStore.get(key)?.data).toEqual([first, second, third]);
    });

    it('fails a refresh whose failed category had to fall back to a list evicted since it was served', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      seedWholeList(key, [first, second, third], stale);
      const read = vi.mocked(getCachedCatalog);
      const original = read.getMockImplementation()!;
      let served = false;
      // Storage pressure evicts the list once it was served.
      read.mockImplementation(async (k: string) => {
        if (k !== key) return original(k);
        if (served) return null;
        served = true;
        return original(k);
      });
      onTestFinished(() => { read.mockImplementation(original); });
      items.mockRejectedValueOnce(failure);
      const listener = vi.fn();
      const stop = onCatalogListRefreshed(listener);
      onTestFinished(stop);

      expect(await load(account)).toEqual([first, second, third]);
      await vi.waitFor(() => expect(warn.mock.calls.some(call => call.includes('reason=request_failed'))).toBe(true));

      expect(cacheStore.get(key)).toMatchObject({ timestamp: stale, data: [first, second, third] });
      expect(listener).not.toHaveBeenCalled();
    });

    it('retries only the failed category after the partial snapshot retry delay', async () => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      items.mockRejectedValueOnce(failure);
      expect(await load(account)).toEqual([second, third]);
      const state = cacheStore.get(key)?.state;
      expect(state?.refreshAfter).toBeGreaterThan(now);
      expect(state?.refreshAfter).toBeLessThan(now + CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS);
      const other = resource === 'vod_all' ? 'series_all' : 'vod_all';
      seedWholeList(`x1|${other}`, [], now);
      expect(await getSearchCatalogExpiresAt('x1')).toBe(state?.refreshAfter);

      expect(await load(account)).toEqual([second, third]);
      expect(items).toHaveBeenCalledTimes(3);
      clock.mockReturnValue(state!.refreshAfter);
      expect(await load(account)).toEqual([second, third]);
      await settle();

      expect(items.mock.calls.map(call => call[0])).toEqual(['1', '2', '3', '1']);
      expect(categories).toHaveBeenCalledTimes(1);
      expect(cacheStore.get(key)).toMatchObject({
        data: [first, second, third], state: { complete: true },
      });
      expect(await getSearchCatalogExpiresAt('x1'))
        .toBe(now + CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS);
      clock.mockRestore();
    });

    it('uses fresh category and item partitions without requesting them again', async () => {
      cacheStore.set(`x1|${categoryKey}`, {
        key: `x1|${categoryKey}`, timestamp: Date.now(), data: [{ id: '1', name: 'Cat A' }],
      });
      cacheStore.set(partitionKey('1'), { key: partitionKey('1'), timestamp: Date.now(), data: [first] });

      expect(await load(account)).toEqual([first]);
      expect(categories).not.toHaveBeenCalled();
      expect(items).not.toHaveBeenCalled();
    });

    it('propagates failure when no category has any available data', async () => {
      items.mockRejectedValue(failure);

      await expect(load(account)).rejects.toBe(failure);
      expect(items).toHaveBeenCalledTimes(3);
      expect(cacheStore.has(key)).toBe(false);
    });

    it('propagates a cold category-list failure without requesting items', async () => {
      categories.mockRejectedValueOnce(failure);

      await expect(load(account)).rejects.toBe(failure);
      expect(items).not.toHaveBeenCalled();
      expect(cacheStore.has(key)).toBe(false);
    });

    it('rejects a cold empty category list without caching it and retries on the next category load', async () => {
      categories.mockResolvedValueOnce([]);

      await expect(load(account)).rejects.toMatchObject({ code: 'request_failed' });
      expect(items).not.toHaveBeenCalled();
      expect(cacheStore.has(`x1|${categoryKey}`)).toBe(false);
      expect(cacheStore.has(key)).toBe(false);

      const loadCategories = resource === 'vod_all' ? loadVodCategories : loadSeriesCategories;
      expect(await loadCategories(account)).toEqual([
        { id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' }, { id: '3', name: 'Cat C' },
      ]);
      expect(categories).toHaveBeenCalledTimes(2);
      expect(await load(account)).toEqual([first, second, third]);
      expect(cacheStore.get(key)?.state?.complete).toBe(true);
      expect(categories).toHaveBeenCalledTimes(2);
    });

    it('uses a stale category list on failure but schedules another category-list refresh', async () => {
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      cacheStore.set(`x1|${categoryKey}`, {
        key: `x1|${categoryKey}`, timestamp: stale, data: [{ id: '1', name: 'Cat A' }],
      });
      categories.mockRejectedValueOnce(failure);

      expect(await load(account)).toEqual([first]);
      expect(cacheStore.get(`x1|${categoryKey}`)?.timestamp).toBe(stale);
      expect(cacheStore.get(key)?.state?.complete).toBe(false);
    });

    it('caches successful empty categories and does not repeatedly load them', async () => {
      categories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
      items.mockResolvedValue([]);

      expect(await load(account)).toEqual([]);
      expect(cacheStore.get(partitionKey('1'))?.data).toEqual([]);
      expect(cacheStore.get(key)).toMatchObject({ data: [], state: { complete: true } });
      expect(await load(account)).toEqual([]);
      expect(items).toHaveBeenCalledTimes(1);
    });

    it('renews unchanged names and partitions, including empty lists, but writes reordered items', async () => {
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      const names = `x1|${categoryKey}`;
      const extra = { ...second, [idKey]: '21' };
      cacheStore.set(names, { key: names, timestamp: stale, data: [
        { id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' }, { id: '3', name: 'Cat C' },
      ] });
      cacheStore.set(partitionKey('1'), { key: partitionKey('1'), timestamp: stale, data: [{ ...first }] });
      cacheStore.set(partitionKey('2'), { key: partitionKey('2'), timestamp: stale, data: [extra, second] });
      cacheStore.set(partitionKey('3'), { key: partitionKey('3'), timestamp: stale, data: [] });
      items.mockImplementation(async (id: string) => id === '1' ? [first] : id === '2' ? [second, extra] : []);

      expect(await load(account)).toEqual([first, second, extra]);
      expect(vi.mocked(setCachedCatalog).mock.calls.map(([k]) => k)).toEqual([partitionKey('2'), key]);
      for (const k of [names, partitionKey('1'), partitionKey('3')]) {
        expect(cacheStore.get(k)?.timestamp).toBe(stale);
        expect(cacheStore.get(k)?.state?.freshSince).toBeGreaterThan(stale);
        expect(vi.mocked(getCachedCatalog).mock.calls.filter(([read]) => read === k)).toHaveLength(1);
      }
    });

    it('renews unchanged partitions together without rewriting the bodies or losing per-list freshness', async () => {
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      const keys = [first, second, third].map((item, i) => {
        const part = partitionKey(item.categoryId);
        cacheStore.set(part, { key: part, timestamp: stale - i, data: [{ ...item }] });
        return part;
      });
      expect(await load(account)).toEqual([first, second, third]);
      expect(setCachedCatalogState).toHaveBeenCalledOnce();
      expect(vi.mocked(setCachedCatalog).mock.calls.map(([k]) => k)).toEqual([`x1|${categoryKey}`, key]);
      for (const [i, part] of keys.entries()) {
        expect(cacheStore.get(part)?.timestamp).toBe(stale - i);
        expect(cacheStore.get(part)?.state?.freshSince).toBeGreaterThan(stale);
      }
    });

    it('serves a pending renewal to browse and flushes it if the catalog is canceled', async () => {
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      const part = partitionKey('1');
      const cached = [{ ...first }];
      cacheStore.set(part, { key: part, timestamp: stale, data: cached });
      const controller = new AbortController();
      const blocked = pause();
      items.mockImplementation(async (id: string) => {
        if (id === '1') return [first];
        await blocked.wait;
        return [];
      });
      const result = expect(load(account, controller.signal)).rejects.toMatchObject({ code: 'cancelled' });
      try {
        await vi.waitFor(() => expect(items).toHaveBeenCalledTimes(3));
        expect(setCachedCatalogState).not.toHaveBeenCalled();
        const browse = resource === 'vod_all' ? loadVodStreams : loadSeries;
        // The cache version used to release a full list is keyed by array identity.
        expect(await browse(account, '1')).toBe(cached);
        controller.abort();
        await result;
        await settle();
        expect(items).toHaveBeenCalledTimes(3);
        expect(cacheStore.get(part)?.state?.freshSince).toBeGreaterThan(stale);
        expect(cacheStore.has(key)).toBe(false);
      } finally {
        controller.abort();
        blocked.release();
        await result;
      }
    });

    it.each(['batch', 'retry', 'refused'])('notifies a browser joining Search only after a successful renewal (%s)', async mode => {
      const browse = resource === 'vod_all' ? loadVodStreams : loadSeries;
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      for (const item of [first, second]) {
        const part = partitionKey(item.categoryId);
        cacheStore.set(part, { key: part, timestamp: stale, data: [{ ...item }] });
      }
      const shared = pause(), tail = pause();
      items.mockImplementation(async (id: string) => {
        if (id === '1') { await shared.wait; return [first]; }
        if (id === '2') return [second];
        await tail.wait;
        return [third];
      });
      const refreshed = vi.fn<(key: string, changed?: boolean) => void>();
      onTestFinished(onCatalogListRefreshed(refreshed));
      const renew = vi.mocked(setCachedCatalogState);
      if (mode !== 'batch') renew.mockResolvedValueOnce(false);
      if (mode === 'refused') renew.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
      const search = load(account);
      try {
        await settle();
        expect(await browse(account, '1')).toEqual([first]);
        shared.release();
        await settle();
        expect(refreshed).not.toHaveBeenCalled();
        expect(renew).not.toHaveBeenCalled();
      } finally {
        shared.release();
        tail.release();
        await search;
      }
      expect(items).toHaveBeenCalledTimes(3);
      expect(renew).toHaveBeenCalledTimes(mode === 'batch' ? 1 : 3);
      if (mode === 'refused') expect(refreshed).not.toHaveBeenCalled();
      else expect(refreshed).toHaveBeenCalledExactlyOnceWith(partitionKey('1'), false);
    });

    it.each(['before', 'after'])('notifies queued browsers whose slots open %s the batch commits', async slot => {
      const browse = resource === 'vod_all' ? loadVodStreams : loadSeries;
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      const busy = pause(), network = pause(), commit = pause();
      const blockers = Array.from({ length: CONFIG.XTREAM.BACKGROUND_REFRESH_CONCURRENCY }, (_, i) => `busy${i}`);
      for (const id of [...blockers, '1', '2']) {
        const part = partitionKey(id);
        cacheStore.set(part, { key: part, timestamp: stale, data: id === '1' ? [first] : id === '2' ? [second] : [] });
      }
      items.mockImplementation(async (id: string) => {
        if (blockers.includes(id)) { await busy.wait; return [third]; }
        await network.wait;
        return id === '1' ? [first] : id === '2' ? [second] : [third];
      });
      const renew = vi.mocked(setCachedCatalogState);
      const original = renew.getMockImplementation()!;
      renew.mockImplementationOnce(async (...args) => { await commit.wait; return original(...args); });
      const refreshed = vi.fn<(key: string, changed?: boolean) => void>();
      onTestFinished(onCatalogListRefreshed((k, changed) => {
        if (k === partitionKey('1') || k === partitionKey('2')) refreshed(k, changed);
      }));
      await Promise.all(blockers.map(id => browse(account, id)));
      const search = load(account);
      try {
        await settle();
        expect(await browse(account, '1')).toEqual([first]);
        network.release();
        await settle();
        expect(renew).toHaveBeenCalledOnce();
        // The second browser reads an expired page after the batch has started.
        refreshPagedCategory(account, resource === 'vod_all' ? 'vod' : 'series', '2', { timestamp: stale, count: 1 });
        if (slot === 'before') busy.release();
        await settle();
        expect(refreshed).not.toHaveBeenCalled();
        commit.release();
        await search;
        expect(refreshed).toHaveBeenCalledWith(partitionKey('1'), false);
        expect(refreshed).toHaveBeenCalledWith(partitionKey('2'), false);
      } finally {
        busy.release();
        network.release();
        commit.release();
        await search;
        await settle();
      }
      expect(refreshed).toHaveBeenCalledTimes(2);
      expect(items).toHaveBeenCalledTimes(blockers.length + 3);
    });

    it('bounds renewal transactions and commits the last partial batch', async () => {
      const limit = CONFIG.XTREAM.CATALOG_RENEWAL_BATCH_SIZE;
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      const groups = Array.from({ length: limit + 1 }, (_, i) => ({ id: String(i), name: `Group ${i}` }));
      categories.mockResolvedValue(groups);
      items.mockResolvedValue([]);
      for (const { id } of groups) {
        const part = partitionKey(id);
        cacheStore.set(part, { key: part, timestamp: stale, data: [] });
      }
      expect(await load(account)).toEqual([]);
      expect(vi.mocked(setCachedCatalogState).mock.calls.map(call => 1 + (call[4]?.length ?? 0))).toEqual([limit, 1]);
      expect(groups.every(({ id }) => cacheStore.get(partitionKey(id))?.state?.complete)).toBe(true);
    });

    it('bounds the cancellation flush when shared downloads finish after the Search deadline', async () => {
      const browse = resource === 'vod_all' ? loadVodStreams : loadSeries;
      const limit = CONFIG.XTREAM.CATALOG_RENEWAL_BATCH_SIZE;
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      const groups = Array.from({ length: limit + 2 }, (_, i) => ({ id: String(i), name: `Group ${i}` }));
      categories.mockResolvedValue(groups);
      for (const { id } of groups) {
        const part = partitionKey(id);
        cacheStore.set(part, { key: part, timestamp: stale, data: [] });
      }
      const downloads = pause(), reading = pause();
      items.mockImplementation(async (id: string) => {
        if (Number(id) >= limit - 1) await downloads.wait;
        return [];
      });
      const read = vi.mocked(getCachedCatalog);
      const original = read.getMockImplementation()!;
      read.mockImplementation(async k => {
        if (k === partitionKey(String(limit + 1))) await reading.wait;
        return original(k);
      });
      const controller = new AbortController();
      vi.useFakeTimers();
      try {
        const search = expect(load(account, controller.signal)).rejects.toMatchObject({ code: 'cancelled' });
        await vi.advanceTimersByTimeAsync(0);
        expect(items).toHaveBeenCalledTimes(limit + 1);
        await Promise.all([limit - 1, limit].map(id => browse(account, String(id))));
        await vi.advanceTimersByTimeAsync(CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS);
        downloads.release();
        await vi.advanceTimersByTimeAsync(0);
        controller.abort();
        reading.release();
        await search;
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.mocked(setCachedCatalogState).mock.calls.map(call => 1 + (call[4]?.length ?? 0))).toEqual([limit, 1]);
        expect(cacheStore.has(key)).toBe(false);
      } finally {
        controller.abort();
        reading.release();
        downloads.release();
        read.mockImplementation(original);
        vi.useRealTimers();
      }
    });

    it('drops a pending batch when the cache is cleared during its transaction', async () => {
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      for (const item of [first, second, third]) {
        const part = partitionKey(item.categoryId);
        cacheStore.set(part, { key: part, timestamp: stale, data: [item] });
      }
      vi.mocked(setCachedCatalogState).mockImplementationOnce(async () => {
        cacheState.generation++;
        cacheStore.clear();
        return false;
      });
      await expect(load(account)).rejects.toMatchObject({ code: 'cancelled' });
      expect(setCachedCatalogState).toHaveBeenCalledOnce();
      expect(cacheStore.size).toBe(0);
    });

    it('uses the current interval after renewing a partition and its category names', async () => {
      const names = resource === 'vod_all' ? loadVodCategories : loadSeriesCategories;
      const browse = resource === 'vod_all' ? loadVodStreams : loadSeries;
      const hour = 60 * 60 * 1000;
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      onTestFinished(() => clock.mockRestore());
      const interval = vi.mocked(StorageService.getXtreamCatalogRefreshIntervalMs);
      interval.mockReturnValue(hour);
      await load(account);
      clock.mockReturnValue(now + 2 * hour);
      await Promise.all([names(account), browse(account, '1')]);
      await settle();
      expect(setCachedCatalogState).toHaveBeenCalledTimes(2);
      categories.mockClear();
      items.mockClear();

      interval.mockReturnValue(6 * hour);
      clock.mockReturnValue(now + 4 * hour);
      await Promise.all([names(account), browse(account, '1')]);
      await settle();
      expect(categories).not.toHaveBeenCalled();
      expect(items).not.toHaveBeenCalled();
      interval.mockReturnValue(hour);
      await Promise.all([names(account), browse(account, '1')]);
      await settle();
      expect(categories).toHaveBeenCalledOnce();
      expect(items).toHaveBeenCalledOnce();
    });

    it.each(['names', 'items'])('keeps the catalog complete if cached %s become fresh before a shared request fails', async kind => {
      const hour = 60 * 60 * 1000;
      const timestamp = Date.now() - 2 * hour;
      const interval = vi.mocked(StorageService.getXtreamCatalogRefreshIntervalMs);
      interval.mockReturnValue(hour);
      const names = `x1|${categoryKey}`;
      cacheStore.set(names, {
        key: names, timestamp: kind === 'names' ? timestamp : Date.now(), data: [{ id: '1', name: 'Cat A' }],
      });
      cacheStore.set(partitionKey('1'), {
        key: partitionKey('1'), timestamp: kind === 'items' ? timestamp : Date.now(), data: [first],
      });
      const network = pause();
      const request = kind === 'names' ? categories : items;
      request.mockImplementationOnce(async () => { await network.wait; throw failure; });
      if (kind === 'names') {
        await (resource === 'vod_all' ? loadVodCategories : loadSeriesCategories)(account);
      } else {
        await (resource === 'vod_all' ? loadVodStreams : loadSeries)(account, '1');
      }
      const search = load(account);
      await settle();
      interval.mockReturnValue(6 * hour);
      network.release();
      expect(await search).toEqual([first]);
      expect(request).toHaveBeenCalledOnce();
      expect(cacheStore.get(key)?.state).toMatchObject({
        complete: true, freshSince: timestamp, refreshAfter: timestamp + 6 * hour,
      });
    });

    it('shares one renewal between browsing and a per-category search', async () => {
      const browse = resource === 'vod_all' ? loadVodStreams : loadSeries;
      const part = partitionKey('1');
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      cacheStore.set(part, { key: part, timestamp: stale, data: [first] });
      const network = pause();
      items.mockImplementationOnce(async () => { await network.wait; return [{ ...first }]; });
      const refreshed = vi.fn<(key: string, changed?: boolean) => void>();
      onTestFinished(onCatalogListRefreshed(refreshed));
      expect(await browse(account, '1')).toEqual([first]);
      const search = load(account);
      await settle();
      network.release();
      expect(await search).toEqual([first, second, third]);
      await settle();
      expect(items.mock.calls.filter(([id]) => id === '1')).toHaveLength(1);
      expect(vi.mocked(setCachedCatalogState).mock.calls.filter(([k]) => k === part)).toHaveLength(1);
      expect(vi.mocked(setCachedCatalog).mock.calls.some(([k]) => k === part)).toBe(false);
      expect(refreshed).toHaveBeenCalledExactlyOnceWith(part, false);
    });

    it.each(['evicted', 'renewed'])('keeps the right rows when metadata is %s during comparison', async mode => {
      const browse = resource === 'vod_all' ? loadVodStreams : loadSeries;
      const part = partitionKey('1');
      const interval = CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS;
      const timestamp = Date.now() - 2 * interval - 1;
      const body = { key: part, timestamp, data: [first] };
      const updated = { ...first, name: 'Updated' };
      cacheStore.set(part, {
        ...body, state: { complete: true, freshSince: timestamp + interval, refreshAfter: timestamp + 2 * interval },
      });
      const network = pause();
      items.mockImplementationOnce(async () => { await network.wait; return [updated]; });
      expect(await browse(account, '1')).toEqual([first]);
      const search = load(account);
      await settle();
      const read = vi.mocked(getCachedCatalog);
      const original = read.getMockImplementation()!;
      read.mockImplementation(async k => {
        if (k !== part) return original(k);
        // The body read and the metadata read use separate transactions.
        if (mode === 'evicted') {
          cacheStore.delete(k);
          return body;
        }
        const state = { complete: true, freshSince: Date.now(), refreshAfter: Date.now() + interval };
        cacheStore.set(k, { ...body, state });
        return { ...body, state };
      });
      onTestFinished(() => { read.mockImplementation(original); });
      network.release();
      const expected = mode === 'evicted' ? updated : first;
      expect(await search).toEqual([expected, second, third]);
      expect(cacheStore.get(part)?.data).toEqual([expected]);
      expect(items.mock.calls.filter(([id]) => id === '1')).toHaveLength(1);
    });

    it('keeps downloaded items on a failed renewal and restores only an evicted partition', async () => {
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      for (const [id, row] of [['1', first], ['2', second]] as const) {
        const part = partitionKey(id);
        cacheStore.set(part, { key: part, timestamp: stale, data: [{ ...row }] });
      }
      const renew = vi.mocked(setCachedCatalogState);
      const original = renew.getMockImplementation()!;
      renew.mockImplementation(async (...args) => {
        if (args[0] === partitionKey('1')) return false;
        if (args[0] !== partitionKey('2')) return original(...args);
        cacheStore.delete(args[0]);
        return false;
      });
      onTestFinished(() => { renew.mockImplementation(original); });

      expect(await load(account)).toEqual([first, second, third]);
      expect(cacheStore.get(partitionKey('1'))?.timestamp).toBe(stale);
      expect(cacheStore.get(partitionKey('2'))?.data).toEqual([second]);
      expect(cacheStore.get(partitionKey('2'))?.timestamp).toBeGreaterThan(stale);
      expect(cacheStore.get(key)?.state?.complete).toBe(true);
    });

    it('clears a category that becomes empty without retaining its removed items', async () => {
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      cacheStore.set(partitionKey('1'), { key: partitionKey('1'), timestamp: stale, data: [first] });
      items.mockResolvedValueOnce([]);

      expect(await load(account)).toEqual([second, third]);
      expect(cacheStore.get(partitionKey('1'))?.data).toEqual([]);
      expect(cacheStore.get(key)?.state?.complete).toBe(true);
    });

    it('updates retry state without rewriting or announcing an unchanged snapshot, until it is whole again', async () => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        await load(account);
        const oldTimestamp = now - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
        const snapshot = cacheStore.get(key)!;
        cacheStore.set(key, {
          ...snapshot,
          timestamp: oldTimestamp,
          state: { complete: false, refreshAfter: now - 1 },
        });
        cacheStore.set(partitionKey('1'), { key: partitionKey('1'), timestamp: oldTimestamp, data: [first] });
        items.mockClear().mockRejectedValueOnce(failure);
        vi.mocked(setCachedCatalog).mockClear();
        const written = vi.fn();
        const refreshed = vi.fn();
        const stopWrite = onCatalogListWritten(written);
        const stopRefresh = onCatalogListRefreshed(refreshed);
        try {
          expect(await load(account)).toEqual([first, second, third]);
          await settle();

          expect(setCachedCatalog).not.toHaveBeenCalled();
          expect(setCachedCatalogState).toHaveBeenCalledWith(
            key, oldTimestamp, expect.objectContaining({ complete: false }),
            CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
          );
          expect(cacheStore.get(key)?.timestamp).toBe(oldTimestamp);
          expect(written).not.toHaveBeenCalled();
          expect(refreshed).toHaveBeenCalledExactlyOnceWith(key, false);
          expect(await load(account)).toEqual([first, second, third]);
          await settle();
          expect(items).toHaveBeenCalledTimes(1);

          const whole = cacheStore.get(key)!.state!.refreshAfter;
          clock.mockReturnValue(whole);
          expect(await load(account)).toEqual([first, second, third]);
          await settle();
          // Whole again: the record itself is rewritten, as search reads its completeness there.
          expect(cacheStore.get(key)).toMatchObject({
            timestamp: whole, data: [first, second, third], state: { complete: true },
          });
          expect(refreshed).toHaveBeenLastCalledWith(key);
          expect(await load(account)).toEqual([first, second, third]);
          await settle();
          expect(items).toHaveBeenCalledTimes(2);
        } finally {
          stopWrite();
          stopRefresh();
        }
      } finally {
        clock.mockRestore();
      }
    });

    it('renews unchanged catalog metadata using the configured refresh interval', async () => {
      const interval = 24 * 60 * 60 * 1000;
      vi.mocked(StorageService.getXtreamCatalogRefreshIntervalMs).mockReturnValue(interval);
      await load(account);
      const snapshot = cacheStore.get(key)!;
      cacheStore.set(key, {
        ...snapshot, state: { complete: true, refreshAfter: Date.now() - 1 },
      });

      expect(await load(account)).toEqual([first, second, third]);
      await settle();

      expect(setCachedCatalogState).toHaveBeenCalledWith(
        key, snapshot.timestamp, expect.objectContaining({ complete: true }), interval,
      );
      expect(items).toHaveBeenCalledTimes(3);
    });

    it('rewrites an unchanged snapshot that lost categories, so search reads it as incomplete', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await load(account);
      const old = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      cacheStore.set(key, { ...cacheStore.get(key)!, timestamp: old, state: { complete: true, refreshAfter: old, freshSince: old } });
      cacheStore.set(partitionKey('1'), { key: partitionKey('1'), timestamp: old, data: [first] });
      items.mockClear().mockRejectedValueOnce(failure);
      vi.mocked(setCachedCatalogState).mockClear();
      const refreshed = vi.fn();
      const stop = onCatalogListRefreshed(refreshed);
      try {
        expect(await load(account)).toEqual([first, second, third]);
        await settle();
        expect(cacheStore.get(key)).toMatchObject({ data: [first, second, third], state: { complete: false } });
        expect(cacheStore.get(key)!.timestamp).not.toBe(old);
        expect(setCachedCatalogState).not.toHaveBeenCalled();
        expect(refreshed).toHaveBeenCalledExactlyOnceWith(key);
      } finally {
        stop();
        warn.mockRestore();
      }
    });

    it('fetches a whole list without a completeness marker instead of serving or migrating it', async () => {
      cacheStore.set(key, { key, timestamp: Date.now(), data: [first] });
      expect(await load(account)).toEqual([first, second, third]);
      expect(cacheStore.get(key)?.state?.complete).toBe(true);
      expect(setCachedCatalogState).not.toHaveBeenCalled();
    });

    it('requests duplicate category IDs only once', async () => {
      categories.mockResolvedValue([{ id: '1', name: 'Cat A' }, { id: '1', name: 'Cat A' }]);

      expect(await load(account)).toEqual([first]);
      expect(items).toHaveBeenCalledTimes(1);
    });

    it('keeps successful partitions but stops and does not publish a cancelled snapshot', async () => {
      const controller = new AbortController();
      categories.mockResolvedValue(['1', '2', '3', '4', '5'].map(id => ({ id, name: `Cat ${id}` })));
      items.mockImplementation((id: string, signal: AbortSignal) => {
        if (id === '1') return Promise.resolve([first]);
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(
            new XtreamRequestError('cancelled', 'Request was cancelled'),
          ));
        });
      });
      const pending = expect(load(account, controller.signal))
        .rejects.toMatchObject({ code: 'cancelled' });
      await vi.waitFor(() => expect(items).toHaveBeenCalledTimes(3));
      expect(cacheStore.get(partitionKey('1'))?.data).toEqual([first]);
      controller.abort();
      await pending;

      expect(items.mock.calls.map(call => call[0])).toEqual(['1', '2', '3']);
      expect(cacheStore.has(partitionKey('2'))).toBe(false);
      expect(cacheStore.has(key)).toBe(false);
    });

    it('does not time out an already downloaded partition while its write is pending', async () => {
      vi.useFakeTimers();
      categories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
      let release!: () => void;
      const writing = new Promise<void>(resolve => { release = resolve; });
      const store = vi.mocked(setCachedCatalog);
      const original = store.getMockImplementation()!;
      store.mockImplementation(async (...args) => {
        if (args[0] === partitionKey('1')) await writing;
        return original(...args);
      });
      try {
        const pending = load(account).then(data => data, (error: unknown) => error);
        await vi.advanceTimersByTimeAsync(0);
        expect(store.mock.calls.some(([k]) => k === partitionKey('1'))).toBe(true);
        await vi.advanceTimersByTimeAsync(CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS);
        release();
        expect(await pending).toEqual([first]);
        expect(cacheStore.get(key)).toMatchObject({ data: [first], state: { complete: true } });
      } finally {
        release();
        store.mockImplementation(original);
        vi.useRealTimers();
      }
    });

    it('joins a downloaded browser partition when the cache miss arrives after the deadline', async () => {
      const browse = resource === 'vod_all' ? loadVodStreams : loadSeries;
      const part = partitionKey('1');
      categories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
      const writing = pause(), reading = pause();
      const store = vi.mocked(setCachedCatalog);
      const read = vi.mocked(getCachedCatalog);
      const originalStore = store.getMockImplementation()!;
      const originalRead = read.getMockImplementation()!;
      store.mockImplementation(async (...args) => {
        if (args[0] === part) await writing.wait;
        return originalStore(...args);
      });
      vi.useFakeTimers();
      try {
        const page = browse(account, '1');
        await vi.advanceTimersByTimeAsync(0);
        expect(store.mock.calls.some(([k]) => k === part)).toBe(true);
        read.mockImplementation(async k => {
          if (k !== part) return originalRead(k);
          await reading.wait;
          return null;
        });
        const search = load(account).then(data => data, (error: unknown) => error);
        await vi.advanceTimersByTimeAsync(CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS + 1);
        reading.release();
        await vi.advanceTimersByTimeAsync(0);
        writing.release();
        expect(await page).toEqual([first]);
        expect(await search).toEqual([first]);
        expect(items).toHaveBeenCalledOnce();
        expect(cacheStore.get(key)?.state?.complete).toBe(true);
      } finally {
        reading.release();
        writing.release();
        store.mockImplementation(originalStore);
        read.mockImplementation(originalRead);
        vi.useRealTimers();
      }
    });

    it('aborts slow requests at the round budget and resumes with unattempted categories', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        categories.mockResolvedValue(['1', '2', '3', '4', '5'].map(id => ({ id, name: `Cat ${id}` })));
        items.mockImplementation((id: string, signal: AbortSignal) => {
          if (id === '1') return Promise.resolve([first]);
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(
              new XtreamRequestError('cancelled', 'Request was cancelled'),
            ));
          });
        });
        const pending = load(account);
        await vi.advanceTimersByTimeAsync(0);
        expect(items.mock.calls.map(call => call[0])).toEqual(['1', '2', '3']);

        await vi.advanceTimersByTimeAsync(CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS - 1);
        expect(cacheStore.has(key)).toBe(false);
        expect((items.mock.calls[1][1] as AbortSignal).aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await pending).toEqual([first]);
        expect(items.mock.calls.map(call => call[0])).toEqual(['1', '2', '3']);
        expect(cacheStore.get(key)?.state?.complete).toBe(false);
        expect(cacheStore.get(`x1|${resource}_cursor`)?.data).toEqual({ nextCategory: '4' });
        expect(warn).toHaveBeenCalledWith(
          '[Catalog]',
          'Catalog is incomplete; failed partitions will be retried',
          'event=xtream.catalog.partial',
          `resource=${resource}`,
          'categories=5',
          'failed=4',
          'stale=0',
          'missing=4',
          'categoryListFailed=false',
          'deferred=4',
          'budgetExhausted=true',
        );

        items.mockClear().mockImplementation(async (id: string) => [
          { accountId: 'x1', [idKey]: `${id}0`, name: `Item ${id}`, categoryId: id },
        ]);
        await vi.advanceTimersByTimeAsync(CONFIG.XTREAM.CATALOG_RETRY_DELAY_MS);
        expect(await load(account)).toEqual([first]);
        await vi.advanceTimersByTimeAsync(0);

        expect(items.mock.calls.map(call => call[0])).toEqual(['4', '5', '2', '3']);
        expect(cacheStore.get(key)?.state?.complete).toBe(true);
        expect((cacheStore.get(key)?.data as Array<{ categoryId: string }>)
          .map(item => item.categoryId)).toEqual(['1', '2', '3', '4', '5']);
      } finally {
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it('keeps stale data for both in-flight and unattempted categories at the budget deadline', async () => {
      vi.useFakeTimers();
      try {
        const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
        const old = ['2', '3', '4', '5'].map(id => ({
          accountId: 'x1', [idKey]: `${id}0`, name: `Old ${id}`, categoryId: id,
        }));
        for (const item of old) {
          cacheStore.set(partitionKey(item.categoryId), {
            key: partitionKey(item.categoryId), timestamp: stale, data: [item],
          });
        }
        categories.mockResolvedValue(['1', '2', '3', '4', '5'].map(id => ({ id, name: `Cat ${id}` })));
        items.mockImplementation((id: string, signal: AbortSignal) => {
          if (id === '1') return Promise.resolve([first]);
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(
              new XtreamRequestError('cancelled', 'Request was cancelled'),
            ));
          });
        });

        const pending = load(account);
        await vi.advanceTimersByTimeAsync(CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS);

        expect(await pending).toEqual([first, ...old]);
        expect(items.mock.calls.map(call => call[0])).toEqual(['1', '2', '3']);
        for (const item of old) {
          expect(cacheStore.get(partitionKey(item.categoryId))?.timestamp).toBe(stale);
        }
        expect(cacheStore.get(key)?.state?.complete).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('rotates past downloads already started by browsing when Search times out', async () => {
      vi.useFakeTimers();
      const browse = resource === 'vod_all' ? loadVodStreams : loadSeries;
      const network = pause();
      items.mockImplementation(async (id: string) => {
        await network.wait;
        return id === '1' ? [first] : [second];
      });
      const page = Promise.all([browse(account, '1'), browse(account, '2')]);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(items).toHaveBeenCalledTimes(2);
        const search = expect(load(account)).rejects.toMatchObject({ code: 'timeout' });
        await vi.advanceTimersByTimeAsync(CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS);
        await search;
        expect(items.mock.calls.map(([id]) => id)).toEqual(['1', '2']);
        expect(cacheStore.get(`${key}_cursor`)?.data).toEqual({ nextCategory: '3' });
      } finally {
        network.release();
        await page;
        vi.useRealTimers();
      }
    });

    it('retains its resume position when the budget expires with no usable category data', async () => {
      vi.useFakeTimers();
      try {
        items.mockImplementation((_id: string, signal: AbortSignal) => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(
            new XtreamRequestError('cancelled', 'Request was cancelled'),
          ));
        }));
        const pending = expect(load(account)).rejects.toMatchObject({ code: 'timeout' });
        await vi.advanceTimersByTimeAsync(0);
        expect(items).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS);
        await pending;

        expect(cacheStore.has(key)).toBe(false);
        expect(cacheStore.get(`x1|${resource}_cursor`)?.data).toEqual({ nextCategory: '3' });
        items.mockClear().mockImplementation(async (id: string) => (
          id === '1' ? [first] : id === '2' ? [second] : [third]
        ));
        expect(await load(account)).toEqual([first, second, third]);
        expect(items.mock.calls.map(call => call[0])).toEqual(['3', '1', '2']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not repopulate partition caches after the catalog cache is cleared', async () => {
      items.mockImplementationOnce(async () => {
        cacheState.generation++;
        cacheStore.clear();
        return [first];
      });

      await expect(load(account)).rejects.toMatchObject({ code: 'cancelled' });
      expect(cacheStore.size).toBe(0);
      expect(items).toHaveBeenCalledTimes(1);
    });
  });

  it('limits category requests to two across concurrent movie and series loads', async () => {
    const releases: Array<() => void> = [];
    let active = 0;
    let peak = 0;
    for (const categories of [clientMock.getVodCategories, clientMock.getSeriesCategories]) {
      categories.mockResolvedValue(['1', '2', '3'].map(id => ({ id, name: `Cat ${id}` })));
    }
    for (const [mock, idKey] of [
      [clientMock.getVodStreams, 'streamId'],
      [clientMock.getSeries, 'seriesId'],
    ] as const) {
      mock.mockImplementation((id: string) => new Promise(resolve => {
        active++;
        peak = Math.max(peak, active);
        releases.push(() => {
          active--;
          resolve([{ accountId: 'x1', [idKey]: id, name: `Item ${id}`, categoryId: id }]);
        });
      }));
    }
    const pending = Promise.all([loadAllVodStreams(account), loadAllSeries(account)]);
    await settle();
    expect(releases).toHaveLength(2);
    for (let batch = 0; batch < 3; batch++) {
      releases.splice(0).forEach(release => release());
      await settle();
    }
    const results = await pending;
    expect(results.map(result => result.length)).toEqual([3, 3]);
    expect(peak).toBe(2);
  });

  it.each([false, true])('keeps the cursor on a queued category (second already browsing: %s)', async browsing => {
    vi.useFakeTimers();
    const network = pause(), categories = pause();
    clientMock.getVodCategories.mockResolvedValue([{ id: '1' }, { id: '2' }]);
    clientMock.getSeriesCategories.mockImplementationOnce(async () => {
      await categories.wait;
      return [{ id: '1' }, { id: '2' }, { id: '3' }];
    });
    clientMock.getVodStreams.mockImplementation(async (id: string) => {
      await network.wait;
      return [{ accountId: 'x1', streamId: id, name: `Item ${id}`, categoryId: id }];
    });
    clientMock.getSeries.mockImplementation(async () => {
      await network.wait;
      return [{ accountId: 'x1', seriesId: 's1', name: 'Item 1', categoryId: '2' }];
    });
    try {
      // Series starts its budget first, but Movies takes both network slots.
      const series = expect(loadAllSeries(account)).rejects.toMatchObject({ code: 'timeout' });
      await vi.advanceTimersByTimeAsync(1);
      const movies = loadAllVodStreams(account);
      const page = browsing ? loadSeries(account, '2') : undefined;
      await vi.advanceTimersByTimeAsync(0);
      expect(clientMock.getVodStreams).toHaveBeenCalledTimes(2);
      categories.release();
      await vi.advanceTimersByTimeAsync(CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS - 1);
      await series;
      network.release();
      await movies;
      await page;
      expect(clientMock.getSeries).toHaveBeenCalledTimes(browsing ? 1 : 0);
      expect(cacheStore.get('x1|series_all_cursor')?.data).toEqual({ nextCategory: '1' });
    } finally {
      categories.release();
      network.release();
      vi.useRealTimers();
    }
  });

  it('removes a cancelled catalog from the shared queue without cancelling the active catalog', async () => {
    clientMock.getVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' }]);
    const releases: Array<() => void> = [];
    clientMock.getVodStreams.mockImplementation((id: string) => new Promise(resolve => {
      releases.push(() => resolve([{ accountId: 'x1', streamId: id, name: `Item ${id}`, categoryId: id }]));
    }));
    const movies = loadAllVodStreams(account);
    await settle();
    expect(clientMock.getVodStreams).toHaveBeenCalledTimes(2);

    const controller = new AbortController();
    const cancelled = expect(loadAllSeries(account, controller.signal))
      .rejects.toMatchObject({ code: 'cancelled' });
    await settle();
    expect(clientMock.getSeries).not.toHaveBeenCalled();
    controller.abort();
    await cancelled;
    expect((clientMock.getVodStreams.mock.calls[0][1] as AbortSignal).aborted).toBe(false);

    releases.forEach(release => release());
    expect(await movies).toHaveLength(2);
    clientMock.getSeries.mockResolvedValue([{ accountId: 'x1', seriesId: 's1', name: 'Item One', categoryId: '1' }]);
    expect(await loadAllSeries(account)).toHaveLength(1);
    expect(clientMock.getSeries).toHaveBeenCalledTimes(1);
  });

  it('fetches the VOD catalog by category and writes the search snapshot', async () => {
    clientMock.getVodStreams.mockResolvedValue([{ accountId: 'x1', streamId: '10', name: 'Movie One' }]);
    const out = await loadAllVodStreams(account);
    expect(out).toEqual([{ accountId: 'x1', streamId: '10', name: 'Movie One', categoryId: '1' }]);
    expect(clientMock.getVodStreams).toHaveBeenCalledWith('1', expect.any(AbortSignal));
    expect(setCachedCatalog).toHaveBeenCalledWith(
      'x1|vod_all',
      out,
      CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
      { complete: true, refreshAfter: expect.any(Number), freshSince: expect.any(Number) },
    );
  });

  it('returns the fresh full VOD catalog without calling the client', async () => {
    seedWholeList('x1|vod_all', [{ accountId: 'x1', streamId: '10' }]);
    const out = await loadAllVodStreams(account);
    expect(out).toEqual([{ accountId: 'x1', streamId: '10' }]);
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
  });

  it('promotes a held whole-catalog refresh when a foreground caller loses the cached rows', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    seedWholeList('x1|vod_all', [{ accountId: 'x1', streamId: 'old' }], stale);
    clientMock.getVodStreams.mockResolvedValue([{ accountId: 'x1', streamId: '10' }]);
    setCatalogRefreshDelay(() => 10000);
    try {
      expect((await loadAllVodStreams(account))[0].streamId).toBe('old');
      expect(clientMock.getVodStreams).not.toHaveBeenCalled();
      cacheStore.delete('x1|vod_all');
      expect((await loadAllVodStreams(account))[0].streamId).toBe('10');
      expect(clientMock.getVodStreams).toHaveBeenCalledOnce();
    } finally {
      setCatalogRefreshDelay(() => 0);
    }
  });

  it('serves a stale full VOD catalog and refreshes it in the background', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    seedWholeList('x1|vod_all', [{ accountId: 'x1', streamId: 'old' }], stale);
    clientMock.getVodStreams.mockResolvedValue([{ accountId: 'x1', streamId: '10' }]);
    expect(await loadAllVodStreams(account)).toEqual([{ accountId: 'x1', streamId: 'old' }]);
    await settle();
    expect(clientMock.getVodStreams).toHaveBeenCalledWith('1', expect.any(AbortSignal));
    expect(await loadAllVodStreams(account)).toEqual([{ accountId: 'x1', streamId: '10', categoryId: '1' }]);
  });

  it('clears a stale VOD snapshot after its category successfully becomes empty', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const old = [{ accountId: 'x1', streamId: '10', categoryId: '1' }];
    seedWholeList('x1|vod_all', old, stale);
    clientMock.getVodStreams.mockResolvedValue([]);
    const out = await loadAllVodStreams(account);
    await settle();
    expect(out).toEqual(old);
    expect(cacheStore.get('x1|vod_all')).toMatchObject({
      data: [], state: { complete: true },
    });
    expect(cacheStore.get('x1|vod_streams|1')?.data).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('fetches the series catalog by category and writes the search snapshot', async () => {
    clientMock.getSeries.mockResolvedValue([{ accountId: 'x1', seriesId: 's1', name: 'Series One' }]);
    const out = await loadAllSeries(account);
    expect(out).toEqual([{ accountId: 'x1', seriesId: 's1', name: 'Series One', categoryId: '1' }]);
    expect(clientMock.getSeries).toHaveBeenCalledWith('1', expect.any(AbortSignal));
    expect(setCachedCatalog).toHaveBeenCalledWith(
      'x1|series_all',
      out,
      CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
      { complete: true, refreshAfter: expect.any(Number), freshSince: expect.any(Number) },
    );
  });

  it('returns the fresh full series catalog without calling the client', async () => {
    seedWholeList('x1|series_all', [{ accountId: 'x1', seriesId: 's1' }]);
    const out = await loadAllSeries(account);
    expect(out).toEqual([{ accountId: 'x1', seriesId: 's1' }]);
    expect(clientMock.getSeries).not.toHaveBeenCalled();
  });

  it('serves a stale full series catalog and refreshes it in the background', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    seedWholeList('x1|series_all', [{ accountId: 'x1', seriesId: 'old' }], stale);
    clientMock.getSeries.mockResolvedValue([{ accountId: 'x1', seriesId: 's1', name: 'Series One' }]);
    expect(await loadAllSeries(account)).toEqual([{ accountId: 'x1', seriesId: 'old' }]);
    await settle();
    expect(await loadAllSeries(account))
      .toEqual([{ accountId: 'x1', seriesId: 's1', name: 'Series One', categoryId: '1' }]);
  });

  it('clears a stale series snapshot after its category successfully becomes empty', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const old = [{ accountId: 'x1', seriesId: 's1', categoryId: '1' }];
    seedWholeList('x1|series_all', old, stale);
    clientMock.getSeries.mockResolvedValue([]);
    const out = await loadAllSeries(account);
    await settle();
    warn.mockRestore();
    expect(out).toEqual(old);
    expect(cacheStore.get('x1|series_all')).toMatchObject({
      data: [], state: { complete: true },
    });
    expect(cacheStore.get('x1|series|1')?.data).toEqual([]);
  });
});

describe('xtream-catalog one-request catalog', () => {
  class FakeWorker {}
  const movie = (streamId: string, categoryId: string) =>
    ({ accountId: 'x1', streamId, name: `Movie ${streamId}`, categoryId });

  beforeEach(() => {
    vi.stubGlobal('Worker', FakeWorker);
    clientMock.getVodCategories.mockResolvedValue([
      { id: '2', name: 'Cat B' }, { id: '1', name: 'Cat A' },
    ]);
    clientMock.getVodStreams.mockImplementation(async (categoryId: string) =>
      [movie(`p${categoryId}`, categoryId)]);
    return () => vi.unstubAllGlobals();
  });

  // A stale hit returns immediately. Only a second, missing read still
  // needs actual rows when the refresh finishes discovering categories.
  async function startPageRead(mode: string, signal?: AbortSignal) {
    const categories = pause();
    if (mode === 'refresh') {
      clientMock.getVodCategories.mockImplementationOnce(async () => {
        await categories.wait;
        return [{ id: '2', name: 'Cat B' }, { id: '1', name: 'Cat A' }];
      });
      await loadAllVodStreams(account);
      await vi.waitFor(() => expect(clientMock.getVodCategories).toHaveBeenCalledOnce());
      vi.mocked(getCachedCatalog).mockResolvedValueOnce(null);
    }
    const pending = loadAllVodStreams(account, signal).then(data => data, (error: unknown) => error);
    if (mode === 'refresh') {
      await settle();
      categories.release();
    }
    return { pending };
  }

  function syncMovieRows(rows: ReturnType<typeof movie>[]): void {
    const stand: never[] = [];
    clientMock.syncAllVodStreams.mockResolvedValueOnce({ data: stand, count: rows.length, unchanged: false });
    onTestFinished(onCatalogListWritten(key => {
      const record = cacheStore.get(key);
      if (record?.data === stand) record.data = rows;
    }));
  }

  it('loads the whole catalog in one request ordered by the panel categories', async () => {
    clientMock.getAllVodStreams.mockResolvedValue([movie('20', '2'), movie('10', '1')]);
    const out = await loadAllVodStreams(account);
    expect(clientMock.getAllVodStreams.mock.calls[0][0]).toEqual(['2', '1']);
    expect(out.map(item => item.streamId)).toEqual(['20', '10']);
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
    expect(cacheStore.get('x1|vod_all')).toMatchObject({ data: out, state: { complete: true } });
  });

  it.each([
    ['a failed request', () => Promise.reject(new XtreamRequestError('too_large', 'big')), 'too_large'],
    ['an empty list', () => Promise.resolve([]), 'empty'],
  ])('falls back to per-category loads after %s until the next refresh', async (_name, whole, code) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clientMock.getAllVodStreams.mockImplementation(whole);
    const out = await loadAllVodStreams(account);
    expect(out.map(item => item.streamId)).toEqual(['p2', 'p1']);
    expect(clientMock.getVodCategories).toHaveBeenCalledTimes(1);
    expect(cacheStore.get('x1|vod_categories')?.data).toHaveLength(2);
    expect(warn.mock.calls.some(call => call.includes('event=xtream.catalog.whole_failed')
      && call.includes(`code=${code}`))).toBe(true);
    warn.mockRestore();
    expect(cacheStore.get('x1|vod_all_whole')?.data).toEqual({ code });

    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      ...cacheStore.get('x1|vod_all')!,
      timestamp: stale,
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    for (const id of ['1', '2']) cacheStore.delete(`x1|vod_streams|${id}`);
    await loadAllVodStreams(account);
    await vi.waitFor(() => expect(clientMock.getVodStreams).toHaveBeenCalledTimes(4));
    expect(clientMock.getAllVodStreams).toHaveBeenCalledTimes(1);
  });

  it('compares a stale page hit in the worker without a second payload read', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const old = [movie('20', '2'), movie('10', '1')];
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: old,
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    const answer = pause();
    clientMock.syncAllVodStreams.mockImplementationOnce(async () => {
      await answer.wait;
      return { data: null, count: old.length, unchanged: true };
    });
    const reads = () => vi.mocked(getCachedCatalog).mock.calls.filter(([key]) => key === 'x1|vod_all').length;

    expect(await loadAllVodStreams(account)).toEqual(old);
    await vi.waitFor(() => expect(clientMock.syncAllVodStreams).toHaveBeenCalled());
    expect(reads()).toBe(1);

    answer.release();
    await vi.waitFor(() => expect(setCachedCatalogState).toHaveBeenCalled());
    expect(reads()).toBe(1);
    expect(clientMock.getAllVodStreams).not.toHaveBeenCalled();
    expect(clientMock.syncAllVodStreams.mock.calls[0][2].previous).toEqual({ key: 'x1|vod_all', timestamp: stale });
    expect(vi.mocked(setCachedCatalog).mock.calls.some(([key]) => key === 'x1|vod_all')).toBe(false);
  });

  it('asks for the stale list\'s categories when the category request fails', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [
        { ...movie('30', '3'), categoryIds: ['3', '2', '1'] }, movie('10', '1'),
      ],
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    clientMock.getVodCategories.mockRejectedValue(new XtreamRequestError('request_failed', 'down'));
    syncMovieRows([movie('30', '3'), movie('10', '1')]);

    await loadAllVodStreams(account);
    await vi.waitFor(() => expect(cacheStore.get('x1|vod_all')?.state?.complete).toBe(false));
    expect(clientMock.syncAllVodStreams.mock.calls[0][0]).toEqual(['3', '1', '2']);
  });

  it('fails a worker-backed refresh whose failed category had to fall back to a record evicted since', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const old = [movie('20', '2'), movie('10', '1')];
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: old,
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    const read = vi.mocked(getCachedCatalog);
    const original = read.getMockImplementation()!;
    // Storage pressure evicted the list's record; only its version was served.
    read.mockImplementation(async (k: string) => (k === 'x1|vod_all' ? null : original(k)));
    onTestFinished(() => { read.mockImplementation(original); });
    clientMock.syncAllVodStreams.mockRejectedValue(new XtreamRequestError('too_large', 'big'));
    clientMock.getVodStreams.mockImplementation(async (categoryId: string) => {
      if (categoryId === '1') throw new XtreamRequestError('request_failed', 'down');
      return [movie(`p${categoryId}`, categoryId)];
    });
    const listener = vi.fn();
    const stop = onCatalogListRefreshed(listener);
    onTestFinished(stop);

    expect(await syncAllVodStreams(account)).toEqual({ store: 'catalog-cache', key: 'x1|vod_all', timestamp: stale });
    await vi.waitFor(() => expect(warn.mock.calls.some(call => call.includes('reason=request_failed'))).toBe(true));

    expect(cacheStore.get('x1|vod_all')).toMatchObject({ timestamp: stale, data: old });
    expect(listener).not.toHaveBeenCalled();
  });

  it('ignores unmarked catalog metadata for Search expiry and worker sync', async () => {
    for (const key of ['x1|vod_all', 'x1|series_all']) {
      cacheStore.set(key, { key, timestamp: Date.now(), data: [] });
    }
    expect(await getSearchCatalogExpiresAt('x1')).toBeNull();
    clientMock.syncAllVodStreams.mockResolvedValue({ data: [], count: 2, unchanged: false });
    await syncAllVodStreams(account);
    expect(clientMock.syncAllVodStreams).toHaveBeenCalledOnce();
    expect(clientMock.syncAllVodStreams.mock.calls[0][2]).not.toHaveProperty('previous');
  });

  it('syncs a cold catalog in the worker and returns only its record', async () => {
    const stand: never[] = [];
    clientMock.syncAllVodStreams.mockResolvedValue({ data: stand, count: 2, unchanged: false });
    const ref = await syncAllVodStreams(account);
    expect(clientMock.syncAllVodStreams.mock.calls[0][0]).toEqual(['2', '1']);
    expect(ref).toEqual({ store: 'catalog-cache', key: 'x1|vod_all', timestamp: cacheStore.get('x1|vod_all')!.timestamp });
    const write = vi.mocked(setCachedCatalog).mock.calls.find(([key]) => key === 'x1|vod_all');
    expect(write?.[1]).toBe(stand);
    expect(clientMock.getAllVodStreams).not.toHaveBeenCalled();
  });

  it('lets a worker sync use a page download already under way without a second writer', async () => {
    const rows = [movie('20', '2')];
    let finish!: () => void;
    clientMock.getAllVodStreams.mockReturnValue(new Promise(resolve => { finish = () => resolve(rows); }));
    clientMock.syncAllVodStreams.mockResolvedValue({ data: [], count: 1, unchanged: false });
    const page = loadAllVodStreams(account);
    await settle();
    const sync = syncAllVodStreams(account);
    await settle();
    finish();
    expect(await page).toEqual(rows);
    expect(await sync).toEqual({ store: 'catalog-cache', key: 'x1|vod_all', timestamp: cacheStore.get('x1|vod_all')!.timestamp });
    expect(clientMock.syncAllVodStreams).not.toHaveBeenCalled();
    expect(vi.mocked(setCachedCatalog).mock.calls.filter(([k]) => k === 'x1|vod_all')).toHaveLength(1);
  });

  it.each(['success', 'fallback', 'leave', 'phone leaves'])(
    'joins a cold download when a late TV read returns a stale record: %s', async mode => {
      const key = 'x1|vod_all';
      const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
      seedWholeList(key, [movie('10', '1')], stale);
      const old = cacheStore.get(key)!;
      const reading = pause(), network = pause();
      const refreshed = vi.fn<(key: string, changed?: boolean) => void>();
      onTestFinished(onCatalogListRefreshed(refreshed));
      vi.mocked(getCachedCatalogMetadata).mockImplementationOnce(async () => {
        await reading.wait;
        return { timestamp: stale, state: old.state };
      });
      clientMock.syncAllVodStreams.mockImplementationOnce(async () => {
        await network.wait;
        if (mode !== 'success') throw new XtreamRequestError('too_large', 'big');
        return { data: [], count: 2, unchanged: false };
      });
      const tv = new AbortController();
      const remote = new AbortController();
      const gate = vi.fn(async () => {});
      const late = syncAllVodStreams(account, tv.signal, gate);
      cacheStore.delete(key);
      const phone = syncAllVodStreams(account, remote.signal, null).then(ref => ref, (error: unknown) => error);
      await vi.waitFor(() => expect(clientMock.syncAllVodStreams).toHaveBeenCalledOnce());
      reading.release();
      expect(await late).toMatchObject({ key, timestamp: stale });
      expect(refreshed).not.toHaveBeenCalled();
      if (mode === 'leave') tv.abort();
      if (mode === 'phone leaves') remote.abort();
      network.release();
      const result = await phone;
      await settle();
      if (mode === 'leave') {
        expect(result).toBeInstanceOf(WholeCatalogUnavailable);
        expect(clientMock.getVodStreams).not.toHaveBeenCalled();
        expect(refreshed).not.toHaveBeenCalled();
      } else {
        if (mode === 'phone leaves') expect(result).toMatchObject({ code: 'cancelled' });
        else expect(result).toMatchObject({ key });
        expect(refreshed).toHaveBeenCalledExactlyOnceWith(key);
        expect(gate).toHaveBeenCalledTimes(mode === 'success' ? 0 : 1);
        expect(cacheStore.get(key)?.state?.complete).toBe(true);
      }
      expect(clientMock.syncAllVodStreams).toHaveBeenCalledOnce();
    },
  );

  it.each([
    'available', 'evicted', 'evicted during fallback', 'joined during fallback',
  ])('recovers failed partitions from the late TV version: %s', async mode => {
    const key = 'x1|vod_all';
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const old = [movie('10', '1'), movie('20', '2')];
    seedWholeList(key, old, stale);
    const entry = cacheStore.get(key)!;
    const reading = pause(), network = pause(), partitions = pause();
    const refreshed = vi.fn<(key: string, changed?: boolean) => void>();
    onTestFinished(onCatalogListRefreshed(refreshed));
    vi.mocked(getCachedCatalogMetadata).mockImplementationOnce(async () => {
      await reading.wait;
      return { timestamp: stale, state: entry.state };
    }).mockResolvedValueOnce(null);
    clientMock.getVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' }]);
    clientMock.syncAllVodStreams.mockImplementationOnce(async () => {
      await network.wait;
      throw new XtreamRequestError('too_large', 'big');
    });
    clientMock.getVodStreams.mockImplementation(async (id: string) => {
      await partitions.wait;
      if (id === '1') throw new XtreamRequestError('request_failed', 'down');
      return [movie('21', '2')];
    });
    const tv = syncAllVodStreams(account, undefined, () => Promise.resolve());
    const other = syncAllVodStreams(account, undefined, mode === 'joined during fallback' ? undefined : null)
      .then(ref => ref, (error: unknown) => error);
    await vi.waitFor(() => expect(clientMock.syncAllVodStreams).toHaveBeenCalledOnce());
    if (mode === 'evicted') cacheStore.delete(key);
    if (mode === 'joined during fallback') {
      network.release();
      await vi.waitFor(() => expect(clientMock.getVodStreams).toHaveBeenCalledTimes(2));
    }
    reading.release();
    expect(await tv).toMatchObject({ key, timestamp: stale });
    expect(getCachedCatalog).not.toHaveBeenCalledWith(key);
    network.release();
    await vi.waitFor(() => expect(clientMock.getVodStreams).toHaveBeenCalledTimes(2));
    if (mode === 'evicted during fallback') cacheStore.delete(key);
    partitions.release();
    const result = await other;
    if (mode === 'evicted') {
      expect(result).toBeInstanceOf(Error);
      expect(cacheStore.has(key)).toBe(false);
      expect(refreshed).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ key });
      expect(cacheStore.get(key)).toMatchObject({ data: [old[0], movie('21', '2')], state: { complete: false } });
      expect(refreshed).toHaveBeenCalledExactlyOnceWith(key);
    }
  });

  it.each([false, true])('compares a late TV version after all partitions succeed (evicted: %s)', async evicted => {
    const key = 'x1|vod_all';
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const rows = [movie('20', '2'), movie('10', '1')];
    seedWholeList(key, rows, stale);
    vi.mocked(getCachedCatalogMetadata).mockResolvedValueOnce(null);
    const partitions = pause();
    const refreshed = vi.fn<(key: string, changed?: boolean) => void>();
    onTestFinished(onCatalogListRefreshed(refreshed));
    clientMock.syncAllVodStreams.mockRejectedValueOnce(new XtreamRequestError('too_large', 'big'));
    clientMock.getVodStreams.mockImplementation(async (id: string) => {
      await partitions.wait;
      return rows.filter(item => item.categoryId === id);
    });
    const cold = syncAllVodStreams(account);
    await vi.waitFor(() => expect(clientMock.getVodStreams).toHaveBeenCalledTimes(2));
    expect(await syncAllVodStreams(account)).toMatchObject({ key, timestamp: stale });
    if (evicted) cacheStore.delete(key);
    partitions.release();
    const result = await cold;
    expect(cacheStore.get(key)).toMatchObject({ data: rows, state: { complete: true } });
    if (evicted) {
      expect(result?.timestamp).toBeGreaterThan(stale);
      expect(refreshed).toHaveBeenCalledExactlyOnceWith(key);
    } else {
      expect(result?.timestamp).toBe(stale);
      expect(vi.mocked(setCachedCatalog).mock.calls.some(([k]) => k === key)).toBe(false);
      expect(refreshed).toHaveBeenCalledExactlyOnceWith(key, false);
    }
  });

  it.each(['changed', 'evicted', 'unchanged'])('includes a late TV version while saving the retry cursor: %s', async mode => {
    vi.useFakeTimers();
    const key = 'x1|vod_all';
    const cursor = `${key}_cursor`;
    const old = [movie('10', '1'), movie(mode === 'unchanged' ? '21' : '20', '2')];
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    seedWholeList(key, old, stale);
    const entry = cacheStore.get(key)!;
    if (mode === 'unchanged') entry.state = { complete: false, refreshAfter: stale };
    const reading = pause(), writing = pause();
    const set = vi.mocked(setCachedCatalog);
    const original = set.getMockImplementation()!;
    const refreshed = vi.fn<(key: string, changed?: boolean) => void>();
    onTestFinished(onCatalogListRefreshed(refreshed));
    try {
      vi.mocked(getCachedCatalogMetadata).mockImplementationOnce(async () => {
        await reading.wait;
        return { timestamp: stale, state: entry.state };
      }).mockResolvedValueOnce(null);
      set.mockImplementation(async (...args) => {
        if (args[0] === cursor) await writing.wait;
        return original(...args);
      });
      clientMock.getVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' }]);
      clientMock.syncAllVodStreams.mockRejectedValueOnce(new XtreamRequestError('too_large', 'big'));
      clientMock.getVodStreams.mockImplementation(async (id: string, signal: AbortSignal) => {
        if (id === '2') return [movie('21', '2')];
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () =>
          reject(new XtreamRequestError('cancelled', 'timeout'))));
      });
      const tv = syncAllVodStreams(account, undefined, () => Promise.resolve());
      const other = syncAllVodStreams(account).then(ref => ref, (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS + 1);
      expect(set.mock.calls.some(([k]) => k === cursor)).toBe(true);
      expect(set.mock.calls.some(([k]) => k === key)).toBe(false);
      if (mode === 'evicted') cacheStore.delete(key);
      reading.release();
      expect(await tv).toMatchObject({ key, timestamp: stale });
      writing.release();
      const result = await other;
      if (mode === 'evicted') {
        expect(result).toBeInstanceOf(Error);
        expect(cacheStore.has(key)).toBe(false);
        expect(refreshed).not.toHaveBeenCalled();
      } else if (mode === 'unchanged') {
        expect(result).toMatchObject({ key, timestamp: stale });
        expect(set.mock.calls.some(([k]) => k === key)).toBe(false);
        expect(cacheStore.get(key)?.state?.refreshAfter).toBeGreaterThan(Date.now());
        expect(refreshed).toHaveBeenCalledExactlyOnceWith(key, false);
      } else {
        expect(result).toMatchObject({ key });
        expect(cacheStore.get(key)).toMatchObject({ data: [old[0], movie('21', '2')], state: { complete: false } });
        expect(refreshed).toHaveBeenCalledExactlyOnceWith(key);
      }
      expect(clientMock.getVodStreams).toHaveBeenCalledTimes(2);
    } finally {
      reading.release();
      writing.release();
      set.mockImplementation(original);
      vi.useRealTimers();
    }
  });

  it.each(['renew', 'replace'])('reuses an overlapping payload that matches the %s publication', async mode => {
    const key = 'x1|vod_all';
    const rows = [movie('10', '1')];
    if (mode === 'renew') {
      seedWholeList(key, rows, Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1);
      clientMock.syncAllVodStreams.mockResolvedValueOnce({ data: null, count: 1, unchanged: true });
    } else syncMovieRows(rows);
    const slow = pause();
    vi.mocked(getCachedCatalog).mockImplementationOnce(async () => {
      const before = cacheStore.get(key);
      await slow.wait;
      // A renewal can land after the payload and its old freshness were read.
      return before ?? cacheStore.get(key) ?? null;
    });
    const page = loadAllVodStreams(account);
    await syncAllVodStreams(account);
    await settle();
    slow.release();
    expect(await page).toEqual(rows);
    await settle();
    expect(vi.mocked(getCachedCatalog).mock.calls.filter(([k]) => k === key)).toHaveLength(1);
    expect(clientMock.syncAllVodStreams).toHaveBeenCalledOnce();
    expect(clientMock.getAllVodStreams).not.toHaveBeenCalled();
  });

  it('does not request fresh rows for a page already served while a phone refresh discovers categories', async () => {
    const key = 'x1|vod_all';
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const rows = [movie('10', '1')];
    seedWholeList(key, rows, stale);
    const categories = pause();
    clientMock.getVodCategories.mockImplementationOnce(async () => {
      await categories.wait;
      return [{ id: '1', name: 'Cat A' }];
    });
    clientMock.getAllVodStreams.mockResolvedValue(rows);
    clientMock.syncAllVodStreams.mockResolvedValue({ data: null, count: 1, unchanged: true });
    expect(await syncAllVodStreams(account, undefined, null)).toMatchObject({ timestamp: stale });
    await vi.waitFor(() => expect(clientMock.getVodCategories).toHaveBeenCalledOnce());
    expect(await loadAllVodStreams(account)).toEqual(rows);
    categories.release();
    await vi.waitFor(() => expect(setCachedCatalogState).toHaveBeenCalled());
    expect(clientMock.getAllVodStreams).not.toHaveBeenCalled();
    expect(clientMock.syncAllVodStreams).toHaveBeenCalledExactlyOnceWith(['1'], expect.any(AbortSignal),
      expect.objectContaining({ previous: { key, timestamp: stale } }));
    expect(vi.mocked(getCachedCatalog).mock.calls.filter(([k]) => k === key)).toHaveLength(1);
  });

  it.each(['leave', 'join', 'stay'])('selects the whole request by live page callers after categories: %s', async mode => {
    const categories = pause();
    const rows = [movie('10', '1')];
    clientMock.getVodCategories.mockImplementationOnce(async () => {
      await categories.wait;
      return [{ id: '1', name: 'Cat A' }];
    });
    clientMock.getAllVodStreams.mockResolvedValue(rows);
    clientMock.syncAllVodStreams.mockResolvedValue({ data: [], count: 1, unchanged: false });
    const controller = new AbortController();
    const browse = () => loadAllVodStreams(account, controller.signal).then(data => data, (error: unknown) => error);
    const first = mode === 'join' ? undefined : browse();
    const phone = mode === 'join' ? syncAllVodStreams(account, undefined, null) : undefined;
    await vi.waitFor(() => expect(clientMock.getVodCategories).toHaveBeenCalledOnce());
    const page = first ?? browse();
    const sync = phone ?? syncAllVodStreams(account, undefined, null);
    await settle();
    if (mode === 'leave') controller.abort();
    categories.release();
    expect(await sync).toMatchObject({ key: 'x1|vod_all' });
    if (mode === 'leave') expect(await page).toMatchObject({ code: 'cancelled' });
    else expect(await page).toEqual(rows);
    expect(clientMock.getAllVodStreams).toHaveBeenCalledTimes(mode === 'leave' ? 0 : 1);
    expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(mode === 'leave' ? 1 : 0);
  });

  it('reads the committed rows rather than exposing the stand-in when a page joins a worker sync', async () => {
    const rows = [movie('20', '2')];
    const key = 'x1|vod_all';
    let finish!: () => void;
    clientMock.syncAllVodStreams.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ data: [], count: rows.length, unchanged: false });
    }));
    const stop = onCatalogListWritten(k => {
      if (k === key) cacheStore.get(k)!.data = rows;
    });
    onTestFinished(stop);
    const sync = syncAllVodStreams(account);
    await settle();
    const page = loadAllVodStreams(account);
    finish();
    await sync;
    expect(await page).toEqual(rows);
    expect(clientMock.getAllVodStreams).not.toHaveBeenCalled();
  });

  it('waits for an ongoing refresh when eviction turns a second read into a miss', async () => {
    const key = 'x1|vod_all';
    seedWholeList(key, [movie('10', '1')], Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1);
    let finish!: () => void;
    clientMock.syncAllVodStreams.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ data: [], count: 1, unchanged: false });
    })).mockResolvedValue({ data: [], count: 2, unchanged: false });
    await syncAllVodStreams(account);
    await settle();
    cacheStore.delete(key);
    const second = syncAllVodStreams(account);
    await settle();
    finish();
    const record = await second;
    await settle();
    expect(record?.timestamp).toBe(cacheStore.get(key)?.timestamp);
    expect(clientMock.syncAllVodStreams).toHaveBeenCalledOnce();
    expect(vi.mocked(setCachedCatalog).mock.calls.filter(([k]) => k === key)).toHaveLength(1);
  });

  it.each(['page', 'sync'])('propagates a failed refresh to a waiting %s without a new fallback budget', async caller => {
    const key = 'x1|vod_all';
    seedWholeList(key, [movie('20', '2'), movie('10', '1')], Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1);
    const network = pause();
    clientMock.syncAllVodStreams.mockImplementationOnce(async () => {
      await network.wait;
      throw new XtreamRequestError('too_large', 'big');
    });
    clientMock.getVodStreams.mockImplementation(async (id: string) => {
      if (id === '1') throw new XtreamRequestError('request_failed', 'down');
      return [movie('21', '2')];
    });
    await syncAllVodStreams(account, undefined, null);
    await vi.waitFor(() => expect(clientMock.syncAllVodStreams).toHaveBeenCalledOnce());
    cacheStore.delete(key);
    const gate = vi.fn(async () => {});
    const joined = caller === 'page' ? loadAllVodStreams(account) : syncAllVodStreams(account, undefined, gate);
    await settle();
    network.release();
    await expect(joined).rejects.toThrow('no longer cached');
    expect(clientMock.getVodStreams).toHaveBeenCalledTimes(2);
    expect(gate).toHaveBeenCalledTimes(caller === 'page' ? 0 : 1);
    expect(cacheStore.has(key)).toBe(false);
  });

  it('writes a cold catalog\'s categories in its own write, and serves them to browsing meanwhile', async () => {
    let finish = (_value: unknown): void => undefined;
    clientMock.syncAllVodStreams.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const categories = [{ id: '2', name: 'Cat B' }, { id: '1', name: 'Cat A' }];
    const synced = syncAllVodStreams(account);
    await vi.waitFor(() => expect(clientMock.syncAllVodStreams).toHaveBeenCalled());
    expect(await loadVodCategories(account)).toEqual(categories);
    expect(clientMock.getVodCategories).toHaveBeenCalledTimes(1);
    expect(setCachedCatalog).not.toHaveBeenCalled();
    const written = vi.fn();
    const stop = onCatalogListWritten(written);
    onTestFinished(stop);

    finish({ data: [], count: 2, unchanged: false });
    await synced;
    const writes = vi.mocked(setCachedCatalog).mock.calls;
    expect(writes.map(([key]) => key)).toEqual(['x1|vod_all']);
    expect(writes[0][5]?.companion).toMatchObject({ key: 'x1|vod_categories', data: categories, settled: 'written' });
    expect(cacheStore.get('x1|vod_categories')?.data).toEqual(categories);
    expect(written.mock.calls).toEqual([['x1|vod_all'], ['x1|vod_categories']]);
  });

  it('renews stale categories a refresh finds unchanged, without rewriting them', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const categories = [{ id: '2', name: 'Cat B' }, { id: '1', name: 'Cat A' }];
    cacheStore.set('x1|vod_categories', { key: 'x1|vod_categories', timestamp: stale, data: categories });
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')],
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    clientMock.syncAllVodStreams.mockResolvedValue({ data: [], count: 2, unchanged: false });

    await syncAllVodStreams(account);
    await vi.waitFor(() => expect(cacheStore.get('x1|vod_all')!.timestamp).not.toBe(stale));
    expect(setCachedCatalogState).toHaveBeenCalledWith(
      'x1|vod_categories', stale, expect.objectContaining({ complete: true }), expect.any(Number),
    );
    const writes = vi.mocked(setCachedCatalog).mock.calls;
    expect(writes.map(([key]) => key)).toEqual(['x1|vod_all']);
    expect(writes[0][5]).toBeUndefined();
    expect(cacheStore.get('x1|vod_categories')?.timestamp).toBe(stale);
    expect(await loadVodCategories(account)).toEqual(categories);
    expect(clientMock.getVodCategories).toHaveBeenCalledTimes(1);
  });

  it('renews unchanged categories with an unchanged catalog in one renewal', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const categories = [{ id: '2', name: 'Cat B' }, { id: '1', name: 'Cat A' }];
    cacheStore.set('x1|vod_categories', { key: 'x1|vod_categories', timestamp: stale, data: categories });
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')],
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    clientMock.syncAllVodStreams.mockResolvedValue({ data: null, count: 1, unchanged: true });

    await syncAllVodStreams(account);
    await vi.waitFor(() => expect(cacheStore.get('x1|vod_all')?.state?.freshSince).toBeGreaterThan(stale));
    await settle();
    expect(vi.mocked(setCachedCatalogState).mock.calls).toEqual([[
      'x1|vod_all', stale, expect.objectContaining({ complete: true }), expect.any(Number),
      [expect.objectContaining({ key: 'x1|vod_categories', timestamp: stale, renewed: true })],
    ]]);
    expect(setCachedCatalog).not.toHaveBeenCalled();
    expect(cacheStore.get('x1|vod_categories')?.state?.freshSince).toBeGreaterThan(stale);
  });

  it('does not rewrite unchanged companion categories when their renewal fails but the body remains', async () => {
    const key = 'x1|vod_categories';
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set(key, { key, timestamp: stale, data: [{ id: '2', name: 'Cat B' }, { id: '1', name: 'Cat A' }] });
    clientMock.getAllVodStreams.mockResolvedValueOnce([movie('20', '2')]);
    vi.mocked(setCachedCatalogState).mockResolvedValueOnce(false);
    expect(await loadAllVodStreams(account)).toEqual([movie('20', '2')]);
    expect(cacheStore.get(key)?.timestamp).toBe(stale);
    expect(vi.mocked(setCachedCatalog).mock.calls.map(([k]) => k)).toEqual(['x1|vod_all']);
  });

  it('uses verified categories for fallback even if their renewal failed', async () => {
    const key = 'x1|vod_categories';
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const names = [{ id: '1', name: 'Cat A' }];
    cacheStore.set(key, { key, timestamp: stale, data: names });
    clientMock.getVodCategories.mockResolvedValueOnce(names)
      .mockRejectedValue(new XtreamRequestError('timeout', 'down'));
    clientMock.getAllVodStreams.mockResolvedValueOnce([]);
    vi.mocked(setCachedCatalogState).mockResolvedValueOnce(false);
    expect(await loadAllVodStreams(account)).toEqual([movie('p1', '1')]);
    expect(clientMock.getVodCategories).toHaveBeenCalledOnce();
    expect(cacheStore.get('x1|vod_all')?.state?.complete).toBe(true);
    expect(cacheStore.get(key)?.timestamp).toBe(stale);
  });

  it('prefers freshly downloaded categories when extending the interval revives an older cache', async () => {
    const key = 'x1|vod_categories';
    const hour = 60 * 60 * 1000;
    const now = Date.now();
    const interval = vi.mocked(StorageService.getXtreamCatalogRefreshIntervalMs);
    interval.mockReturnValue(hour);
    cacheStore.set(key, {
      key, timestamp: now - 3 * hour, data: [{ id: '1', name: 'Cat A' }],
      state: { complete: true, freshSince: now - 2 * hour, refreshAfter: now - hour },
    });
    clientMock.getVodCategories.mockResolvedValue([{ id: '2', name: 'Cat B' }]);
    clientMock.syncAllVodStreams.mockResolvedValueOnce({ data: [], count: 0, unchanged: false });
    const set = vi.mocked(setCachedCatalog);
    const original = set.getMockImplementation()!;
    set.mockImplementation(async (...args) => args[0] === key ? null : original(...args));
    onTestFinished(() => { set.mockImplementation(original); });
    await syncAllVodStreams(account, undefined, async () => { interval.mockReturnValue(6 * hour); });
    expect(clientMock.getVodCategories).toHaveBeenCalledOnce();
    expect(cacheStore.get('x1|vod_all')).toMatchObject({ data: [movie('p2', '2')], state: { complete: true } });
  });

  it('joins a newer category write instead of using names verified before fallback permission', async () => {
    const key = 'x1|vod_categories';
    const first = [{ id: '1', name: 'Cat A' }], next = [{ id: '2', name: 'Cat B' }];
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set(key, { key, timestamp: stale, data: first });
    clientMock.getVodCategories.mockResolvedValueOnce(first).mockResolvedValue(next);
    clientMock.syncAllVodStreams.mockResolvedValueOnce({ data: [], count: 0, unchanged: false });
    vi.mocked(setCachedCatalogState).mockResolvedValueOnce(false);
    const permission = pause(), writing = pause();
    const gate = vi.fn(() => permission.wait);
    const set = vi.mocked(setCachedCatalog);
    const original = set.getMockImplementation()!;
    set.mockImplementation(async (...args) => {
      if (args[0] === key) await writing.wait;
      return original(...args);
    });
    onTestFinished(() => { set.mockImplementation(original); });
    const search = syncAllVodStreams(account, undefined, gate);
    await vi.waitFor(() => expect(gate).toHaveBeenCalledOnce());
    expect(await loadVodCategories(account)).toEqual(first);
    await vi.waitFor(() => expect(set.mock.calls.some(([k]) => k === key)).toBe(true));
    permission.release();
    await settle();
    writing.release();
    await search;
    expect(clientMock.getVodCategories).toHaveBeenCalledTimes(2);
    expect(cacheStore.get('x1|vod_all')).toMatchObject({ data: [movie('p2', '2')], state: { complete: true } });
  });

  it('rechecks a cache hit when the interval shrinks during a phone refresh', async () => {
    const hour = 60 * 60 * 1000;
    const now = Date.now();
    const key = 'x1|vod_categories';
    cacheStore.set(key, { key, timestamp: now - 2 * hour, data: [{ id: '1', name: 'Cat A' }] });
    seedWholeList('x1|vod_all', [movie('10', '1')], now - 7 * hour);
    const network = pause();
    const phone = new AbortController();
    clientMock.syncAllVodStreams.mockImplementationOnce(async () => {
      await network.wait;
      throw new XtreamRequestError('too_large', 'big');
    });
    clientMock.getVodCategories.mockResolvedValue([{ id: '2', name: 'Cat B' }]);
    await syncAllVodStreams(account, phone.signal, null);
    await vi.waitFor(() => expect(clientMock.syncAllVodStreams).toHaveBeenCalledOnce());
    vi.mocked(StorageService.getXtreamCatalogRefreshIntervalMs).mockReturnValue(hour);
    phone.abort();
    await syncAllVodStreams(account, undefined, async () => {});
    network.release();
    await settle();
    expect(clientMock.getVodCategories).toHaveBeenCalledOnce();
    expect(cacheStore.get('x1|vod_all')?.data).toEqual([movie('p2', '2')]);
  });

  it.each(['expired', 'replaced', 'shortened'])('does not reuse %s category names after waiting for fallback permission', async mode => {
    const key = 'x1|vod_categories';
    const ttl = CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS;
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    onTestFinished(() => clock.mockRestore());
    const first = [{ id: '1', name: 'Cat A' }], next = [{ id: '2', name: 'Cat B' }];
    cacheStore.set(key, { key, timestamp: now - ttl - 1, data: first });
    clientMock.getVodCategories.mockResolvedValueOnce(first).mockResolvedValue(next);
    clientMock.syncAllVodStreams.mockResolvedValueOnce({ data: [], count: 0, unchanged: false });
    vi.mocked(setCachedCatalogState).mockResolvedValueOnce(false);
    const gate = async (): Promise<void> => {
      if (mode === 'expired') clock.mockReturnValue(now + ttl);
      else if (mode === 'shortened') {
        vi.mocked(StorageService.getXtreamCatalogRefreshIntervalMs).mockReturnValue(ttl / 2);
        clock.mockReturnValue(now + ttl / 2);
      } else cacheStore.set(key, { key, timestamp: now, data: next });
    };
    await syncAllVodStreams(account, undefined, gate);
    expect(clientMock.getVodCategories).toHaveBeenCalledTimes(mode === 'replaced' ? 1 : 2);
    expect(cacheStore.get('x1|vod_all')?.data).toEqual([movie('p2', '2')]);
  });

  it('writes unchanged categories that went missing before their renewal', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    const categories = [{ id: '2', name: 'Cat B' }, { id: '1', name: 'Cat A' }];
    cacheStore.set('x1|vod_categories', { key: 'x1|vod_categories', timestamp: stale, data: categories });
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')],
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    clientMock.syncAllVodStreams.mockImplementation(async () => {
      // Storage pressure evicted the categories while the catalog downloaded.
      cacheStore.delete('x1|vod_categories');
      return { data: null, count: 1, unchanged: true };
    });

    await syncAllVodStreams(account);
    await vi.waitFor(() => expect(setCachedCatalog).toHaveBeenCalled());
    expect(vi.mocked(setCachedCatalog).mock.calls.map(([key]) => key)).toEqual(['x1|vod_categories']);
    expect(cacheStore.get('x1|vod_categories')?.data).toEqual(categories);
  });

  it('writes the categories alone when the catalog is not written with them', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const categories = [{ id: '2', name: 'Cat B' }, { id: '1', name: 'Cat A' }];
    const store = vi.mocked(setCachedCatalog).getMockImplementation()!;
    vi.mocked(setCachedCatalog).mockImplementation(async (key, data, ttl, state, refused, options) => (
      key === 'x1|vod_all' ? null : store(key, data, ttl, state, refused, options)
    ));
    onTestFinished(() => { vi.mocked(setCachedCatalog).mockImplementation(store); });
    clientMock.syncAllVodStreams.mockResolvedValue({ data: [], count: 2, unchanged: false });

    expect(await syncAllVodStreams(account)).toBeNull();
    expect(cacheStore.get('x1|vod_categories')?.data).toEqual(categories);
    expect(vi.mocked(setCachedCatalog).mock.calls.map(([key]) => key)).toEqual(['x1|vod_all', 'x1|vod_categories']);
  });

  it('writes no categories a download fetched before the catalog cache was cleared', async () => {
    let finish = (_value: unknown): void => undefined;
    clientMock.syncAllVodStreams.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const synced = syncAllVodStreams(account);
    await vi.waitFor(() => expect(clientMock.syncAllVodStreams).toHaveBeenCalled());
    cacheState.generation++;
    finish({ data: [], count: 2, unchanged: false });
    await expect(synced).rejects.toMatchObject({ code: 'cancelled' });
    expect(cacheStore.has('x1|vod_categories')).toBe(false);
  });

  it('serves a stale synced catalog by version and renews an unchanged one without a rewrite', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')],
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    clientMock.syncAllVodStreams.mockResolvedValue({ data: null, count: 1, unchanged: true });

    expect(await syncAllVodStreams(account)).toEqual({ store: 'catalog-cache', key: 'x1|vod_all', timestamp: stale });
    await vi.waitFor(() => expect(setCachedCatalogState).toHaveBeenCalled());
    expect(clientMock.syncAllVodStreams.mock.calls[0][2])
      .toEqual({ keepUnknownCategories: false, previous: { key: 'x1|vod_all', timestamp: stale } });
    expect(getCachedCatalog).not.toHaveBeenCalledWith('x1|vod_all');
    expect(setCachedCatalog).not.toHaveBeenCalledWith('x1|vod_all', expect.anything(), expect.anything(), expect.anything());
  });

  it('lets the worker compare a stale synced list only while it stays as complete', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')], state: { complete: false, refreshAfter: stale },
    });
    clientMock.syncAllVodStreams.mockResolvedValue({ data: [], count: 1, unchanged: false });
    await syncAllVodStreams(account);
    await vi.waitFor(() => expect(cacheStore.get('x1|vod_all')?.state?.complete).toBe(true));
    // Whole now: the worker sends the list, which is written with its new state.
    expect(clientMock.syncAllVodStreams.mock.calls[0][2]).toEqual({ keepUnknownCategories: false });
    expect(cacheStore.get('x1|vod_all')!.timestamp).not.toBe(stale);
  });

  it('lets the worker drop a refreshed list that turned out unchanged', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')],
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    const release = vi.fn();
    const refreshed = [movie('20', '2')];
    holdRecord(refreshed, { bytes: 10, write: async () => 'written', release });
    clientMock.getAllVodStreams.mockResolvedValue(refreshed);

    const { pending } = await startPageRead('refresh');
    expect(await pending).toEqual(refreshed);
    await vi.waitFor(() => expect(setCachedCatalogState).toHaveBeenCalled());
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('syncs a panel without whole-catalog support per category', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clientMock.syncAllVodStreams.mockRejectedValue(new XtreamRequestError('too_large', 'big'));
    const ref = await syncAllVodStreams(account);
    warn.mockRestore();
    expect(ref?.key).toBe('x1|vod_all');
    expect((cacheStore.get('x1|vod_all')!.data as Array<{ streamId: string }>).map(item => item.streamId))
      .toEqual(['p2', 'p1']);
    expect(clientMock.getAllVodStreams).not.toHaveBeenCalled();
  });

  it('keeps a list whose cache write was refused in the worker, and syncs it again without a download', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    // A cache generation of its own, so no later test is served the list kept here.
    cacheState.generation = 7;
    const stand: never[] = [];
    const adopt = vi.fn(async () => () => true);
    holdRecord(stand, { bytes: 10, write: async () => 'quota_exceeded', release: vi.fn(), adopt });
    clientMock.syncAllVodStreams.mockResolvedValue({ data: stand, count: 2, unchanged: false });
    const store = vi.mocked(setCachedCatalog).getMockImplementation()!;
    vi.mocked(setCachedCatalog).mockImplementation(async (key, data, ttl, state, refused) => {
      if (key !== 'x1|vod_all') return store(key, data, ttl, state);
      const held = heldRecord(data);
      if (held && refused) await refused(held, 555);
      return null;
    });
    const ref = { store: 'catalog-cache', key: 'x1|vod_all', timestamp: 555 };
    try {
      expect(await syncAllVodStreams(account)).toEqual(ref);
      // The list's completeness goes with it, as a cached record holds it.
      expect(adopt).toHaveBeenCalledWith('x1|vod_all', 555, expect.objectContaining({ complete: true }));
      expect(await syncAllVodStreams(account)).toEqual(ref);
    } finally {
      vi.mocked(setCachedCatalog).mockImplementation(store);
    }
    expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(1);
    expect(info.mock.calls.map(call => call.join(' ')).filter(line => line.includes('event=xtream.catalog.held')))
      .toEqual([expect.stringContaining('resource=vod_all items=2')]);
    info.mockRestore();
  });

  it('downloads a list the worker kept that misses categories again once its short retry is due, once', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    cacheState.generation = 9;
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    // Categories that fail to load leave the list missing some.
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_categories', { key: 'x1|vod_categories', timestamp: stale, data: [{ id: '1', name: 'Cat A' }] });
    clientMock.getVodCategories.mockRejectedValue(new XtreamRequestError('timeout', 'slow'));
    const adopt = vi.fn(async () => () => true);
    clientMock.syncAllVodStreams.mockImplementation(async () => {
      const stand: never[] = [];
      holdRecord(stand, { bytes: 10, write: async () => 'quota_exceeded', release: vi.fn(), adopt });
      return { data: stand, count: 2, unchanged: false };
    });
    const store = vi.mocked(setCachedCatalog).getMockImplementation()!;
    let stamp = 900;
    vi.mocked(setCachedCatalog).mockImplementation(async (key, data, ttl, state, refused) => {
      if (key !== 'x1|vod_all') return store(key, data, ttl, state);
      const held = heldRecord(data);
      if (held && refused) await refused(held, ++stamp);
      return null;
    });
    try {
      const first = await syncAllVodStreams(account);
      expect(adopt).toHaveBeenCalledWith('x1|vod_all', 901, expect.objectContaining({ complete: false }));
      vi.setSystemTime(Date.now() + CONFIG.XTREAM.WHOLE_CATALOG_RETRY_MS - 1000);
      expect(await syncAllVodStreams(account)).toEqual(first);
      expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 2000);
      // Expired, with no cached record: callers share one cold download.
      const again = await Promise.all([syncAllVodStreams(account), syncAllVodStreams(account)]);
      expect(again.map(ref => ref?.timestamp)).toEqual([902, 902]);
      expect(adopt).toHaveBeenCalledWith('x1|vod_all', 902, expect.objectContaining({ complete: false }));
      expect((await syncAllVodStreams(account))?.timestamp).toBe(902);
      expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(2);
    } finally {
      vi.mocked(setCachedCatalog).mockImplementation(store);
      vi.useRealTimers();
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it('downloads a list the worker let go of again once the page forgets it', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    cacheState.generation = 8;
    const stand: never[] = [];
    holdRecord(stand, { bytes: 10, write: async () => 'quota_exceeded', release: vi.fn(), adopt: async () => () => true });
    clientMock.syncAllVodStreams.mockResolvedValue({ data: stand, count: 2, unchanged: false });
    const store = vi.mocked(setCachedCatalog).getMockImplementation()!;
    vi.mocked(setCachedCatalog).mockImplementation(async (key, data, ttl, state, refused) => {
      if (key !== 'x1|vod_all') return store(key, data, ttl, state);
      const held = heldRecord(data);
      if (held && refused) await refused(held, 777);
      return null;
    });
    try {
      await syncAllVodStreams(account);
      forgetAdoptedList('x1|vod_all');
      await syncAllVodStreams(account);
      expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(2);
    } finally {
      vi.mocked(setCachedCatalog).mockImplementation(store);
      info.mockRestore();
    }
  });

  it('shares one cold download between callers, and stops it only when all stop', async () => {
    let finish = (_value: unknown): void => undefined;
    clientMock.syncAllVodStreams.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const leaving = new AbortController();
    const gated = syncAllVodStreams(account, leaving.signal, () => Promise.resolve());
    const gateless = syncAllVodStreams(account, undefined, null);
    await settle();
    expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(1);
    leaving.abort();
    await expect(gated).rejects.toBeTruthy();
    const signal = clientMock.syncAllVodStreams.mock.calls[0][1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    finish({ data: [], count: 2, unchanged: false });
    expect((await gateless)?.key).toBe('x1|vod_all');
  });

  it('starts a new download for a caller arriving after every other left one', async () => {
    clientMock.syncAllVodStreams.mockImplementationOnce(() => new Promise(() => undefined));
    const leaving = new AbortController();
    const first = syncAllVodStreams(account, leaving.signal, () => Promise.resolve());
    await settle();
    leaving.abort();
    await expect(first).rejects.toBeTruthy();
    clientMock.syncAllVodStreams.mockResolvedValueOnce({ data: [], count: 2, unchanged: false });
    expect((await syncAllVodStreams(account, undefined, () => Promise.resolve()))?.key).toBe('x1|vod_all');
    expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(2);
    expect(cacheStore.get('x1|vod_categories')?.data).toHaveLength(2);
  });

  it('serves a caller arriving while a download every other caller left is being written, without another', async () => {
    clientMock.syncAllVodStreams.mockResolvedValue({ data: [], count: 2, unchanged: false });
    const store = vi.mocked(setCachedCatalog).getMockImplementation()!;
    let write = (): void => undefined;
    vi.mocked(setCachedCatalog).mockImplementation(async (key, data, ttl, state) => {
      if (key === 'x1|vod_all') await new Promise<void>((resolve) => { write = resolve; });
      return store(key, data, ttl, state);
    });
    try {
      const leaving = new AbortController();
      const first = syncAllVodStreams(account, leaving.signal, () => Promise.resolve());
      await vi.waitFor(() => expect(vi.mocked(setCachedCatalog).mock.calls.some(call => call[0] === 'x1|vod_all'))
        .toBe(true));
      leaving.abort();
      await expect(first).rejects.toBeTruthy();
      const second = syncAllVodStreams(account, undefined, () => Promise.resolve());
      await settle();
      write();
      expect((await second)?.key).toBe('x1|vod_all');
      expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(setCachedCatalog).mockImplementation(store);
    }
  });

  it.each(['tv', 'phone'])('checks the remaining %s gate only when a page-first download falls back', async caller => {
    let fail!: () => void;
    clientMock.getAllVodStreams.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      fail = () => reject(new XtreamRequestError('too_large', 'big'));
    }));
    let open!: () => void;
    const permission = new Promise<void>(resolve => { open = resolve; });
    const gate = vi.fn(() => permission);
    const leaving = new AbortController();
    const page = expect(loadAllVodStreams(account, leaving.signal)).rejects.toMatchObject({ code: 'cancelled' });
    await settle();
    const sync = syncAllVodStreams(account, undefined, caller === 'tv' ? gate : null)
      .then(record => record, (error: unknown) => error);
    await settle();
    leaving.abort();
    await page;
    fail();
    await settle();
    const early = clientMock.getVodStreams.mock.calls.length;
    open();
    if (caller === 'tv') expect(await sync).toMatchObject({ key: 'x1|vod_all' });
    else expect(await sync).toBeInstanceOf(WholeCatalogUnavailable);
    expect(early).toBe(0);
    expect(gate).toHaveBeenCalledTimes(caller === 'tv' ? 1 : 0);
    expect(clientMock.getVodStreams).toHaveBeenCalledTimes(caller === 'tv' ? 2 : 0);
  });

  it.each(['cancel', 'clear', 'refuse'])('keeps a later caller tied to the original pending write on %s', async scenario => {
    const rows = [movie('20', '2')];
    clientMock.getAllVodStreams.mockResolvedValue(rows);
    let release!: () => void;
    const writing = new Promise<void>(resolve => { release = resolve; });
    const set = vi.mocked(setCachedCatalog);
    const original = set.getMockImplementation()!;
    set.mockImplementation(async (...args) => {
      if (args[0] !== 'x1|vod_all') return original(...args);
      await writing;
      return null;
    });
    onTestFinished(() => { set.mockImplementation(original); });
    const first = new AbortController();
    const initial = expect(loadAllVodStreams(account, first.signal)).rejects.toMatchObject({ code: 'cancelled' });
    await vi.waitFor(() => expect(set.mock.calls.some(([k]) => k === 'x1|vod_all')).toBe(true));
    first.abort();
    await initial;
    const second = new AbortController();
    const result = loadAllVodStreams(account, second.signal).then(data => data, (error: unknown) => error);
    let settled = false;
    void result.then(() => { settled = true; });
    await settle();
    if (scenario === 'cancel') second.abort();
    if (scenario === 'clear') {
      cacheState.generation++;
      cacheStore.clear();
    }
    await settle();
    const beforeRelease = settled;
    release();
    const outcome = await result;
    if (scenario === 'cancel') expect(beforeRelease).toBe(true);
    if (scenario === 'refuse') expect(outcome).toEqual(rows);
    else expect(outcome).toMatchObject({ code: 'cancelled' });
    expect(clientMock.getAllVodStreams).toHaveBeenCalledOnce();
    if (scenario === 'clear') expect(cacheStore.size).toBe(0);
  });

  it('keeps the original generation across a worker failure and delayed category settlement', async () => {
    const set = vi.mocked(setCachedCatalog);
    const original = set.getMockImplementation()!;
    let release!: () => void;
    const writing = new Promise<void>(resolve => { release = resolve; });
    set.mockImplementation(async (...args) => {
      if (args[0] === 'x1|vod_categories') {
        await writing;
        return null;
      }
      return original(...args);
    });
    onTestFinished(() => { set.mockImplementation(original); });
    clientMock.syncAllVodStreams.mockRejectedValueOnce(new XtreamRequestError('too_large', 'big'));
    const result = syncAllVodStreams(account).then(ref => ref, (error: unknown) => error);
    await vi.waitFor(() => expect(set.mock.calls.some(([key]) => key === 'x1|vod_categories')).toBe(true));
    cacheState.generation++;
    cacheStore.clear();
    release();
    expect(await result).toMatchObject({ code: 'cancelled' });
    expect(clientMock.getVodCategories).toHaveBeenCalledOnce();
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
    expect(cacheStore.size).toBe(0);
  });

  it('revokes a stale page refresh permission when only the phone still waits after eviction', async () => {
    const key = 'x1|vod_all';
    seedWholeList(key, [movie('10', '1')], Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1);
    let fail!: () => void;
    clientMock.syncAllVodStreams.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      fail = () => reject(new XtreamRequestError('too_large', 'big'));
    }));
    const page = new AbortController();
    expect(await loadAllVodStreams(account, page.signal)).toEqual([movie('10', '1')]);
    await settle();
    cacheStore.delete(key);
    const phone = syncAllVodStreams(account, undefined, null).then(ref => ref, (error: unknown) => error);
    await settle();
    page.abort();
    fail();
    expect(await phone).toBeInstanceOf(WholeCatalogUnavailable);
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
    expect(cacheStore.has(key)).toBe(false);
  });

  it.each(['cold', 'refresh'])('pauses an active %s fallback until a remaining gate actually opens', async mode => {
    const key = 'x1|vod_all';
    if (mode === 'refresh') {
      seedWholeList(key, [movie('10', '1')], Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1);
    }
    clientMock.getVodCategories.mockResolvedValue(['1', '2', '3'].map(id => ({ id, name: `Group ${id}` })));
    const whole = mode === 'refresh' ? clientMock.syncAllVodStreams : clientMock.getAllVodStreams;
    whole.mockRejectedValueOnce(new XtreamRequestError('too_large', 'big'));
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    clientMock.getVodStreams.mockImplementation(async (id: string) => {
      await waiting;
      return [movie(id, id)];
    });
    const page = new AbortController();
    const first = loadAllVodStreams(account, page.signal).then(data => data, (error: unknown) => error);
    await vi.waitFor(() => expect(clientMock.getVodStreams).toHaveBeenCalledTimes(2));
    let open!: () => void;
    const permission = new Promise<void>(resolve => { open = resolve; });
    const gate = vi.fn(() => permission);
    const second = syncAllVodStreams(account, undefined, gate).then(ref => ref, (error: unknown) => error);
    await settle();
    page.abort();
    finish();
    await first;
    await settle();
    const early = clientMock.getVodStreams.mock.calls.some(([id]) => id === '3');
    const published = cacheStore.get(key)?.state?.freshSince;
    open();
    expect(await second).toMatchObject({ key });
    await vi.waitFor(() => expect(cacheStore.get(key)?.data).toHaveLength(3));
    expect(early).toBe(false);
    expect(published).toBeUndefined();
    expect(gate).toHaveBeenCalledOnce();
  });

  it('drops a cold download cleared between the cache miss and the first network task', async () => {
    vi.mocked(getCachedCatalog).mockResolvedValueOnce(null);
    clientMock.getAllVodStreams.mockRejectedValue(new XtreamRequestError('too_large', 'big'));
    const cold = loadAllVodStreams(account);
    queueMicrotask(() => { cacheState.generation++; cacheStore.clear(); });
    await expect(cold).rejects.toMatchObject({ code: 'cancelled' });
    await settle();
    expect(clientMock.getVodCategories).not.toHaveBeenCalled();
    expect(setCachedCatalog).not.toHaveBeenCalled();
    expect(cacheStore.size).toBe(0);
  });

  it.each([
    ['cold', false], ['refresh', false], ['cold', true], ['refresh', true],
  ] as const)('hands %s rows to a slow cache miss after refusal (worker adoption: %s)', async (mode, adopt) => {
    const key = 'x1|vod_all';
    const rows = [movie('20', '2')];
    const timestamp = Date.now();
    const take = vi.fn(async () => () => true);
    if (adopt) {
      holdRecord(rows, { bytes: 10, write: async () => 'quota_exceeded', release: vi.fn(), adopt: take });
      onTestFinished(() => forgetAdoptedList(key));
    }
    if (mode === 'refresh') {
      seedWholeList(key, [movie('10', '1')], Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1);
    }
    clientMock.getAllVodStreams.mockResolvedValueOnce(rows).mockResolvedValue([movie('30', '2')]);
    const store = vi.mocked(setCachedCatalog);
    const original = store.getMockImplementation()!;
    const writing = pause(), reading = pause();
    store.mockImplementation(async (...args) => {
      if (args[0] !== key) return original(...args);
      await writing.wait;
      const held = heldRecord(args[1]);
      if (held && args[4]) await args[4](held, timestamp);
      return null;
    });
    onTestFinished(() => { store.mockImplementation(original); });
    const page = new AbortController();
    const { pending: first } = await startPageRead(mode, page.signal);
    await vi.waitFor(() => expect(store.mock.calls.some(([k]) => k === key)).toBe(true));
    page.abort();
    cacheStore.delete(key);
    vi.mocked(getCachedCatalog).mockImplementationOnce(async () => { await reading.wait; return null; });
    const second = loadAllVodStreams(account);
    const third = mode === 'refresh' ? loadAllVodStreams(account) : undefined;
    await settle();
    writing.release();
    await first;
    await settle();
    reading.release();
    expect(await second).toEqual(rows);
    if (third) expect(await third).toEqual(rows);
    if (adopt) {
      expect(take).toHaveBeenCalledOnce();
      expect(await syncAllVodStreams(account, undefined, null)).toMatchObject({ key, timestamp });
    }
    expect(clientMock.getAllVodStreams).toHaveBeenCalledOnce();
    expect(store.mock.calls.filter(([k]) => k === key)).toHaveLength(1);
  });

  it.each([false, true])('keeps a slow page hit after a worker-only adoption (evicted: %s)', async evicted => {
    const key = 'x1|vod_all';
    const rows = [movie('10', '1')];
    seedWholeList(key, rows, Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1);
    const entry = cacheStore.get(key)!;
    const reading = pause();
    vi.mocked(getCachedCatalog).mockImplementationOnce(async () => { await reading.wait; return entry; });
    const page = loadAllVodStreams(account);
    const stand: never[] = [];
    const adopt = vi.fn(async () => () => true);
    holdRecord(stand, { detached: true, write: async () => 'quota_exceeded', release: vi.fn(), adopt });
    onTestFinished(() => forgetAdoptedList(key));
    clientMock.syncAllVodStreams.mockResolvedValueOnce({ data: stand, count: 2, unchanged: false });
    vi.mocked(setCachedCatalog).mockImplementationOnce(async (_key, data, _ttl, _state, refused) => {
      if (evicted) cacheStore.delete(key);
      await refused!(heldRecord(data)!, Date.now());
      return null;
    });
    clientMock.getAllVodStreams.mockRejectedValue(new XtreamRequestError('timeout', 'down'));
    clientMock.getVodStreams.mockRejectedValue(new XtreamRequestError('timeout', 'down'));
    await syncAllVodStreams(account, undefined, null);
    await vi.waitFor(() => expect(adopt).toHaveBeenCalledOnce());
    await settle();
    reading.release();
    expect(await page).toEqual(rows);
    await settle();
    expect(vi.mocked(getCachedCatalog).mock.calls.filter(([k]) => k === key)).toHaveLength(1);
    expect(clientMock.getAllVodStreams).not.toHaveBeenCalled();
    expect(clientMock.syncAllVodStreams).toHaveBeenCalledOnce();
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
  });

  it.each([false, true])('serves only a still-available stale record to a slow phone after refusal (evicted: %s)', async evicted => {
    const key = 'x1|vod_all';
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    seedWholeList(key, [movie('10', '1')], stale);
    const entry = cacheStore.get(key)!;
    const writing = pause(), reading = pause();
    clientMock.syncAllVodStreams.mockResolvedValueOnce({ data: [], count: 1, unchanged: false });
    vi.mocked(setCachedCatalog).mockImplementationOnce(async () => { await writing.wait; return null; });
    await loadAllVodStreams(account);
    await settle();
    vi.mocked(getCachedCatalogMetadata).mockImplementationOnce(async () => {
      await reading.wait;
      return { timestamp: stale, state: entry.state };
    });
    const phone = syncAllVodStreams(account, undefined, null);
    if (evicted) cacheStore.delete(key);
    writing.release();
    await settle();
    reading.release();
    expect(await phone).toEqual(evicted ? null : { store: 'catalog-cache', key, timestamp: stale });
    expect(clientMock.syncAllVodStreams).toHaveBeenCalledOnce();
    expect(clientMock.getAllVodStreams).not.toHaveBeenCalled();
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
  });

  it.each(['cold', 'refresh'])('keeps refused %s rows available to reads started during category settlement', async mode => {
    const key = 'x1|vod_all';
    const rows = [movie('11', '1')];
    if (mode === 'refresh') {
      seedWholeList(key, [movie('10', '1')], Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1);
    }
    const writing = pause(), reading = pause();
    clientMock.getAllVodStreams.mockResolvedValueOnce(rows).mockResolvedValue([movie('12', '1')]);
    const store = vi.mocked(setCachedCatalog);
    store.mockResolvedValueOnce(null).mockImplementationOnce(async () => { await writing.wait; return null; });
    const { pending: first } = await startPageRead(mode);
    await vi.waitFor(() => expect(store.mock.calls.some(([k]) => k === 'x1|vod_categories')).toBe(true));
    cacheStore.delete(key);
    vi.mocked(getCachedCatalog).mockImplementationOnce(async () => { await reading.wait; return null; });
    const second = loadAllVodStreams(account);
    writing.release();
    await first;
    await settle();
    reading.release();
    expect(await second).toEqual(rows);
    expect(clientMock.getAllVodStreams).toHaveBeenCalledOnce();
  });

  it('shares deferred categories with a slow browser if both the combined and standalone writes fail', async () => {
    const rows = [{ id: '1', name: 'Cat A' }];
    const network = pause(), reading = pause();
    clientMock.getVodCategories.mockImplementationOnce(async () => { await network.wait; return rows; });
    clientMock.getAllVodStreams.mockResolvedValue([movie('11', '1')]);
    vi.mocked(setCachedCatalog).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    const all = loadAllVodStreams(account);
    await settle();
    vi.mocked(getCachedCatalog).mockImplementationOnce(async () => { await reading.wait; return null; });
    const browse = loadVodCategories(account);
    network.release();
    await all;
    reading.release();
    expect(await browse).toEqual(rows);
    expect(clientMock.getVodCategories).toHaveBeenCalledOnce();
    expect(vi.mocked(setCachedCatalog).mock.calls.map(([key]) => key)).toEqual(['x1|vod_all', 'x1|vod_categories']);
  });

  it('loads no category on the page for the phone once the TV that allowed it left', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clientMock.syncAllVodStreams.mockRejectedValue(new XtreamRequestError('too_large', 'big'));
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const tv = new AbortController();
    const search = syncAllVodStreams(account, tv.signal, () => gate);
    const phone = syncAllVodStreams(account, undefined, null);
    await vi.waitFor(() => expect(clientMock.syncAllVodStreams).toHaveBeenCalled());
    await settle();
    tv.abort();
    await expect(search).rejects.toBeTruthy();
    open();
    await expect(phone).rejects.toBeInstanceOf(WholeCatalogUnavailable);
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('stops the per-category load on the page once the TV that allowed it left, though the phone waits', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clientMock.syncAllVodStreams.mockRejectedValue(new XtreamRequestError('too_large', 'big'));
    clientMock.getVodStreams.mockImplementation((_id: string, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    const tv = new AbortController();
    const search = syncAllVodStreams(account, tv.signal, () => Promise.resolve());
    const phone = syncAllVodStreams(account, undefined, null);
    await vi.waitFor(() => expect(clientMock.getVodStreams).toHaveBeenCalled());
    const request = clientMock.getVodStreams.mock.calls[0][1] as AbortSignal;
    expect(request.aborted).toBe(false);
    tv.abort();
    await expect(search).rejects.toBeTruthy();
    expect(request.aborted).toBe(true);
    await expect(phone).rejects.toBeInstanceOf(WholeCatalogUnavailable);
    warn.mockRestore();
  });

  it('lets a TV back before its stopped per-category load wound down load per category again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clientMock.syncAllVodStreams.mockRejectedValue(new XtreamRequestError('too_large', 'big'));
    let acknowledge = (): void => undefined;
    const acknowledged = new Promise<void>((resolve) => { acknowledge = resolve; });
    // The requests stop only some time after they were told to.
    clientMock.getVodStreams.mockImplementation((_id: string, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        void acknowledged.then(() => reject(new DOMException('Aborted', 'AbortError')));
      });
    }));
    const tv = new AbortController();
    const search = syncAllVodStreams(account, tv.signal, () => Promise.resolve());
    const phone = expect(syncAllVodStreams(account, undefined, null)).rejects.toBeInstanceOf(WholeCatalogUnavailable);
    await vi.waitFor(() => expect(clientMock.getVodStreams).toHaveBeenCalled());
    const requested = clientMock.getVodStreams.mock.calls.length;
    tv.abort();
    await expect(search).rejects.toBeTruthy();
    clientMock.getVodStreams.mockImplementation(async (categoryId: string) => [movie(`p${categoryId}`, categoryId)]);
    const back = syncAllVodStreams(account, undefined, () => Promise.resolve());
    await settle();
    acknowledge();
    expect((await back)?.key).toBe('x1|vod_all');
    expect(clientMock.getVodStreams.mock.calls.length).toBeGreaterThan(requested);
    await phone;
    warn.mockRestore();
  });

  it('fails the phone\'s wait once the TV whose gate it waited on left, though that gate never opened', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clientMock.syncAllVodStreams.mockRejectedValue(new XtreamRequestError('too_large', 'big'));
    const gate = vi.fn(() => new Promise<void>(() => undefined));
    const tv = new AbortController();
    const search = syncAllVodStreams(account, tv.signal, gate);
    const phone = syncAllVodStreams(account, undefined, null);
    await vi.waitFor(() => expect(gate).toHaveBeenCalled());
    tv.abort();
    await expect(search).rejects.toBeTruthy();
    await expect(phone).rejects.toBeInstanceOf(WholeCatalogUnavailable);
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('loads per category only once a TV still waiting allows it, not by a gate of one that left', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clientMock.syncAllVodStreams.mockRejectedValue(new XtreamRequestError('too_large', 'big'));
    let open = (): void => undefined;
    const first = vi.fn(() => new Promise<void>((resolve) => { open = resolve; }));
    const leaving = new AbortController();
    const left = syncAllVodStreams(account, leaving.signal, first);
    await vi.waitFor(() => expect(first).toHaveBeenCalled());
    // A second TV joins the wait; its gate is not open yet.
    let allow = (): void => undefined;
    const second = vi.fn(() => new Promise<void>((resolve) => { allow = resolve; }));
    const staying = syncAllVodStreams(account, undefined, second);
    await vi.waitFor(() => expect(second).toHaveBeenCalled());
    leaving.abort();
    await expect(left).rejects.toBeTruthy();
    // The departed TV's gate opening allows nothing.
    open();
    await settle();
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
    allow();
    expect((await staying)?.key).toBe('x1|vod_all');
    expect(clientMock.getVodStreams).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('lets a TV that left during the download and came back load per category', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let fail = (_error: unknown): void => undefined;
    clientMock.syncAllVodStreams.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const away = new AbortController();
    const first = syncAllVodStreams(account, away.signal, () => Promise.resolve());
    const phone = syncAllVodStreams(account, undefined, null);
    await vi.waitFor(() => expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(1));
    // The TV leaves for the whole download; the phone keeps it going.
    away.abort();
    await expect(first).rejects.toBeTruthy();
    const back = syncAllVodStreams(account, undefined, () => Promise.resolve());
    await settle();
    fail(new XtreamRequestError('too_large', 'big'));
    expect((await back)?.key).toBe('x1|vod_all');
    expect((await phone)?.key).toBe('x1|vod_all');
    expect((cacheStore.get('x1|vod_all')!.data as Array<{ streamId: string }>).map(item => item.streamId))
      .toEqual(['p2', 'p1']);
    expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('refreshes a stale list for the phone with a whole request, which a later TV caller may let load per category', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')],
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    let fail = (_error: unknown): void => undefined;
    clientMock.syncAllVodStreams.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    await syncAllVodStreams(account, undefined, null);
    await vi.waitFor(() => expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(1));
    // The TV's Search asks meanwhile: its gate joins the refresh under way.
    await syncAllVodStreams(account, undefined, () => Promise.resolve());
    fail(new XtreamRequestError('too_large', 'big'));
    await vi.waitFor(() => expect(clientMock.getVodStreams).toHaveBeenCalled());
    expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('loads no category for a stale list\'s refresh once the TV that allowed it left before the whole request failed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')],
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    let fail = (_error: unknown): void => undefined;
    clientMock.syncAllVodStreams.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const tv = new AbortController();
    await syncAllVodStreams(account, tv.signal, () => Promise.resolve());
    await vi.waitFor(() => expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(1));
    tv.abort();
    fail(new XtreamRequestError('too_large', 'big'));
    await vi.waitFor(() => expect(warn.mock.calls.some(call => call.includes('reason=request_failed'))).toBe(true));
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
    expect(cacheStore.get('x1|vod_all')!.timestamp).toBe(stale);
    warn.mockRestore();
  });

  it('stops a stale list\'s per-category refresh under way once the last TV that allowed it left', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')],
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    clientMock.syncAllVodStreams.mockRejectedValueOnce(new XtreamRequestError('too_large', 'big'));
    clientMock.getVodStreams.mockImplementation((_id: string, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    const first = new AbortController();
    const second = new AbortController();
    await syncAllVodStreams(account, first.signal, () => Promise.resolve());
    await syncAllVodStreams(account, second.signal, () => Promise.resolve());
    await vi.waitFor(() => expect(clientMock.getVodStreams).toHaveBeenCalled());
    const request = clientMock.getVodStreams.mock.calls[0][1] as AbortSignal;
    first.abort();
    await settle();
    expect(request.aborted).toBe(false);
    second.abort();
    expect(request.aborted).toBe(true);
    await vi.waitFor(() => expect(warn.mock.calls.some(call => call.includes('reason=request_failed'))).toBe(true));
    expect(cacheStore.get('x1|vod_all')!.timestamp).toBe(stale);
    warn.mockRestore();
  });

  it('serves a refreshed list the worker kept when its cache write was refused, without another download', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    cacheState.generation = 8;
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')], state: { complete: false, refreshAfter: stale },
    });
    const now = Date.now();
    cacheStore.set('x1|series_all', {
      key: 'x1|series_all', timestamp: now, data: [], state: { complete: true, refreshAfter: now + 60 * 60 * 1000, freshSince: now },
    });
    const stand: never[] = [];
    const adopt = vi.fn(async () => () => true);
    holdRecord(stand, { bytes: 10, write: async () => 'quota_exceeded', release: vi.fn(), adopt });
    clientMock.syncAllVodStreams.mockResolvedValue({ data: stand, count: 2, unchanged: false });
    const store = vi.mocked(setCachedCatalog).getMockImplementation()!;
    vi.mocked(setCachedCatalog).mockImplementation(async (key, data, ttl, state, refused) => {
      if (key !== 'x1|vod_all') return store(key, data, ttl, state);
      const held = heldRecord(data);
      if (held && refused) await refused(held, stale + 50);
      return null;
    });
    const refreshed = vi.fn<(key: string, changed?: boolean) => void>();
    const stop = onCatalogListRefreshed(refreshed);
    try {
      expect(await syncAllVodStreams(account)).toEqual({ store: 'catalog-cache', key: 'x1|vod_all', timestamp: stale });
      await vi.waitFor(() => expect(refreshed).toHaveBeenCalledWith('x1|vod_all'));
      expect(adopt).toHaveBeenCalledWith('x1|vod_all', stale + 50, expect.objectContaining({ complete: true }));
      expect(await syncAllVodStreams(account)).toEqual({ store: 'catalog-cache', key: 'x1|vod_all', timestamp: stale + 50 });
      expect(await getSearchCatalogExpiresAt('x1')).toBeGreaterThan(Date.now());
      await settle();
      expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      vi.mocked(setCachedCatalog).mockImplementation(store);
      info.mockRestore();
    }
  });

  it('tells no listener of a refresh whose refused write the worker could not keep', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')], state: { complete: false, refreshAfter: stale },
    });
    const stand: never[] = [];
    holdRecord(stand, { bytes: 10, write: async () => 'quota_exceeded', release: vi.fn(), adopt: async () => null });
    clientMock.syncAllVodStreams.mockResolvedValue({ data: stand, count: 2, unchanged: false });
    const store = vi.mocked(setCachedCatalog).getMockImplementation()!;
    vi.mocked(setCachedCatalog).mockImplementation(async (key, data, ttl, state, refused) => {
      if (key !== 'x1|vod_all') return store(key, data, ttl, state);
      const held = heldRecord(data);
      if (held && refused) await refused(held, stale + 50);
      return null;
    });
    const refreshed = vi.fn<(key: string, changed?: boolean) => void>();
    const stop = onCatalogListRefreshed(refreshed);
    try {
      await syncAllVodStreams(account);
      await vi.waitFor(() => expect(warn.mock.calls.some(call => call.includes('reason=not_stored'))).toBe(true));
      expect(refreshed).not.toHaveBeenCalled();
      expect(cacheStore.get('x1|vod_all')!.timestamp).toBe(stale);
    } finally {
      stop();
      vi.mocked(setCachedCatalog).mockImplementation(store);
      warn.mockRestore();
    }
  });

  it('drops the worker\'s kept list once it expires and refreshes the cached record it replaced', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    cacheState.generation = 11;
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')],
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    const kept = stale + 50;
    const stand: never[] = [];
    holdRecord(stand, { bytes: 10, write: async () => 'quota_exceeded', release: vi.fn(), adopt: async () => () => true });
    clientMock.syncAllVodStreams.mockResolvedValueOnce({ data: stand, count: 2, unchanged: false });
    const store = vi.mocked(setCachedCatalog).getMockImplementation()!;
    vi.mocked(setCachedCatalog).mockImplementation(async (key, data, ttl, state, refused) => {
      const record = heldRecord(data);
      if (key !== 'x1|vod_all' || !record) return store(key, data, ttl, state);
      if (refused) await refused(record, kept);
      return null;
    });
    const refreshed = vi.fn<(key: string, changed?: boolean) => void>();
    const stop = onCatalogListRefreshed(refreshed);
    const now = vi.spyOn(Date, 'now');
    const cached = { store: 'catalog-cache', key: 'x1|vod_all', timestamp: stale };
    try {
      expect(await syncAllVodStreams(account)).toEqual(cached);
      await vi.waitFor(() => expect(refreshed).toHaveBeenCalledWith('x1|vod_all'));
      expect(await syncAllVodStreams(account)).toEqual({ ...cached, timestamp: kept });
      now.mockReturnValue(Date.now() + CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS + 1);
      // Expired: the cached record serves again, and its refresh compares with it alone.
      clientMock.syncAllVodStreams.mockResolvedValueOnce({ data: null, count: 1, unchanged: true });
      expect(await syncAllVodStreams(account)).toEqual(cached);
      await vi.waitFor(() => expect(refreshed).toHaveBeenCalledWith('x1|vod_all', false));
      expect(clientMock.syncAllVodStreams.mock.calls[1][2]).toEqual(
        expect.objectContaining({ previous: { key: 'x1|vod_all', timestamp: stale } }));
      // Its categories, unchanged too, renew with it.
      expect(setCachedCatalogState).toHaveBeenCalledWith('x1|vod_all', stale, expect.anything(), expect.anything(),
        [expect.objectContaining({ key: 'x1|vod_categories', renewed: true })]);
      expect(await syncAllVodStreams(account)).toEqual(cached);
      await settle();
      expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
      stop();
      vi.mocked(setCachedCatalog).mockImplementation(store);
      info.mockRestore();
    }
  });

  it('runs a stale list\'s refresh again for a TV that returns while its cancelled per-category load still cleans up', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')],
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    clientMock.getVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
    clientMock.syncAllVodStreams.mockRejectedValue(new XtreamRequestError('too_large', 'big'));
    let exit = (): void => undefined;
    clientMock.getVodStreams.mockImplementationOnce((_id: string, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        exit = () => reject(new DOMException('Aborted', 'AbortError'));
      });
    })).mockImplementation(async () => [movie('21', '1')]);
    const away = new AbortController();
    await syncAllVodStreams(account, away.signal, () => Promise.resolve());
    await vi.waitFor(() => expect(clientMock.getVodStreams).toHaveBeenCalledTimes(1));
    away.abort();
    const back = new AbortController();
    await syncAllVodStreams(account, back.signal, () => Promise.resolve());
    exit();
    await vi.waitFor(() => expect(cacheStore.get('x1|vod_all')!.timestamp).toBeGreaterThan(stale));
    expect(clientMock.getVodStreams).toHaveBeenCalledTimes(2);
    back.abort();
    await settle();
    warn.mockRestore();
  });

  it('runs a stale list\'s per-category refresh once though its TV left and came back while the list was written', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')],
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    clientMock.getVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
    clientMock.syncAllVodStreams.mockRejectedValue(new XtreamRequestError('too_large', 'big'));
    clientMock.getVodStreams.mockResolvedValue([movie('21', '1')]);
    const store = vi.mocked(setCachedCatalog).getMockImplementation()!;
    let write = (): void => undefined;
    vi.mocked(setCachedCatalog).mockImplementation(async (key, data, ttl, state) => {
      if (key === 'x1|vod_all') await new Promise<void>(resolve => { write = resolve; });
      return store(key, data, ttl, state);
    });
    try {
      const away = new AbortController();
      await syncAllVodStreams(account, away.signal, () => Promise.resolve());
      await vi.waitFor(() => expect(setCachedCatalog).toHaveBeenCalledWith('x1|vod_all', expect.anything(), expect.anything(), expect.anything()));
      away.abort();
      const back = new AbortController();
      await syncAllVodStreams(account, back.signal, () => Promise.resolve());
      write();
      await vi.waitFor(() => expect(cacheStore.get('x1|vod_all')!.timestamp).toBeGreaterThan(stale));
      for (let i = 0; i < 20; i++) await settle();
      // A second run would find the list it just wrote unchanged and only renew it.
      expect(vi.mocked(setCachedCatalog).mock.calls.filter(([key]) => key === 'x1|vod_all')).toHaveLength(1);
      expect(setCachedCatalogState).not.toHaveBeenCalled();
      write();
      back.abort();
      await settle();
    } finally {
      vi.mocked(setCachedCatalog).mockImplementation(store);
      warn.mockRestore();
    }
  });

  it('keeps a stale list for the phone when its whole refresh fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all', timestamp: stale, data: [movie('20', '2')],
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    clientMock.syncAllVodStreams.mockRejectedValueOnce(new XtreamRequestError('too_large', 'big'));
    expect(await syncAllVodStreams(account, undefined, null)).toEqual({ store: 'catalog-cache', key: 'x1|vod_all', timestamp: stale });
    await vi.waitFor(() => expect(clientMock.syncAllVodStreams).toHaveBeenCalledTimes(1));
    await settle();
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
    expect(cacheStore.get('x1|vod_all')!.timestamp).toBe(stale);
    warn.mockRestore();
  });

  it('loads no category on the page for a caller that forbids it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clientMock.syncAllVodStreams.mockRejectedValue(new XtreamRequestError('too_large', 'big'));
    await expect(syncAllVodStreams(account, undefined, null)).rejects.toBeInstanceOf(WholeCatalogUnavailable);
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('loads per category only once the caller lets the page take the work', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clientMock.syncAllVodStreams.mockRejectedValue(new XtreamRequestError('too_large', 'big'));
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const synced = syncAllVodStreams(account, undefined, () => gate);
    await settle();
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
    open();
    expect((await synced)?.key).toBe('x1|vod_all');
    expect(clientMock.getVodStreams).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('tries the whole request again soon after a timeout', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clientMock.getAllVodStreams.mockRejectedValueOnce(new XtreamRequestError('timeout', 'slow'));
    await loadAllVodStreams(account);
    warn.mockRestore();
    const marker = cacheStore.get('x1|vod_all_whole')!;
    expect((marker.data as { retryAt: number }).retryAt)
      .toBeLessThanOrEqual(Date.now() + CONFIG.XTREAM.WHOLE_CATALOG_RETRY_MS);
    cacheStore.set('x1|vod_all_whole', { ...marker, data: { code: 'timeout', retryAt: Date.now() - 1 } });
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      ...cacheStore.get('x1|vod_all')!,
      timestamp: stale,
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    syncMovieRows([movie('20', '2'), movie('10', '1')]);
    await loadAllVodStreams(account);
    await vi.waitFor(() => expect(cacheStore.get('x1|vod_all')?.data).toEqual([movie('20', '2'), movie('10', '1')]));
    expect(clientMock.getAllVodStreams).toHaveBeenCalledOnce();
    expect(clientMock.syncAllVodStreams).toHaveBeenCalledOnce();
  });

  it('keeps newer categories and waits to reorder them when categories are stale', async () => {
    const stale = Date.now() - CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS - 1;
    cacheStore.set('x1|vod_all', {
      key: 'x1|vod_all',
      data: [movie('10', '1')],
      timestamp: stale,
      state: { complete: true, refreshAfter: stale, freshSince: stale },
    });
    clientMock.getVodCategories.mockRejectedValue(new XtreamRequestError('timeout', 'slow'));
    syncMovieRows([movie('10', '1'), movie('11', '1')]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await loadAllVodStreams(account);
    await vi.waitFor(() => expect(cacheStore.get('x1|vod_all')?.data).toHaveLength(2));
    warn.mockRestore();
    expect(clientMock.syncAllVodStreams.mock.calls[0][2]).toEqual({ keepUnknownCategories: true });
    const state = cacheStore.get('x1|vod_all')?.state as { complete: boolean; refreshAfter: number };
    expect(state.complete).toBe(false);
    expect(state.refreshAfter).toBeGreaterThan(Date.now() + CONFIG.XTREAM.CATALOG_RETRY_DELAY_MS);
    expect(state.refreshAfter).toBeLessThanOrEqual(Date.now() + CONFIG.XTREAM.WHOLE_CATALOG_RETRY_MS);
  });

  it('propagates cancellation without marking the panel for per-category loads', async () => {
    const controller = new AbortController();
    clientMock.getAllVodStreams.mockImplementation((_ids: string[], signal: AbortSignal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new XtreamRequestError('cancelled', 'cancelled')));
    }));
    const load = loadAllVodStreams(account, controller.signal);
    await settle();
    controller.abort();
    await expect(load).rejects.toMatchObject({ code: 'cancelled' });
    expect(cacheStore.has('x1|vod_all_whole')).toBe(false);
    expect(clientMock.getVodStreams).not.toHaveBeenCalled();
    // As before the categories waited for the catalog: a later load needs them again.
    expect(cacheStore.get('x1|vod_categories')?.data).toHaveLength(2);
  });

  it('loads series in one request too', async () => {
    clientMock.getSeriesCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
    clientMock.getAllSeries.mockResolvedValue([{ accountId: 'x1', seriesId: 's1', categoryId: '1' }]);
    expect(await loadAllSeries(account)).toEqual([{ accountId: 'x1', seriesId: 's1', categoryId: '1' }]);
    expect(clientMock.getSeries).not.toHaveBeenCalled();
    const writes = vi.mocked(setCachedCatalog).mock.calls;
    expect(writes.map(([key]) => key)).toEqual(['x1|series_all']);
    expect(writes[0][5]?.companion).toMatchObject({ key: 'x1|series_categories', settled: 'written' });
  });
});
