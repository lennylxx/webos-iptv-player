// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import type { Channel, EpgSource, ParsedEpg } from '../types';
import { CONFIG } from '../config';
import {
  cacheRecordRef,
  catalogCacheGeneration,
  clearAllCachedData,
  clearCachedCatalog,
  clearCachedEpg,
  clearCachedPlaylist,
  clearCachedStreamMimes,
  clearCachedChannelHealth,
  discardBrokenCatalog,
  flushCacheWrites,
  getCacheUsage,
  getCachedCatalog,
  getCachedCatalogMetadata,
  getCachedEpg,
  getCachedPlaylist,
  openCachedPlaylist,
  getCachedStreamMime,
  getCachedChannelHealth,
  getCachedSubtitle,
  onPlaylistCacheWritten,
  reserveSearchIndex,
  settleSearchIndex,
  playlistCacheToken,
  scheduleCachedPlaylist,
  setCachedCatalog,
  setCachedCatalogState,
  setCachedEpg,
  setCachedPlaylist,
  setCachedStreamMime,
  setCachedChannelHealth,
  setCachedSubtitle,
  STANDARD_QUOTA_SHARE,
  type CatalogCompanion,
  type CachedEpgFilter,
} from './idb-cache';
import {
  CACHE_META_STORE,
  CATALOG_STORE,
  CHANNEL_HEALTH_STORE,
  openPersistenceDb,
  requestResult,
  SEARCH_INDEX_STORE,
  STREAM_MIME_STORE,
  SUBTITLE_STORE,
  transactionDone,
  USER_DATA_STORES,
  USER_META_STORE,
} from './idb-database';
import { cachedNameDocuments } from '../workers/search-cache-documents';
import { buildSourceIndex, parseSourceIndex, PLAYLIST_FIELD, sourceIndexKey, sourceIndexValue } from '../workers/search-source-index';
import { IdbSearchCacheReader } from '../workers/search-cache-reader';
import { holdBatches, holdValue, measureHeldValue, releaseHeldValue, writeHeldValue } from '../workers/held-values';
import { holdRecord, type HeldWriteRequest, type HeldWriteResult } from './held-records';
import { serializedBytes } from '../utils/serialized-bytes';
import { CATALOG_CHUNK_SIZE } from './catalog-chunks';
import { CACHE_FORMAT, cacheEntryMetaId } from './idb-schema';
import { isPackedEpg, packEpg, packEpgFilter, unpackEpgSliced } from './epg-cache-codec';
import { PLAYLIST_CHUNK_SIZE, PLAYLIST_FIRST_CHUNK_SIZE, playlistChunkKey } from './playlist-chunks';
import { LiveChannel, plainChannel } from './live-channel-block';

const channel = (id: string): Channel => ({
  id,
  name: 'Alpha',
  logo: '',
  group: '',
  url: 'http://host/a',
  extras: null,
  playlistIds: ['p1'],
  catchup: '',
  catchupSource: '',
  catchupDays: 0,
});

// The webkitTemporaryStorage quota measured on the webOS 4 emulator.
const EMULATOR_QUOTA = 8_547_530;
const quotaForBudget = (bytes: number): number => Math.ceil(bytes / STANDARD_QUOTA_SHARE);
const STANDARD_QUOTA = quotaForBudget(384 * 1024 * 1024);
type QuotaQuery = (success: (usage: number, quota: number) => void, error: () => void) => void;

function stubNavigator(name: 'storage' | 'webkitTemporaryStorage', value: unknown): void {
  Object.defineProperty(navigator, name, { configurable: true, value });
}

function usePrefixedQuota(query: QuotaQuery): void {
  stubNavigator('storage', undefined);
  stubNavigator('webkitTemporaryStorage', { queryUsageAndQuota: query });
}

// Runs past the minute the previous estimate stays cached for.
async function withQuota<T>(quota: number, usage: number, run: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(navigator, 'storage');
  stubNavigator('storage', { estimate: async () => ({ usage, quota }) });
  const later = Date.now() + 60 * 1000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
  try {
    return await run();
  } finally {
    clock.mockRestore();
    if (previous) Object.defineProperty(navigator, 'storage', previous);
  }
}

describe('idb-cache', () => {
  beforeEach(async () => {
    localStorage.clear();
    // Keeps the 384 MiB budget the tests below were written against.
    stubNavigator('storage', { estimate: async () => ({ usage: 0, quota: STANDARD_QUOTA }) });
    await clearAllCachedData();
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, 'storage');
    delete (navigator as Navigator & { webkitTemporaryStorage?: unknown }).webkitTemporaryStorage;
  });

  describe('storage quota', () => {
    const MiB = 1024 * 1024;
    const bigChannel = (bytes: number): Channel => ({ ...channel('ch1'), name: 'x'.repeat(bytes) });

    it('keeps data past half the standard quota and prunes above 70%', async () => {
      await withQuota(100_000, 0, async () => {
        await setCachedSubtitle('s1', 'x'.repeat(40_000));
        await setCachedCatalog('x1|vod_categories', ['x'.repeat(20_000)]);
        expect(await getCachedSubtitle('s1')).not.toBeNull();
        expect((await getCacheUsage()).budgetBytes).toBe(70_000);

        await setCachedCatalog('x1|series_categories', ['x'.repeat(15_000)]);
        expect(await getCachedSubtitle('s1')).toBeNull();
        expect(await getCachedCatalog('x1|vod_categories')).not.toBeNull();
      });
    });

    it.each([
      { usage: 55_000, pruned: false },
      { usage: 65_000, pruned: true },
    ])('checks the 80% origin limit below the cache budget (used: $usage)', async ({ usage, pruned }) => {
      const subtitle = 'x'.repeat(40_000);
      await setCachedSubtitle('s1', subtitle);
      await withQuota(100_000, usage, async () => {
        await setCachedCatalog('x1|vod_categories', ['x'.repeat(20_000)]);

        expect(await getCachedSubtitle('s1')).toBe(pruned ? null : subtitle);
        expect(await getCachedCatalog('x1|vod_categories')).not.toBeNull();
      });
    });

    it('takes only the quota from webkitTemporaryStorage', async () => {
      usePrefixedQuota((success) => success(1234, EMULATOR_QUOTA));

      expect(await getCacheUsage()).toMatchObject({
        quotaBytes: EMULATOR_QUOTA,
        budgetBytes: Math.floor(EMULATOR_QUOTA * 0.25),
        originUsageBytes: null,
      });
    });

    it('reports no budget when no quota is reported', async () => {
      usePrefixedQuota((_success, error) => error());
      expect((await getCacheUsage()).budgetBytes).toBeNull();

      stubNavigator('webkitTemporaryStorage', undefined);
      expect((await getCacheUsage()).budgetBytes).toBeNull();
    });

    it('stops asking a prefixed API that never answers', async () => {
      const query = vi.fn<QuotaQuery>();
      usePrefixedQuota(query);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = getCacheUsage();
        await vi.advanceTimersByTimeAsync(1000);
        expect((await pending).budgetBytes).toBeNull();
      } finally {
        vi.useRealTimers();
      }
      expect(warn.mock.calls.map(call => call.join(' '))).toContainEqual(
        expect.stringContaining('event=persistence.cache.quota.unavailable reason=timeout'),
      );
      warn.mockRestore();

      await getCacheUsage();
      expect(query).toHaveBeenCalledTimes(1);
    });

    it('shares one pending prefixed query between callers', async () => {
      const query = vi.fn<QuotaQuery>();
      usePrefixedQuota(query);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = Promise.all([getCacheUsage(), getCacheUsage()]);
        await vi.advanceTimersByTimeAsync(1000);
        await pending;
      } finally {
        vi.useRealTimers();
      }
      expect(query).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('trusts a prefixed API again once its late answer arrives', async () => {
      const answers: Array<(usage: number, quota: number) => void> = [];
      const query = vi.fn<QuotaQuery>((success) => { answers.push(success); });
      usePrefixedQuota(query);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = getCacheUsage();
        await vi.advanceTimersByTimeAsync(1000);
        await pending;
      } finally {
        vi.useRealTimers();
        warn.mockRestore();
      }

      answers[0](0, EMULATOR_QUOTA);
      expect((await getCacheUsage()).quotaBytes).toBe(EMULATOR_QUOTA);
      expect(query).toHaveBeenCalledTimes(1);
    });

    it('prunes nothing for a budget no quota grounds', async () => {
      stubNavigator('storage', undefined);
      await setCachedSubtitle('subdl:1', 'x'.repeat(2 * MiB));
      await setCachedPlaylist([bigChannel(3 * MiB)]);

      expect(await getCachedPlaylist(null)).not.toBeNull();
      expect(await getCachedSubtitle('subdl:1')).not.toBeNull();
    });

    it('never evicts the playlist to fit the budget', async () => {
      // A 2 MiB budget.
      usePrefixedQuota((success) => success(0, 8 * MiB));
      await setCachedPlaylist([bigChannel(1.5 * MiB)]);
      await setCachedSubtitle('subdl:1', 'x'.repeat(MiB / 2));
      await setCachedCatalog('x1|vod_categories', ['x'.repeat(MiB / 2)]);

      expect(await getCachedPlaylist(null)).not.toBeNull();
      expect(await getCachedSubtitle('subdl:1')).toBeNull();
      expect(await getCachedCatalog('x1|vod_categories')).not.toBeNull();
    });

    it('prunes only the overrun from a budget of a few MiB', async () => {
      // A 2 MiB budget.
      usePrefixedQuota((success) => success(0, 8 * MiB));
      await setCachedPlaylist([bigChannel(MiB)]);
      await setCachedEpg('http://host/epg', { channels: {}, programmes: {} });
      await setCachedCatalog('x1|vod_categories', ['x'.repeat(0.4 * MiB)]);
      // The older catalog is the one pruned, so the clock must move on.
      await new Promise(resolve => setTimeout(resolve, 2));
      await setCachedCatalog('x1|series_categories', ['x'.repeat(0.4 * MiB)]);
      await setCachedSubtitle('subdl:1', 'x'.repeat(0.3 * MiB));

      expect(await getCachedCatalog('x1|vod_categories')).toBeNull();
      expect(await getCachedCatalog('x1|series_categories')).not.toBeNull();
      expect(await getCachedEpg('http://host/epg')).not.toBeNull();
    });

    it('makes room for a page copy that grew after the worker measured it', async () => {
      // A 2 MiB budget.
      usePrefixedQuota((success) => success(0, 8 * MiB));
      await setCachedSubtitle('subdl:1', 'x'.repeat(MiB / 2));
      const channels = [channel('ch1')];
      holdRecord(channels, {
        bytes: serializedBytes(channels),
        write: () => Promise.resolve('missing'),
        release: () => undefined,
      });
      Object.assign(channels[0], { name: 'x'.repeat(1.6 * MiB) });

      await setCachedPlaylist(channels);

      expect(await getCachedPlaylist(null)).not.toBeNull();
      expect(await getCachedSubtitle('subdl:1')).toBeNull();
    });

    it('stretches the budget over a playlist larger than it', async () => {
      usePrefixedQuota((success) => success(0, 8 * MiB));
      await setCachedPlaylist([bigChannel(3 * MiB)]);

      const usage = await getCacheUsage();
      expect(usage.budgetBytes).toBe(usage.categories.playlist.bytes);
    });

    it('limits a search index only by the engine when no quota is known', async () => {
      stubNavigator('storage', undefined);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1);
      await setCachedCatalog('x1|vod_all', ['x1|vod_all'], null);
      clock.mockRestore();
      await setCachedPlaylist([bigChannel(5 * MiB)]);

      expect(await reserveSearchIndex({
        key: 'catalog-cache|x1|vod_all|1|v1',
        prefix: 'catalog-cache|x1|vod_all|',
        bytes: MiB,
      })).not.toBeNull();
    });

    it('stores a record the budget cannot hold without flushing the rest', async () => {
      usePrefixedQuota((success) => success(0, 8 * MiB));
      await setCachedSubtitle('subdl:1', 'kept');
      await setCachedCatalog('x1|vod_all', ['x'.repeat(3 * MiB)]);

      expect(await getCachedSubtitle('subdl:1')).toBe('kept');
      expect(await getCachedCatalog('x1|vod_all')).not.toBeNull();
    });
  });

  it('uses the next schema version after the published v3 database', async () => {
    const db = await openPersistenceDb();
    expect(db?.version).toBe(8);
    expect(db?.objectStoreNames.contains(STREAM_MIME_STORE)).toBe(true);
    expect(db?.objectStoreNames.contains('search-index-cache')).toBe(true);
  });

  it('stores channel health records separately and accounts for them', async () => {
    await setCachedChannelHealth({
      ch1: { status: 'healthy' },
      ch2: { status: 'suspect' },
    });
    await setCachedChannelHealth({ ch1: { status: 'unavailable' } });

    expect(await getCachedChannelHealth()).toEqual({
      ch1: { status: 'unavailable' },
      ch2: { status: 'suspect' },
    });
    expect((await getCacheUsage()).categories.health.entries).toBe(2);

    await clearCachedChannelHealth();
    expect(await getCachedChannelHealth()).toEqual({});
    expect((await getCacheUsage()).categories.health.entries).toBe(0);
  });

  it('treats a channel health cache read failure as an empty cache', async () => {
    const transaction = IDBDatabase.prototype.transaction;
    const transactionSpy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase,
      storeNames: string | Iterable<string>,
      mode?: IDBTransactionMode,
      options?: IDBTransactionOptions,
    ) {
      if (storeNames === CHANNEL_HEALTH_STORE) throw new Error('read failed');
      return transaction.call(this, storeNames, mode, options);
    });

    try {
      expect(await getCachedChannelHealth()).toEqual({});
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('round-trips a cached subtitle', async () => {
    await setCachedSubtitle('subdl:1', 'WEBVTT\n\nhi');
    expect(await getCachedSubtitle('subdl:1')).toContain('hi');
    expect(await getCachedSubtitle('missing')).toBeNull();
  });

  it('stores stream MIME probes in their cache store and expires them', async () => {
    await setCachedStreamMime('http://host/live', 'video/mp2t');
    expect(await getCachedStreamMime('http://host/live')).toBe('video/mp2t');
    expect((await getCacheUsage()).categories.catalog.entries).toBe(1);

    const db = await openPersistenceDb();
    expect(db).not.toBeNull();
    const readTx = db!.transaction(STREAM_MIME_STORE, 'readonly');
    const record = await requestResult(
      readTx.objectStore(STREAM_MIME_STORE).get('http://host/live'),
    );
    const writeTx = db!.transaction(STREAM_MIME_STORE, 'readwrite');
    writeTx.objectStore(STREAM_MIME_STORE).put({ ...record, expiresAt: Date.now() - 1 });
    await transactionDone(writeTx);

    expect(await getCachedStreamMime('http://host/live')).toBeNull();
    expect((await getCacheUsage()).categories.catalog.entries).toBe(0);
  });

  it('clears stream MIME records without clearing catalog records', async () => {
    await setCachedCatalog('x1|vod_categories', ['a']);
    await setCachedStreamMime('http://host/live', 'video/mp2t');

    await clearCachedStreamMimes();

    expect(await getCachedStreamMime('http://host/live')).toBeNull();
    expect(await getCachedCatalog('x1|vod_categories')).not.toBeNull();
    expect((await getCacheUsage()).categories.catalog.entries).toBe(1);
  });

  it('clears catalog records without clearing stream MIME records', async () => {
    await setCachedCatalog('x1|vod_categories', ['a']);
    await setCachedStreamMime('http://host/live', 'video/mp2t');

    await clearCachedCatalog();

    expect(await getCachedCatalog('x1|vod_categories')).toBeNull();
    expect(await getCachedStreamMime('http://host/live')).toBe('video/mp2t');
  });

  it.each([undefined, CACHE_FORMAT.catalog - 1])('rejects catalog format %s before and after rebuilding', async format => {
    const key = 'x1|vod_all';
    const category = cacheEntryMetaId(CATALOG_STORE, key);
    const db = (await openPersistenceDb())!;
    const tx = db.transaction([CATALOG_STORE, CACHE_META_STORE], 'readwrite');
    tx.objectStore(CATALOG_STORE).put({ key, format, timestamp: 1, data: ['old'] });
    tx.objectStore(CACHE_META_STORE).put({ category, format, key, timestamp: 1, store: CATALOG_STORE });
    await transactionDone(tx);

    const worker = new IdbSearchCacheReader(indexedDB);
    expect(await worker.read({ store: CATALOG_STORE, key }, 1200)).toBeNull();
    expect(await worker.read({ store: CACHE_META_STORE, key: category }, 1200)).toBeNull();
    expect(await getCachedCatalogMetadata(key)).toBeNull();
    expect(await getCachedCatalog(key)).toBeNull();
    expect((await getCacheUsage()).categories.catalog).toEqual({ bytes: 0, entries: 0 });
    expect(await requestResult(db.transaction(CATALOG_STORE).objectStore(CATALOG_STORE).count())).toBe(0);
  });

  it('advances the catalog generation on every catalog clear', async () => {
    const before = catalogCacheGeneration();
    await clearCachedCatalog();
    expect(catalogCacheGeneration()).toBe(before + 1);
    await clearAllCachedData();
    expect(catalogCacheGeneration()).toBe(before + 2);
  });

  it.each(['read', 'rebuild'])('refuses a cache write on metadata %s failure and retries on the next call', async step => {
    const failure = new Error('storage unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const transaction = IDBDatabase.prototype.transaction;
    let failed = false;
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>
    ) {
      const [stores] = args;
      if (!failed && (step === 'read' ? stores === CACHE_META_STORE
        : stores === CATALOG_STORE || (Array.isArray(stores) && stores.includes(CATALOG_STORE)))) {
        failed = true;
        throw failure;
      }
      return transaction.apply(this, args);
    });
    try {
      await expect(setCachedCatalog('x1|vod_all', ['old'])).resolves.toBeNull();
      expect(warn).toHaveBeenCalledWith(
        '[CacheStorage]', 'Cache accounting rebuild failed', 'event=persistence.cache.accounting.rebuild.failed',
        'operation=rebuild', failure,
      );
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
    expect(await setCachedCatalog('x1|vod_all', ['new'])).not.toBeNull();
    expect((await getCachedCatalog('x1|vod_all'))?.data).toEqual(['new']);
    expect((await getCacheUsage()).total.entries).toBe(1);
  });

  it('invalidates outdated sources before rebuilding an outdated accounting index', async () => {
    await setCachedPlaylist([channel('ch1')], []);
    await flushCacheWrites();
    await setCachedEpg('http://host/e', { channels: {}, programmes: {} });
    await setCachedCatalog('x1|vod_all', ['current']);
    const db = (await openPersistenceDb())!;
    const tx = db.transaction(CACHE_META_STORE, 'readwrite');
    tx.objectStore(CACHE_META_STORE).put({
      category: 'entry-index', version: 0, formats: { ...CACHE_FORMAT, epg: 0, playlist: 0 },
    });
    await transactionDone(tx);
    vi.resetModules();
    const fresh = await import('./idb-cache');
    expect((await fresh.getCacheUsage()).total.entries).toBe(1);
    expect((await fresh.getCachedCatalog('x1|vod_all'))?.data).toEqual(['current']);
    for (const store of ['playlist-cache', 'epg-cache']) {
      expect(await requestResult(db.transaction(store).objectStore(store).count())).toBe(0);
    }
  });

  it.each(['entry-index', 'all'])('removes only obsolete playlist and guide records when rebuilding after losing %s', async lost => {
    const url = 'http://host/current';
    await setCachedPlaylist([channel('ch1')], [], 1000, null);
    await setCachedEpg(url, { channels: {}, programmes: {} }, null, 1000, null);
    await flushCacheWrites();
    const before = await getCacheUsage();
    const db = (await openPersistenceDb())!;
    const read = db.transaction(['playlist-cache', 'epg-cache']);
    const [head, guide] = await Promise.all([
      requestResult(read.objectStore('playlist-cache').get('combined-v6')),
      requestResult(read.objectStore('epg-cache').get(url)),
    ]);
    const tx = db.transaction(['playlist-cache', 'epg-cache', CACHE_META_STORE], 'readwrite');
    tx.objectStore('playlist-cache').put({ ...head, key: 'combined-v5' });
    tx.objectStore('playlist-cache').put({
      key: playlistChunkKey('combined-v5', 0), channels: [channel('ch2')], timestamp: 1000,
    });
    tx.objectStore('epg-cache').put({
      ...guide, url: 'http://host/old', data: { ...guide.data, format: 'epg-packed-v2' },
    });
    const meta = tx.objectStore(CACHE_META_STORE);
    if (lost === 'all') meta.clear();
    else meta.delete('entry-index');
    await transactionDone(tx);

    vi.resetModules();
    const fresh = await import('./idb-cache');
    const usage = await fresh.getCacheUsage();
    expect(usage.categories.playlist).toEqual(before.categories.playlist);
    expect(usage.categories.epg).toEqual(before.categories.epg);
    expect(await requestResult(db.transaction('playlist-cache').objectStore('playlist-cache').getAllKeys()))
      .toEqual(['combined-v6', playlistChunkKey('combined-v6', 0)]);
    expect(await requestResult(db.transaction('epg-cache').objectStore('epg-cache').getAllKeys())).toEqual([url]);
    expect((await fresh.getCachedPlaylist(null))?.channels).toEqual([channel('ch1')]);
    expect(await fresh.getCachedEpg(url)).toMatchObject({ timestamp: 1000 });
  });

  it('counts a split catalog once after rebuilding metadata and evicts all its parts', async () => {
    const key = 'x1|vod_all';
    await setCachedCatalog(key, Array.from({ length: CATALOG_CHUNK_SIZE + 1 }, (_, id) => ({ id })));
    const bytes = (await getCacheUsage()).categories.catalog.bytes;
    const db = (await openPersistenceDb())!;
    const tx = db.transaction(CACHE_META_STORE, 'readwrite');
    tx.objectStore(CACHE_META_STORE).clear();
    await transactionDone(tx);
    vi.resetModules();
    const fresh = await import('./idb-cache');
    const usage = (await fresh.getCacheUsage()).categories.catalog;
    expect(usage.entries).toBe(1);
    expect(Math.abs(usage.bytes - bytes)).toBeLessThan(bytes * 0.01);
    await withQuota(8192, 0, () => fresh.setCachedCatalog('x1|vod_categories', ['a']));
    const keys = await requestResult(db.transaction(CATALOG_STORE).objectStore(CATALOG_STORE).getAllKeys());
    expect(keys).toEqual(['x1|vod_categories']);
  });

  it('includes stream MIME records in the shared cache eviction pass', async () => {
    await setCachedStreamMime('http://host/live', 'video/mp2t');
    await withQuota(100, 0, async () => {
      await setCachedCatalog('x1|vod_categories', ['a']);
    });

    expect(await getCachedStreamMime('http://host/live')).toBeNull();
    expect(await getCachedCatalog('x1|vod_categories')).not.toBeNull();

    // The clock moved back past the tiny quota's estimate, which expires.
    await setCachedSubtitle('subdl:1', 'a');
    expect(await getCachedCatalog('x1|vod_categories')).not.toBeNull();
  });

  it('drops records missing accounting fields instead of rewriting them on read', async () => {
    await setCachedSubtitle('sub1', 'WEBVTT');
    const db = (await openPersistenceDb())!;
    const tx = db.transaction(SUBTITLE_STORE, 'readwrite');
    tx.objectStore(SUBTITLE_STORE).put({ key: 'sub1', timestamp: Date.now(), text: 'old' });
    await transactionDone(tx);
    expect(await getCachedSubtitle('sub1')).toBeNull();
    await flushCacheWrites();
    expect(await requestResult(db.transaction(SUBTITLE_STORE).objectStore(SUBTITLE_STORE).count())).toBe(0);
    expect((await getCacheUsage()).categories.subtitle).toEqual({ entries: 0, bytes: 0 });
  });

  it('removes an expired subtitle instead of serving it', async () => {
    await setCachedSubtitle('subdl:expired', 'WEBVTT\n\nold');
    const db = await openPersistenceDb();
    expect(db).not.toBeNull();
    const readTx = db!.transaction(SUBTITLE_STORE, 'readonly');
    const record = await requestResult(readTx.objectStore(SUBTITLE_STORE).get('subdl:expired'));
    const writeTx = db!.transaction(SUBTITLE_STORE, 'readwrite');
    writeTx.objectStore(SUBTITLE_STORE).put({
      ...record,
      expiresAt: Date.now() - 1,
    });
    await transactionDone(writeTx);

    expect(await getCachedSubtitle('subdl:expired')).toBeNull();
    expect((await getCacheUsage()).categories.subtitle.entries).toBe(0);
  });

  it('clears every cache when resetting the app', async () => {
    await setCachedEpg('http://host/epg', { channels: {}, programmes: {} });
    await setCachedCatalog('x1|categories', ['a']);
    await setCachedSubtitle('subdl:2', 'WEBVTT\n\nhi');
    await setCachedChannelHealth({ ch1: { status: 'healthy' } });

    await clearAllCachedData();

    expect(await getCachedEpg('http://host/epg')).toBeNull();
    expect(await getCachedCatalog('x1|categories')).toBeNull();
    expect(await getCachedSubtitle('subdl:2')).toBeNull();
    expect(await getCachedChannelHealth()).toEqual({});
  });

  it('stores parsed playlists outside localStorage', async () => {
    const channels = [channel('ch1')];
    const sources = [{ url: 'http://host/epg', playlistIds: ['p1'], kind: 'm3u' as const }];

    expect(await setCachedPlaylist(channels, sources)).toBe(true);

    expect(await getCachedPlaylist()).toEqual({
      channels,
      epgSources: sources,
      timestamp: expect.any(Number),
    });
    expect(localStorage.getItem('iptv_cached_playlist')).toBeNull();
  });

  describe('chunked playlist', () => {
    const many = (count: number): Channel[] =>
      Array.from({ length: count }, (_, i) => channel(`ch${String(i)}`));

    async function playlistKeys(): Promise<string[]> {
      const db = await openPersistenceDb();
      const tx = db!.transaction('playlist-cache', 'readonly');
      return (await requestResult(tx.objectStore('playlist-cache').getAllKeys())).map(String);
    }

    async function playlistRecord(key: string): Promise<Record<string, unknown> | undefined> {
      const db = await openPersistenceDb();
      const tx = db!.transaction('playlist-cache', 'readonly');
      return await requestResult(tx.objectStore('playlist-cache').get(key)) as
        Record<string, unknown> | undefined;
    }

    async function editPlaylistStore(edit: (store: IDBObjectStore) => void): Promise<void> {
      const db = await openPersistenceDb();
      const tx = db!.transaction('playlist-cache', 'readwrite');
      edit(tx.objectStore('playlist-cache'));
      await transactionDone(tx);
    }

    it('keeps legacy v6 M3U sources but rejects unverified Xtream rows before reading chunks', async () => {
      const rows = [{ ...channel('ch1'), url: 'http://edge/a', catchupStreamId: '101', playlistIds: ['x'] }];
      scheduleCachedPlaylist(rows, [], 1000, null, playlistCacheToken(), ['x']);
      await flushCacheWrites();
      const head = (await playlistRecord('combined-v6'))!;
      const data = { ...head.data as Record<string, unknown> };
      delete data.liveIds;
      await editPlaylistStore(store => store.put({ ...head, data }));
      expect(await openCachedPlaylist(null, 'x')).toBeNull();
      expect((await openCachedPlaylist(null))?.timestamp).toBe(1000);
      expect((await openCachedPlaylist(null, 'other'))?.sourceIds).toEqual(['x']);

      scheduleCachedPlaylist(rows, [], 2000, null, playlistCacheToken(), ['x']);
      await flushCacheWrites();
      expect((await openCachedPlaylist(null, 'x'))?.timestamp).toBe(2000);
    });

    it('stores a large playlist as chunks and reads them back a chunk at a time', async () => {
      const channels = many(PLAYLIST_FIRST_CHUNK_SIZE + PLAYLIST_CHUNK_SIZE + 5);
      await setCachedPlaylist(channels, [], 1000, null);

      expect(await playlistKeys()).toEqual([
        'combined-v6',
        playlistChunkKey('combined-v6', 0),
        playlistChunkKey('combined-v6', 1),
        playlistChunkKey('combined-v6', 2),
      ]);
      expect((await playlistRecord('combined-v6'))?.data).not.toHaveProperty('channels');
      const cached = await openCachedPlaylist(null);
      expect(cached?.channelCount).toBe(channels.length);
      const sizes: number[] = [];
      const read = await cached!.readChannels((chunk) => { sizes.push(chunk.length); });
      expect(sizes).toEqual([PLAYLIST_FIRST_CHUNK_SIZE, PLAYLIST_CHUNK_SIZE, 5]);
      expect(read).toEqual(channels);
      expect(new Set(read!.map(ch => ch.playlistIds)).size).toBe(1);
      expect(cacheRecordRef(read!)).toEqual({ store: 'playlist-cache', key: 'combined-v6', timestamp: 1000 });
    });

    it('packs later live blocks without losing archive data, source order or unusual channels', async () => {
      const channels = many(PLAYLIST_FIRST_CHUNK_SIZE + PLAYLIST_CHUNK_SIZE);
      const offset = PLAYLIST_FIRST_CHUNK_SIZE;
      const archived = channels[offset];
      archived.catchup = 'xtream';
      archived.catchupSource = 'http://host/archive';
      archived.catchupDays = 7;
      archived.catchupStreamId = 's1';
      archived.catchupAccountId = 'p1';
      archived.catchupTimeZone = 'z1';
      channels[0] = { ...archived, catchupAccountId: 'p2', playlistIds: ['p1', 'p2'], catchupTimeZone: 'z2' };
      channels[1] = { ...archived, catchupStreamId: 's3', catchupSource: 'http://host/other' };
      channels[offset + 1].catchupStreamId = 's2';
      channels[offset + 2].httpHeaders = { h1: 'v1' };
      channels[offset + 3].playlistIds = ['p1', 'p2'];
      channels[offset + 4].sourceGroups = ['g1', 'g2'];
      channels[offset + 5].sourceName = 'Before';
      await setCachedPlaylist(channels, [], 1000, null);
      const first = await playlistRecord(playlistChunkKey('combined-v6', 0));
      expect(Array.isArray(first?.channels)).toBe(true);
      const later = await playlistRecord(playlistChunkKey('combined-v6', 1));
      expect(serializedBytes(later)).toBeLessThan(serializedBytes(channels.slice(offset)) / 2);
      const restored = (await getCachedPlaylist(null))!.channels;
      expect(restored).toStrictEqual(channels);
      expect(restored[offset].playlistIds).toBe(restored[offset + 1].playlistIds);
      expect(restored[offset].playlistIds).not.toBe(restored[offset + 3].playlistIds);
      const reader = new IdbSearchCacheReader(indexedDB);
      expect((await reader.read({ store: 'playlist-cache', key: 'combined-v6' }, 5000))?.data)
        .toMatchObject({ channels });
      await setCachedPlaylist(channels, [], 2000, null);
      expect((await playlistRecord('combined-v6'))?.timestamp).toBe(1000);
      channels[offset].catchupDays++;
      await setCachedPlaylist(channels, [], 3000, null);
      expect((await playlistRecord('combined-v6'))?.timestamp).toBe(3000);
    });

    it('keeps a compact cached list usable for page writes and unchanged refreshes', async () => {
      const rows = many(PLAYLIST_FIRST_CHUNK_SIZE + PLAYLIST_CHUNK_SIZE);
      rows[PLAYLIST_FIRST_CHUNK_SIZE + 1].httpHeaders = { h1: 'v1' };
      const save = async (list: Channel[], timestamp: number) => {
        scheduleCachedPlaylist(list, [], timestamp, null, playlistCacheToken(), ['p1']);
        await flushCacheWrites();
      };
      await save(rows, 1000);
      const read = (await getCachedPlaylist(null))!.channels;
      expect(read[0]).not.toBeInstanceOf(LiveChannel);
      expect(read[PLAYLIST_FIRST_CHUNK_SIZE]).toBeInstanceOf(LiveChannel);
      expect(read.map(plainChannel)).toStrictEqual(rows);
      await save(read, 2000);
      expect((await playlistRecord('combined-v6'))?.timestamp).toBe(1000);
      read[PLAYLIST_FIRST_CHUNK_SIZE].name = 'Bravo';
      await save(read, 3000);
      const again = (await getCachedPlaylist(null))!.channels;
      expect(again[PLAYLIST_FIRST_CHUNK_SIZE].name).toBe('Bravo');
      expect(again[PLAYLIST_FIRST_CHUNK_SIZE + 1].httpHeaders).toEqual({ h1: 'v1' });
    });

    it('rejects a plain chunk with missing source ids before publishing its channels', async () => {
      await setCachedPlaylist(many(2), [], 1000, null);
      const chunk = (await playlistRecord(playlistChunkKey('combined-v6', 0)))!;
      delete (chunk.channels as Partial<Channel>[])[1].playlistIds;
      await editPlaylistStore(store => store.put(chunk));
      const publish = vi.fn();
      const cached = await openCachedPlaylist(null);
      expect(await cached!.readChannels(publish)).toBeNull();
      expect(publish).not.toHaveBeenCalled();
      const reader = new IdbSearchCacheReader(indexedDB);
      expect(await reader.read({ store: 'playlist-cache', key: 'combined-v6' }, 5000)).toBeNull();
    });

    it('rejects a truncated packed channel in the page and worker instead of returning a partial list', async () => {
      await setCachedPlaylist(many(PLAYLIST_FIRST_CHUNK_SIZE + PLAYLIST_CHUNK_SIZE), [], 1000, null);
      const chunk = (await playlistRecord(playlistChunkKey('combined-v6', 1)))!;
      const block = chunk.channels as { flat: unknown[] };
      block.flat.pop();
      await editPlaylistStore(store => store.put(chunk));
      const reader = new IdbSearchCacheReader(indexedDB);
      expect(await reader.read({ store: 'playlist-cache', key: 'combined-v6' }, 5000)).toBeNull();
      expect(await getCachedPlaylist(null)).toBeNull();
    });

    it('evicts playlists cached under older keys after a write, once a launch', async () => {
      await editPlaylistStore((store) => {
        store.put({ key: 'combined-v4', timestamp: 1, data: { chunkCount: 1, channelCount: 1 }, expiresAt: null });
        store.put({ key: playlistChunkKey('combined-v4', 0), data: [channel('old')] });
        store.put({ key: playlistChunkKey('combined-v3', 0), data: [channel('older')] });
      });

      await setCachedPlaylist(many(3), [], 1000, null);
      await flushCacheWrites();
      expect(await playlistKeys()).toEqual(['combined-v6', playlistChunkKey('combined-v6', 0)]);

      // Later saves in the same launch do not scan the store again.
      await editPlaylistStore(store => store.put({ key: 'combined-v3', timestamp: 1, data: {} }));
      await setCachedPlaylist(many(3), [], 2000, null);
      await flushCacheWrites();
      expect(await playlistKeys()).toContain('combined-v3');
    });

    it('counts a playlist cached under an older key as a miss', async () => {
      await editPlaylistStore((store) => {
        store.put({ key: 'combined-v4', timestamp: 1, data: { chunkCount: 1, channelCount: 1 }, expiresAt: null });
        store.put({ key: playlistChunkKey('combined-v4', 0), data: [channel('old')] });
      });

      expect(await openCachedPlaylist(null)).toBeNull();
    });

    it('drops the chunks a shorter playlist no longer uses', async () => {
      await setCachedPlaylist(many(PLAYLIST_FIRST_CHUNK_SIZE + PLAYLIST_CHUNK_SIZE + 5), [], 1000, null);
      await setCachedPlaylist(many(3), [], 2000, null);

      expect(await playlistKeys()).toEqual(['combined-v6', playlistChunkKey('combined-v6', 0)]);
      expect((await getCachedPlaylist(null))?.channels).toEqual(many(3));
    });

    it('counts a playlist missing a chunk as uncached', async () => {
      await setCachedPlaylist(many(PLAYLIST_FIRST_CHUNK_SIZE + 1), [], 1000, null);
      await editPlaylistStore(store => store.delete(playlistChunkKey('combined-v6', 1)));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        expect(await getCachedPlaylist(null)).toBeNull();
        expect(warn.mock.calls.map(call => call.filter(part => typeof part === 'string').join(' ')))
          .toContainEqual(expect.stringContaining(
            'event=playlist.cache.read.failed reason=chunk_missing chunk=1 chunks=2',
          ));
      } finally {
        warn.mockRestore();
      }
    });

    it('tells a playlist cleared while it is read from a missing chunk', async () => {
      await setCachedPlaylist(many(PLAYLIST_FIRST_CHUNK_SIZE + 1), [], 1000, null);
      const cached = await openCachedPlaylist(null);
      await clearCachedPlaylist();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        expect(await cached!.readChannels()).toBeNull();
        expect(warn.mock.calls.map(call => call.filter(part => typeof part === 'string').join(' ')))
          .toContainEqual(expect.stringContaining('event=playlist.cache.read.failed reason=cleared chunk=0'));
      } finally {
        warn.mockRestore();
      }
    });

    it('lets the search worker read nothing of a playlist whose chunk is from another write', async () => {
      await setCachedPlaylist(many(PLAYLIST_FIRST_CHUNK_SIZE + 1), [], 1000, null);
      const chunk = await playlistRecord(playlistChunkKey('combined-v6', 1));
      await editPlaylistStore(store => store.put({ ...chunk, timestamp: 999 }));

      expect(await new IdbSearchCacheReader(indexedDB)
        .read({ store: 'playlist-cache', key: 'combined-v6' }, 5000)).toBeNull();
    });

    it('counts a chunk left by another write as missing', async () => {
      await setCachedPlaylist(many(PLAYLIST_FIRST_CHUNK_SIZE + 1), [], 1000, null);
      const stale = await playlistRecord(playlistChunkKey('combined-v6', 1));
      await setCachedPlaylist(many(PLAYLIST_FIRST_CHUNK_SIZE + 1).reverse(), [], 2000, null);
      await editPlaylistStore(store => store.put(stale));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      expect(await getCachedPlaylist(null)).toBeNull();
      warn.mockRestore();
    });

    it('removes a playlist\'s chunks when a full disk evicts it', async () => {
      await setCachedPlaylist(many(PLAYLIST_FIRST_CHUNK_SIZE + 1), [], 1000, null);
      const put = IDBObjectStore.prototype.put;
      let failed = false;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore['put']>
      ) {
        if (this.name === CATALOG_STORE && !failed) {
          failed = true;
          throw new DOMException('full', 'QuotaExceededError');
        }
        return put.apply(this, args);
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await setCachedCatalog('x1|vod_all', [{ name: 'Alpha' }], null);
      } finally {
        spy.mockRestore();
        warn.mockRestore();
      }

      expect(failed).toBe(true);
      expect(await playlistKeys()).toEqual([]);
    });

    it('lets the search worker read a chunked playlist whole', async () => {
      const channels = many(PLAYLIST_FIRST_CHUNK_SIZE + 1);
      await setCachedPlaylist(channels, [], 1000, null);

      const raw = await new IdbSearchCacheReader(indexedDB)
        .read({ store: 'playlist-cache', key: 'combined-v6' }, 5000);
      expect((raw?.data as { channels: Channel[] }).channels).toEqual(channels);
    });

    it('counts the chunks into the playlist when it rebuilds the accounting', async () => {
      await setCachedPlaylist(many(PLAYLIST_FIRST_CHUNK_SIZE + PLAYLIST_CHUNK_SIZE), [], 1000, null);
      const bytes = (await getCacheUsage()).categories.playlist.bytes;
      const db = await openPersistenceDb();
      const tx = db!.transaction(CACHE_META_STORE, 'readwrite');
      tx.objectStore(CACHE_META_STORE).clear();
      await transactionDone(tx);

      vi.resetModules();
      const fresh = await import('./idb-cache');
      const usage = await fresh.getCacheUsage();
      expect(usage.categories.playlist.entries).toBe(1);
      expect(usage.categories.playlist.bytes).toBe(bytes);
      // Eviction sizes the playlist by its head entry, so the chunks count there.
      const metaTx = (await openPersistenceDb())!.transaction(CACHE_META_STORE, 'readonly');
      const entry = await requestResult(
        metaTx.objectStore(CACHE_META_STORE).get('entry:playlist-cache:combined-v6'),
      ) as { byteSize: number };
      expect(entry.byteSize).toBe(bytes);
    });

    describe('a refresh that repeats it', () => {
      const HOUR = 60 * 60 * 1000;
      const epg = (): EpgSource[] => [
        { url: 'http://host/e1', playlistIds: ['p1'], kind: 'm3u' },
        { url: 'http://host/e2', playlistIds: ['p1', 'p2'], kind: 'm3u' },
      ];
      // Spans two chunks, with one channel carrying headers and two playlists.
      const list = (): Channel[] => many(PLAYLIST_FIRST_CHUNK_SIZE + 2).map((ch, i) => (i === 1
        ? { ...ch, url: 'http://host/b', httpHeaders: { h1: 'v1', h2: 'v2' }, playlistIds: ['p1', 'p2'] }
        : ch));

      async function playlistEntry(): Promise<Record<string, unknown>> {
        const tx = (await openPersistenceDb())!.transaction(CACHE_META_STORE, 'readonly');
        return await requestResult(
          tx.objectStore(CACHE_META_STORE).get('entry:playlist-cache:combined-v6'),
        ) as Record<string, unknown>;
      }

      it('renews only its metadata, so a launch dates it from the refresh', async () => {
        const written = Date.now() - 10 * HOUR;
        await setCachedPlaylist(list(), epg(), written, 6 * HOUR);
        const head = await playlistRecord('combined-v6');
        const chunk = await playlistRecord(playlistChunkKey('combined-v6', 1));
        const usage = await getCacheUsage();
        const channels = list();
        const refreshed = Date.now();

        expect(await setCachedPlaylist(channels, epg(), refreshed, 6 * HOUR)).toBe(true);

        expect(await playlistRecord('combined-v6')).toEqual(head);
        expect(await playlistRecord(playlistChunkKey('combined-v6', 1))).toEqual(chunk);
        expect(await playlistEntry()).toMatchObject({
          timestamp: written, refreshedAt: refreshed, lastAccessedAt: refreshed, expiresAt: refreshed + 6 * HOUR,
        });
        expect((await getCacheUsage()).categories).toEqual(usage.categories);
        // The record's version, and so its Search index, stays.
        expect(cacheRecordRef(channels)).toEqual({ store: 'playlist-cache', key: 'combined-v6', timestamp: written });
        const cached = await openCachedPlaylist(6 * HOUR);
        expect(cached?.timestamp).toBe(refreshed);
        expect(await cached!.readChannels()).toEqual(list());
      });

      it.each<[string, (channels: Channel[], sources: EpgSource[]) => void]>([
        ['a header value', (channels) => { channels[1].httpHeaders = { h1: 'v1', h2: 'v3' }; }],
        ['the header order', (channels) => { channels[1].httpHeaders = { h2: 'v2', h1: 'v1' }; }],
        ['a URL', (channels) => { channels[1].url = 'http://host/c'; }],
        ['a channel\'s playlist order', (channels) => { channels[1].playlistIds = ['p2', 'p1']; }],
        ['the channel order', (channels) => { channels.splice(0, 2, channels[1], channels[0]); }],
        ['the last channel', (channels) => { channels[channels.length - 1].name = 'Bravo'; }],
        ['a guide\'s playlists', (_, sources) => { sources[1].playlistIds = ['p2', 'p1']; }],
        ['the guide order', (_, sources) => { sources.reverse(); }],
      ])('rewrites it when %s changed', async (_, change) => {
        await setCachedPlaylist(list(), epg(), 1000, null);
        const channels = list();
        const sources = epg();
        change(channels, sources);

        expect(await setCachedPlaylist(channels, sources, 2000, null)).toBe(true);

        expect((await playlistRecord('combined-v6'))?.timestamp).toBe(2000);
        expect((await playlistRecord(playlistChunkKey('combined-v6', 1)))?.timestamp).toBe(2000);
        const cached = await getCachedPlaylist(null);
        expect(cached?.channels).toEqual(channels);
        expect(cached?.epgSources).toEqual(sources);
      });

      it.each<[string, (store: IDBObjectStore, chunk: Record<string, unknown>) => void]>([
        ['missing', (store) => { store.delete(playlistChunkKey('combined-v6', 1)); }],
        ['from another write', (store, chunk) => { store.put({ ...chunk, timestamp: 999 }); }],
      ])('rewrites it when a chunk is %s', async (_, edit) => {
        await setCachedPlaylist(list(), epg(), 1000, null);
        const chunk = (await playlistRecord(playlistChunkKey('combined-v6', 1)))!;
        await editPlaylistStore(store => edit(store, chunk));

        expect(await setCachedPlaylist(list(), epg(), 2000, null)).toBe(true);

        expect((await playlistRecord('combined-v6'))?.timestamp).toBe(2000);
        expect((await getCachedPlaylist(null))?.channels).toEqual(list());
      });

      it('rewrites it when its metadata is gone', async () => {
        await setCachedPlaylist(list(), epg(), 1000, null);
        const tx = (await openPersistenceDb())!.transaction(CACHE_META_STORE, 'readwrite');
        tx.objectStore(CACHE_META_STORE).delete('entry:playlist-cache:combined-v6');
        await transactionDone(tx);

        await setCachedPlaylist(list(), epg(), 2000, null);

        expect((await playlistRecord('combined-v6'))?.timestamp).toBe(2000);
      });

      it('keeps a rename the page applied, and rewrites one dropped since', async () => {
        const renamed = (): Channel[] => list().map((ch, i) => (i === 0
          ? { ...ch, name: 'Renamed', sourceName: ch.name } : ch));
        await setCachedPlaylist(renamed(), epg(), 1000, null);

        await setCachedPlaylist(renamed(), epg(), 2000, null);
        expect((await playlistRecord('combined-v6'))?.timestamp).toBe(1000);

        await setCachedPlaylist(list(), epg(), 3000, null);
        expect((await playlistRecord('combined-v6'))?.timestamp).toBe(3000);
      });

      it('rewrites it when the sources are listed in another order', async () => {
        const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
          scheduleCachedPlaylist(list(), epg(), 1000, null, playlistCacheToken(), ['p1', 'p2']);
          await flushCacheWrites();
          scheduleCachedPlaylist(list(), epg(), 2000, null, playlistCacheToken(), ['p1', 'p2']);
          await flushCacheWrites();
          await vi.waitFor(() => expect(info.mock.calls.map(call => call.join(' ')))
            .toContainEqual(expect.stringContaining('event=playlist.cache.write.completed outcome=renewed')));
          expect((await playlistRecord('combined-v6'))?.timestamp).toBe(1000);

          scheduleCachedPlaylist(list(), epg(), 3000, null, playlistCacheToken(), ['p2', 'p1']);
          await flushCacheWrites();
          await vi.waitFor(async () => expect((await playlistRecord('combined-v6'))?.timestamp).toBe(3000));
        } finally {
          info.mockRestore();
        }
      });

      it('does not renew a playlist a clear queued behind it removes', async () => {
        await setCachedPlaylist(list(), epg(), 1000, null);
        const channels = list();
        const renewal = setCachedPlaylist(channels, epg(), 2000, null);
        const cleared = clearCachedPlaylist();

        expect(await renewal).toBe(true);
        await cleared;
        expect(cacheRecordRef(channels)?.timestamp).not.toBe(1000);
        expect(await getCachedPlaylist(null)).toBeNull();
      });
    });
  });

  describe('a guide refresh', () => {
    const url = 'http://host/g';
    const HOUR = 60 * 60 * 1000;
    const guide = (title = 'Show'): ParsedEpg => ({
      channels: { ch1: { name: 'Alpha', icon: '' }, ch2: { name: 'Bravo', icon: '', aliases: ['l1'] } },
      programmes: {
        ch1: [{
          start: new Date(1000), stop: new Date(2000), title, description: '', category: '', icon: '', catchupId: 'p1',
        }],
        ch2: [],
      },
      tzOffsetMinutes: 0,
    });
    const filter = (): CachedEpgFilter => ({ ids: ['ch1', 'ch2'], names: ['alpha'], key: 'k1' });

    async function epgRecord(): Promise<Record<string, unknown> | undefined> {
      const tx = (await openPersistenceDb())!.transaction('epg-cache', 'readonly');
      return await requestResult(tx.objectStore('epg-cache').get(url)) as Record<string, unknown> | undefined;
    }

    it.each(['marker', 'all', 'different version'] as const)(
      'keeps only matching playlist and guide renewals when rebuilding metadata (%s)',
      async lost => {
        const now = Date.now();
        const written = now - 2 * HOUR;
        await setCachedPlaylist([channel('ch1')], [], written, HOUR);
        await setCachedEpg(url, guide(), null, written, HOUR);
        await setCachedPlaylist([channel('ch1')], [], now, HOUR);
        expect(await setCachedEpg(url, guide(), null, now, HOUR, { unchangedFrom: written })).toBe(written);
        await flushCacheWrites();
        const before = await getCacheUsage();
        const db = (await openPersistenceDb())!;
        const keys = [cacheEntryMetaId('playlist-cache', 'combined-v6'), cacheEntryMetaId('epg-cache', url)];
        const readEntries = () => {
          const store = db.transaction(CACHE_META_STORE).objectStore(CACHE_META_STORE);
          return Promise.all(keys.map(key => requestResult(store.get(key))));
        };
        const entries = await readEntries();
        const tx = db.transaction(CACHE_META_STORE, 'readwrite');
        const meta = tx.objectStore(CACHE_META_STORE);
        if (lost === 'all') meta.clear();
        else {
          meta.delete('entry-index');
          for (const entry of entries) {
            meta.put({ ...entry, byteSize: 1, timestamp: lost === 'marker' ? written : written - 1 });
          }
        }
        await transactionDone(tx);

        vi.resetModules();
        const fresh = await import('./idb-cache');
        const renewed = lost === 'marker';
        const refreshedAt = renewed ? now : written;
        expect((await fresh.getCacheUsage()).total).toEqual(before.total);
        expect((await fresh.getCachedPlaylist(HOUR))?.timestamp).toBe(renewed ? now : undefined);
        expect(await fresh.getCachedEpg(url)).toMatchObject({ timestamp: written, refreshedAt });
        for (const entry of await readEntries()) {
          expect(entry).toMatchObject({ timestamp: written, lastAccessedAt: refreshedAt, expiresAt: refreshedAt + HOUR });
          expect(entry.byteSize).toBeGreaterThan(1);
        }
      },
    );

    it('renews a worker-held guide without cloning the stored body onto the page', async () => {
      await setCachedEpg(url, guide(), filter(), 1000, null);
      const record = (await epgRecord())!;
      const next = guide();
      const release = vi.fn<() => void>();
      const matchEpg = vi.fn(async () => ({ ...record, data: undefined, filter: undefined }));
      holdRecord(next, { matchEpg, release, write: async () => 'failed' });
      const reads = vi.spyOn(IDBObjectStore.prototype, 'get');
      try {
        expect(await setCachedEpg(url, next, filter(), 2000, null, { unchangedFrom: 1000 })).toBe(1000);
        expect(reads.mock.contexts.some(store => store instanceof IDBObjectStore && store.name === 'epg-cache'))
          .toBe(false);
        expect(matchEpg).toHaveBeenCalledOnce();
        expect(release).toHaveBeenCalledOnce();
      } finally {
        reads.mockRestore();
      }
    });

    it.each(['expired', 'restarted'])('compares the page copy after the worker hold %s', async reason => {
      await setCachedEpg(url, guide(), filter(), 1000, null);
      const next = guide();
      const write = vi.fn<() => Promise<HeldWriteResult>>().mockResolvedValue('missing');
      holdRecord(next, {
        matchEpg: async () => {
          if (reason === 'restarted') throw new Error('worker gone');
          return undefined;
        },
        write, release: () => undefined,
      });
      expect(await setCachedEpg(url, next, filter(), 2000, null, { unchangedFrom: 1000 })).toBe(1000);
      expect(write).not.toHaveBeenCalled();
    });

    it('keeps a guide the refresh repeats, and a launch dates it from the refresh', async () => {
      const written = Date.now() - 10 * HOUR;
      expect(await setCachedEpg(url, guide(), filter(), written, 6 * HOUR)).toBe(written);
      const record = await epgRecord();
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const refreshed = Date.now();
      try {
        expect(await setCachedEpg(url, guide(), filter(), refreshed, 6 * HOUR, { unchangedFrom: written }))
          .toBe(written);
        expect(log.mock.calls.map(call => call.join(' ')))
          .toContainEqual(expect.stringContaining('event=persistence.cache.renewed category=epg'));
      } finally {
        log.mockRestore();
      }

      expect(await epgRecord()).toEqual(record);
      expect(await getCachedEpg(url)).toMatchObject({ timestamp: written, refreshedAt: refreshed });
    });

    it.each<[string, () => Promise<number | null>]>([
      ['a programme', () => setCachedEpg(url, guide('Other'), filter(), 2000, null, { unchangedFrom: 1000 })],
      ['the filter', () => setCachedEpg(url, guide(), { ...filter(), names: ['alpha', 'bravo'] }, 2000, null, { unchangedFrom: 1000 })],
      ['the filter order', () => setCachedEpg(url, guide(), { ...filter(), ids: ['ch2', 'ch1'] }, 2000, null, { unchangedFrom: 1000 })],
      ['the filter itself', () => setCachedEpg(url, guide(), null, 2000, null, { unchangedFrom: 1000 })],
      ['the version', () => setCachedEpg(url, guide(), filter(), 2000, null, { unchangedFrom: 999 })],
      ['what the caller knows', () => setCachedEpg(url, guide(), filter(), 2000, null)],
    ])('rewrites a guide when %s differs', async (_, write) => {
      await setCachedEpg(url, guide(), filter(), 1000, null);

      expect(await write()).toBe(2000);

      expect(await getCachedEpg(url)).toMatchObject({ timestamp: 2000, refreshedAt: 2000 });
    });

    it('keeps a renewed guide ahead of an older access when pruning after a restart', async () => {
      const other = 'http://host/g2';
      const title = 'x'.repeat(4000);
      await setCachedEpg(url, guide(title), null, 1000, null);
      await setCachedEpg(other, guide(title), null, 2000, null);
      expect(await setCachedEpg(url, guide(title), null, 3000, null, { unchangedFrom: 1000 })).toBe(1000);

      // The two guides fill the budget. A new entry makes room by evicting one.
      const used = (await getCacheUsage()).total.bytes;
      vi.resetModules();
      const cold = await import('./idb-cache');
      await withQuota(quotaForBudget(used), 0, () => cold.setCachedSubtitle('s1', 'WEBVTT'));

      expect(await cold.getCachedEpg(url)).toMatchObject({ timestamp: 1000, refreshedAt: 3000 });
      expect(await cold.getCachedEpg(other)).toBeNull();
    });

    it('rewrites a guide whose record was cleared meanwhile', async () => {
      await setCachedEpg(url, guide(), filter(), 1000, null);
      await clearCachedEpg();

      expect(await setCachedEpg(url, guide(), filter(), 2000, null, { unchangedFrom: 1000 })).toBe(2000);
      expect((await getCachedEpg(url))?.timestamp).toBe(2000);
    });

    it('keeps the later refresh across a rewrite under the earlier version', async () => {
      await setCachedEpg(url, guide(), filter(), 1000, null);

      expect(await setCachedEpg(url, guide('Other'), filter(), 1000, null, { refreshedAt: 5000 })).toBe(1000);

      expect(await getCachedEpg(url)).toMatchObject({ timestamp: 1000, refreshedAt: 5000 });
    });
  });

  it('remembers which record a cached playlist or catalog came from', async () => {
    const channels = [channel('ch1')];
    expect(cacheRecordRef(channels)).toBeNull();
    await setCachedPlaylist(channels, [], 1234);
    expect(cacheRecordRef(channels)).toEqual({
      store: 'playlist-cache',
      key: 'combined-v6',
      timestamp: 1234,
    });
    const read = await getCachedPlaylist(null);
    expect(read?.channels).not.toBe(channels);
    expect(cacheRecordRef(read?.channels ?? [])).toEqual({
      store: 'playlist-cache',
      key: 'combined-v6',
      timestamp: 1234,
    });

    const items = [{ name: 'Alpha' }];
    await setCachedCatalog('x1|vod_all', items);
    const stored = cacheRecordRef(items);
    expect(stored).toMatchObject({ store: 'catalog-cache', key: 'x1|vod_all' });
    const catalog = await getCachedCatalog<typeof items>('x1|vod_all');
    expect(cacheRecordRef(catalog?.data ?? [])).toEqual({ ...stored, timestamp: catalog?.timestamp });
  });

  it('lets the search worker read the catalog records written here', async () => {
    const items = [{ name: 'Alpha' }, { name: 'Bravo' }];
    await setCachedCatalog('x1|vod_all', items);
    await flushCacheWrites();
    const record = cacheRecordRef(items)!;

    const raw = await new IdbSearchCacheReader(indexedDB).read(record, 1200);
    expect(cachedNameDocuments(buildSourceIndex(record, raw), {
      record,
      length: 2,
      selection: null,
      samples: { indices: [1], documents: [['Bravo']] },
    })).toEqual(['alpha', 'bravo']);
  });

  it('packs the guides it writes and reads them back', async () => {
    const data = {
      channels: { ch1: { name: 'Alpha', icon: '' } },
      programmes: { ch1: [{
        start: new Date(1000), stop: new Date(2000), title: 'Bravo', description: '', category: '', icon: '',
      }] },
      tzOffsetMinutes: 0,
    };
    await setCachedEpg('http://host/e', data, null, 1000, null);
    await flushCacheWrites();
    const record = { store: 'epg-cache', key: 'http://host/e', timestamp: 1000 } as const;
    const raw = await new IdbSearchCacheReader(indexedDB).read(record, 1200);

    expect(isPackedEpg(raw?.data)).toBe(true);
    expect((await getCachedEpg('http://host/e'))?.data).toEqual(data);
    expect(buildSourceIndex(record, raw)).toMatchObject({ length: 1, runIds: ['ch1'] });

  });

  it('round-trips program catch-up ids through the guide cache', async () => {
    const data = {
      channels: { ch1: { name: 'Alpha', icon: '' } },
      programmes: { ch1: [{
        start: new Date(1000), stop: new Date(2000), title: 'Bravo', description: '', category: '', icon: '',
        catchupId: 'p1',
      }] },
    };
    await setCachedEpg('http://host/e', data, null, 1000, null);
    await flushCacheWrites();
    expect((await getCachedEpg('http://host/e'))?.data.programmes.ch1[0].catchupId).toBe('p1');
  });

  it('counts a guide in an older packed format or unpacked as a miss and drops it', async () => {
    const data = { channels: {}, programmes: {} };
    await setCachedEpg('http://host/e', data, null, 1000, null);
    await flushCacheWrites();
    const db = await openPersistenceDb();
    const read = db!.transaction('epg-cache', 'readonly');
    const record = await requestResult(read.objectStore('epg-cache').get('http://host/e')) as
      { data: Record<string, unknown> };
    const write = db!.transaction('epg-cache', 'readwrite');
    write.objectStore('epg-cache').put({ ...record, url: 'http://host/v1', data: { ...record.data, format: 'epg-packed-1' } });
    write.objectStore('epg-cache').put({ url: 'http://host/legacy', timestamp: 1000, data });
    await transactionDone(write);

    expect(await getCachedEpg('http://host/v1')).toBeNull();
    expect(await getCachedEpg('http://host/legacy')).toBeNull();
    expect((await getCachedEpg('http://host/e'))?.data).toEqual(data);
    await flushCacheWrites();
    const keys = db!.transaction('epg-cache', 'readonly').objectStore('epg-cache').getAllKeys();
    expect(await requestResult(keys)).toEqual(['http://host/e']);
  });

  it('keeps partial catalog freshness separate from the worker record timestamp', async () => {
    const items = [{ name: 'Alpha' }];
    const state = { complete: false, refreshAfter: Date.now() + 60_000 };
    await setCachedCatalog('x1|vod_all', items, null, state);

    const cached = await getCachedCatalog('x1|vod_all');
    expect(cached?.state).toEqual(state);
    expect(cacheRecordRef(items)).toEqual({
      store: 'catalog-cache', key: 'x1|vod_all', timestamp: cached?.timestamp,
    });
    const record = cacheRecordRef(items)!;
    const raw = await new IdbSearchCacheReader(indexedDB).read(record, 1200);
    expect(cachedNameDocuments(buildSourceIndex(record, raw), {
      record,
      length: 1,
      selection: null,
      samples: { indices: [0], documents: [['Alpha']] },
    })).toEqual(['alpha']);
  });

  it('updates catalog retry metadata without writing the payload or changing its source version', async () => {
    const items = [{ name: 'Alpha' }];
    await setCachedCatalog('x1|vod_all', items, null, {
      complete: false, refreshAfter: Date.now() + 60_000,
    });
    const ref = cacheRecordRef(items)!;
    const state = { complete: false, refreshAfter: Date.now() + 120_000 };
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');
    try {
      expect(await setCachedCatalogState('x1|vod_all', ref.timestamp, state)).toBe(true);
      expect(await getCachedCatalog('x1|vod_all')).toMatchObject({
        timestamp: ref.timestamp, data: items, state,
      });
      expect(put.mock.calls.filter(([record], index) =>
        (put.mock.contexts[index] as IDBObjectStore | undefined)?.name === CATALOG_STORE
        && (record as { key?: unknown }).key === 'x1|vod_all')).toHaveLength(0);
      expect(cacheRecordRef(items)).toEqual(ref);
    } finally {
      put.mockRestore();
    }
  });

  it('reads renewed catalog freshness without reading the catalog payload', async () => {
    const state = { complete: false, refreshAfter: Date.now() + 60_000 };
    const items = [{ name: 'Alpha' }];
    await setCachedCatalog('x1|vod_all', items, null, state);
    const timestamp = cacheRecordRef(items)!.timestamp;
    const get = vi.spyOn(IDBObjectStore.prototype, 'get');
    try {
      expect(await getCachedCatalogMetadata('x1|vod_all')).toEqual({ timestamp, state });
      const renewed = { complete: true, refreshAfter: Date.now() + 60_000, freshSince: Date.now() };
      expect(await setCachedCatalogState('x1|vod_all', timestamp, renewed, null)).toBe(true);
      expect(await getCachedCatalogMetadata('x1|vod_all')).toEqual({ timestamp, state: renewed });
      expect(await getCachedCatalogMetadata('x1|missing')).toBeNull();
      expect(get.mock.calls.filter((_, index) =>
        (get.mock.contexts[index] as IDBObjectStore | undefined)?.name === CATALOG_STORE))
        .toHaveLength(0);
    } finally {
      get.mockRestore();
    }
    expect(await getCachedCatalog('x1|vod_all')).toMatchObject({ timestamp, state: { complete: true } });
  });

  it.each(['vod', 'series'])('preserves a renewed %s list and its categories when rebuilding accounting', async resource => {
    const hour = 60 * 60_000;
    const now = Date.now();
    const written = now - 2 * hour;
    const key = `x1|${resource}_all`;
    const categories = `x1|${resource}_categories`;
    const original = { complete: true, freshSince: written, refreshAfter: written + hour };
    const renewed = { complete: true, freshSince: now, refreshAfter: now + hour };
    const companion = { key: categories, timestamp: written, data: [{ id: 'c1' }] };
    await setCachedCatalog(key, [{ name: 'Alpha' }], hour, original, undefined, { timestamp: written, companion });
    expect(await setCachedCatalogState(key, written, renewed, hour, [
      { key: categories, timestamp: written, state: renewed },
    ])).toBe(true);

    const db = (await openPersistenceDb())!;
    const readEntries = () => {
      const store = db.transaction(CACHE_META_STORE).objectStore(CACHE_META_STORE);
      return Promise.all([key, categories].map(k => requestResult(store.get(cacheEntryMetaId(CATALOG_STORE, k)))));
    };
    const before = await readEntries();
    const tx = db.transaction(CACHE_META_STORE, 'readwrite');
    const meta = tx.objectStore(CACHE_META_STORE);
    meta.delete('entry-index');
    for (const entry of before) meta.put({ ...entry, byteSize: 1 });
    await transactionDone(tx);

    vi.resetModules();
    const cold = await import('./idb-cache');
    for (const k of [key, categories]) {
      expect(await cold.getCachedCatalogMetadata(k)).toEqual({ timestamp: written, state: renewed });
      expect(await cold.getCachedCatalog(k)).toMatchObject({ timestamp: written, state: renewed });
    }
    expect(await readEntries()).toEqual(before);
  });

  it('ignores catalog renewals for a different payload version or format during a rebuild', async () => {
    const keys = ['x1|vod_all', 'x1|series_all'];
    const state = { complete: false, refreshAfter: 2000 };
    for (const key of keys) {
      await setCachedCatalog(key, [{ name: 'Alpha' }], 1000, state, undefined, { timestamp: 1000 });
    }
    const db = (await openPersistenceDb())!;
    const read = db.transaction(CACHE_META_STORE).objectStore(CACHE_META_STORE);
    const entries = await Promise.all(keys.map(k => requestResult(read.get(cacheEntryMetaId(CATALOG_STORE, k)))));
    const tx = db.transaction(CACHE_META_STORE, 'readwrite');
    const meta = tx.objectStore(CACHE_META_STORE);
    meta.delete('entry-index');
    const renewal = { state: { complete: true, freshSince: 3000, refreshAfter: 4000 }, expiresAt: 4000, lastAccessedAt: 3000 };
    meta.put({ ...entries[0], ...renewal, timestamp: 999 });
    meta.put({ ...entries[1], ...renewal, format: CACHE_FORMAT.catalog - 1 });
    await transactionDone(tx);

    vi.resetModules();
    const cold = await import('./idb-cache');
    for (const key of keys) expect(await cold.getCachedCatalogMetadata(key)).toEqual({ timestamp: 1000, state });
  });

  it.each(['payload', 'metadata'] as const)('handles metadata read failure during a %s lookup', async mode => {
    const items = [{ name: 'Alpha' }];
    const state = { complete: false, refreshAfter: Date.now() + 60_000 };
    await setCachedCatalog('x1|vod_all', items, null, state);
    const timestamp = cacheRecordRef(items)!.timestamp;
    const error = new Error('metadata read failed');
    const get = IDBObjectStore.prototype.get;
    const getSpy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore, key: IDBValidKey | IDBKeyRange,
    ) {
      if (this.name === CACHE_META_STORE && key === 'entry:catalog-cache:x1|vod_all') throw error;
      return get.call(this, key);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      if (mode === 'payload') {
        await expect(getCachedCatalog('x1|vod_all')).resolves.toMatchObject({
          timestamp, data: items, state,
        });
      } else {
        await expect(getCachedCatalogMetadata('x1|vod_all')).resolves.toBeNull();
      }
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        '[CacheStorage]', 'Catalog metadata read failed', 'event=xtream.cache.read.failed',
        'operation=read', 'category=catalog', 'reason=metadata', error,
      );
    } finally {
      getSpy.mockRestore();
      warn.mockRestore();
    }
  });

  it('reports a failed catalog metadata renewal without changing the existing state', async () => {
    const items = [{ name: 'Alpha' }];
    const state = { complete: false, refreshAfter: Date.now() + 60_000 };
    await setCachedCatalog('x1|vod_all', items, null, state);
    const timestamp = cacheRecordRef(items)!.timestamp;
    const transaction = IDBDatabase.prototype.transaction;
    const transactionSpy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase,
      storeNames: string | Iterable<string>,
      mode?: IDBTransactionMode,
      options?: IDBTransactionOptions,
    ) {
      if (storeNames === CACHE_META_STORE && mode === 'readwrite') throw new Error('write failed');
      return transaction.call(this, storeNames, mode, options);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await setCachedCatalogState('x1|vod_all', timestamp, {
        complete: true, refreshAfter: Date.now() + 120_000,
      })).toBe(false);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        '[CacheStorage]', 'Catalog cache write failed', 'event=xtream.cache.write.failed',
        'operation=write', 'category=catalog', expect.any(Error),
      );
    } finally {
      transactionSpy.mockRestore();
      warn.mockRestore();
    }
    expect(await getCachedCatalogMetadata('x1|vod_all')).toEqual({ timestamp, state });
  });

  it('rejects stale catalog state updates after a replacement or cache clear', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const oldState = { complete: false, refreshAfter: 2000 };
      await setCachedCatalog('x1|vod_all', [{ name: 'Alpha' }], null, oldState);
      expect(await setCachedCatalogState('x1|vod_all', 1000, {
        complete: false, refreshAfter: 3000,
      })).toBe(true);
      clock.mockReturnValue(1001);
      const nextState = { complete: true, refreshAfter: 4000, freshSince: 1001 };
      await setCachedCatalog('x1|vod_all', [{ name: 'Bravo' }], null, nextState);

      expect(await setCachedCatalogState('x1|vod_all', 1000, oldState)).toBe(false);
      expect((await getCachedCatalog('x1|vod_all'))?.state).toEqual(nextState);
      await clearCachedCatalog();
      expect(await setCachedCatalogState('x1|vod_all', 1001, nextState)).toBe(false);
      expect((await getCacheUsage()).categories.catalog.entries).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps a renewed catalog out of expired eviction without changing its payload version', async () => {
    const hour = 60 * 60 * 1000;
    const initial = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(initial);
    const storageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');
    try {
      const items = [{ name: 'Alpha' }];
      await setCachedCatalog('x1|vod_all', items, hour, {
        complete: true, freshSince: initial, refreshAfter: initial + hour,
      });
      await setCachedCatalog('x1|expired', ['x'.repeat(8 * 1024 * 1024)], 2 * hour);
      const ref = cacheRecordRef(items)!;
      clock.mockReturnValue(initial + 7 * hour);
      const renewed = {
        complete: true, freshSince: Date.now(), refreshAfter: Date.now() + 24 * hour,
      };
      expect(await setCachedCatalogState('x1|vod_all', ref.timestamp, renewed, 24 * hour)).toBe(true);
      expect(await getCachedCatalog('x1|vod_all')).toMatchObject({
        timestamp: ref.timestamp, data: items, state: renewed,
      });
      await new Promise(resolve => setTimeout(resolve, 0));

      const db = (await openPersistenceDb())!;
      const tx = db.transaction(CACHE_META_STORE, 'readonly');
      const metadata = await requestResult(
        tx.objectStore(CACHE_META_STORE).get('entry:catalog-cache:x1|vod_all'),
      );
      expect(metadata).toMatchObject({
        timestamp: ref.timestamp, expiresAt: renewed.refreshAfter,
      });

      const used = (await getCacheUsage()).total.bytes;
      Object.defineProperty(navigator, 'storage', {
        configurable: true,
        value: { estimate: async () => ({ usage: 0, quota: quotaForBudget(used - 1024 * 1024) }) },
      });
      clock.mockReturnValue(initial + 8 * hour);
      await setCachedCatalog('x1|vod_categories', [{ id: '1', name: 'Cat A' }]);

      expect(await getCachedCatalog('x1|expired')).toBeNull();
      expect(await getCachedCatalog('x1|vod_all')).toMatchObject({
        timestamp: ref.timestamp, data: items, state: renewed,
      });
    } finally {
      clock.mockRestore();
      if (storageDescriptor) Object.defineProperty(navigator, 'storage', storageDescriptor);
      else Reflect.deleteProperty(navigator, 'storage');
    }
  });

  it('evaluates playlist freshness against the current refresh interval', async () => {
    const channels = [channel('ch1')];
    const timestamp = Date.now() - 2 * 60 * 60 * 1000;
    await setCachedPlaylist(channels, [], timestamp, 24 * 60 * 60 * 1000);

    expect(await getCachedPlaylist(60 * 60 * 1000)).toBeNull();
    expect(await getCachedPlaylist(null)).toEqual({
      channels,
      epgSources: [],
      timestamp,
    });
  });

  it('defers playlist persistence until after worker idle termination', async () => {
    const frames: FrameRequestCallback[] = [];
    let delayedWrite = null as (() => void) | null;
    const originalRequest = globalThis.requestAnimationFrame;
    const originalCancel = globalThis.cancelAnimationFrame;
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    globalThis.cancelAnimationFrame = vi.fn();
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(
      ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (delay === CONFIG.PLAYLIST_CACHE_WRITE_DELAY_MS) {
          delayedWrite = () => {
            if (typeof callback === 'function') callback(...args);
          };
          return 1;
        }
        return originalSetTimeout(callback, delay, ...args);
      }) as typeof setTimeout,
    );
    try {
      scheduleCachedPlaylist([channel('ch1')]);
      expect(await getCachedPlaylist()).toBeNull();

      frames.shift()?.(0);
      expect(await getCachedPlaylist()).toBeNull();

      frames.shift()?.(16);
      expect(await getCachedPlaylist()).toBeNull();
      expect(timer).toHaveBeenCalledWith(
        expect.any(Function),
        CONFIG.PLAYLIST_CACHE_WRITE_DELAY_MS,
      );

      delayedWrite?.();
      await flushCacheWrites();
      expect(await getCachedPlaylist()).not.toBeNull();
    } finally {
      globalThis.requestAnimationFrame = originalRequest;
      globalThis.cancelAnimationFrame = originalCancel;
      timer.mockRestore();
    }
  });

  it('does not serve a parsed playlist after its source configuration changes', async () => {
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'p1', name: 'Alpha', url: 'http://host/a' },
    ]));
    await setCachedPlaylist([channel('ch1')]);

    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'p2', name: 'Bravo', url: 'http://host/b' },
    ]));

    expect(await getCachedPlaylist()).toBeNull();
  });

  it('binds a delayed playlist write to the configuration that produced it', async () => {
    const frames: FrameRequestCallback[] = [];
    let delayedWrite = null as (() => void) | null;
    const originalRequest = globalThis.requestAnimationFrame;
    const originalCancel = globalThis.cancelAnimationFrame;
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    globalThis.cancelAnimationFrame = vi.fn();
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(
      ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (delay === CONFIG.PLAYLIST_CACHE_WRITE_DELAY_MS) {
          delayedWrite = () => {
            if (typeof callback === 'function') callback(...args);
          };
          return 1;
        }
        return originalSetTimeout(callback, delay, ...args);
      }) as typeof setTimeout,
    );
    try {
      localStorage.setItem('iptv_playlists', JSON.stringify([
        { id: 'p1', name: 'Alpha', url: 'http://host/a' },
      ]));
      scheduleCachedPlaylist([channel('ch1')]);
      frames.shift()?.(0);
      frames.shift()?.(16);

      localStorage.setItem('iptv_playlists', JSON.stringify([
        { id: 'p2', name: 'Bravo', url: 'http://host/b' },
      ]));
      delayedWrite?.();
      await flushCacheWrites();

      expect(await getCachedPlaylist()).toBeNull();
    } finally {
      globalThis.requestAnimationFrame = originalRequest;
      globalThis.cancelAnimationFrame = originalCancel;
      timer.mockRestore();
    }
  });

  it('drops a refresh result whose sources changed while it was loading', async () => {
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'p1', name: 'Alpha', url: 'http://host/a' },
    ]));
    const token = playlistCacheToken();
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'p2', name: 'Bravo', url: 'http://host/b' },
    ]));

    scheduleCachedPlaylist([channel('ch1')], [], Date.now(), null, token);
    await flushCacheWrites();

    expect(await getCachedPlaylist(null)).toBeNull();
  });

  it.each([
    ['playlist cache', clearCachedPlaylist],
    ['all caches', clearAllCachedData],
  ])('drops a refresh result that was loading while clearing %s', async (_label, clear) => {
    const token = playlistCacheToken();
    await clear();

    scheduleCachedPlaylist([channel('ch1')], [], Date.now(), null, token);
    await flushCacheWrites();

    expect(await getCachedPlaylist(null)).toBeNull();
  });

  it.each([
    ['playlist cache', clearCachedPlaylist],
    ['all caches', clearAllCachedData],
  ])('does not restore a scheduled playlist after clearing %s', async (_label, clear) => {
    const frames: FrameRequestCallback[] = [];
    let delayedWrite = null as (() => void) | null;
    const originalRequest = globalThis.requestAnimationFrame;
    const originalCancel = globalThis.cancelAnimationFrame;
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    globalThis.cancelAnimationFrame = vi.fn();
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(
      ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (delay === CONFIG.PLAYLIST_CACHE_WRITE_DELAY_MS) {
          delayedWrite = () => {
            if (typeof callback === 'function') callback(...args);
          };
          return 1;
        }
        return originalSetTimeout(callback, delay, ...args);
      }) as typeof setTimeout,
    );
    try {
      scheduleCachedPlaylist([channel('ch1')]);
      frames.shift()?.(0);
      frames.shift()?.(16);

      await clear();
      delayedWrite?.();
      await flushCacheWrites();

      expect(await getCachedPlaylist()).toBeNull();
    } finally {
      globalThis.requestAnimationFrame = originalRequest;
      globalThis.cancelAnimationFrame = originalCancel;
      timer.mockRestore();
    }
  });

  it('accounts for cache usage by category and resets it on clear', async () => {
    await Promise.all([
      setCachedPlaylist([channel('ch1')]),
      setCachedEpg('http://host/epg', { channels: {}, programmes: {} }),
      setCachedCatalog('x1|vod_categories', ['a']),
      setCachedSubtitle('subdl:3', 'WEBVTT\n\nhello'),
    ]);

    const usage = await getCacheUsage();
    expect(usage.total.bytes).toBeGreaterThan(0);
    expect(usage.total.entries).toBe(4);
    expect(usage.categories.playlist.entries).toBe(1);
    expect(usage.categories.epg.entries).toBe(1);
    expect(usage.categories.catalog.entries).toBe(1);
    expect(usage.categories.subtitle.entries).toBe(1);
    expect(usage.budgetBytes).toBe(384 * 1024 * 1024);

    await clearAllCachedData();
    expect((await getCacheUsage()).total).toEqual({ bytes: 0, entries: 0 });
  });

  it('accounts for serialized bytes without changing JSON sizing semantics', async () => {
    await setCachedCatalog('x1|sizing', {
      text: '\u0000"\\é😀',
      values: [true, false, null, undefined, 12.5, Number.NaN],
    });
    const db = await openPersistenceDb();
    expect(db).not.toBeNull();
    const tx = db!.transaction([CATALOG_STORE, CACHE_META_STORE], 'readonly');
    const record = await requestResult(tx.objectStore(CATALOG_STORE).get('x1|sizing')) as
      Record<string, unknown>;
    const meta = await requestResult(
      tx.objectStore(CACHE_META_STORE).get('entry:catalog-cache:x1|sizing'),
    ) as { byteSize: number };
    const expected = new TextEncoder().encode(JSON.stringify({
      ...record,
      byteSize: 0,
    })).byteLength;

    expect(meta.byteSize).toBe(expected);
  });

  it('updates cache accounting without reading the previous payload', async () => {
    await setCachedCatalog('x1|vod_all', Array.from({ length: 100 }, (_, index) => index));
    const transaction = IDBDatabase.prototype.transaction;
    const payloadReads: Array<{ stores: string | Iterable<string>; mode?: IDBTransactionMode }> = [];
    const transactionSpy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(
      function (
        this: IDBDatabase,
        storeNames: string | Iterable<string>,
        mode?: IDBTransactionMode,
        options?: IDBTransactionOptions,
      ) {
        if (mode === 'readonly'
            && (storeNames === CATALOG_STORE
              || (Array.isArray(storeNames) && storeNames.includes(CATALOG_STORE)))) {
          payloadReads.push({ stores: storeNames, mode });
        }
        return transaction.call(this, storeNames, mode, options);
      },
    );

    try {
      await setCachedCatalog('x1|vod_all', Array.from({ length: 200 }, (_, index) => index));
    } finally {
      transactionSpy.mockRestore();
    }

    expect(payloadReads).toEqual([]);
    expect((await getCacheUsage()).categories.catalog.entries).toBe(1);
  });

  describe('a list the app worker holds', () => {
    // Wires the worker's side straight to the same database.
    function holdInWorker(
      items: object,
      answer?: () => HeldWriteResult | null,
      detached = false,
      measured = false,
      workerValue: object = items,
    ) {
      return bindHeld(items, holdValue(workerValue), measured ? undefined : serializedBytes(workerValue), answer, detached);
    }

    function bindHeld(
      items: object, token: string, bytes?: number, answer?: () => HeldWriteResult | null, detached = false,
    ) {
      const reader = new IdbSearchCacheReader(indexedDB);
      const write = vi.fn((request: HeldWriteRequest): Promise<HeldWriteResult> => {
        const answered = answer?.();
        if (answered) return Promise.resolve(answered);
        return writeHeldValue(
          { ...request, token, timeoutMs: 5000 },
          (writes, timeoutMs) => reader.writeAll(writes, timeoutMs),
        );
      });
      const release = vi.fn(() => releaseHeldValue(token));
      const measure = vi.fn(() => Promise.resolve(measureHeldValue(token)));
      holdRecord(items, {
        ...(bytes === undefined ? { measure } : { bytes }),
        write,
        release,
        ...(detached ? { detached } : {}),
      });
      return { token, write, release, measure };
    }

    async function entryBytes(key: string, store = 'catalog-cache'): Promise<number> {
      const db = await openPersistenceDb();
      const tx = db!.transaction(CACHE_META_STORE, 'readonly');
      const meta = await requestResult(
        tx.objectStore(CACHE_META_STORE).get(`entry:${store}:${key}`),
      ) as { byteSize: number };
      return meta.byteSize;
    }

    const list = (): object[] => [{ id: '1', name: 'Alpha' }, { id: '2', name: 'Bravo \u00e9' }];

    function localViews(saved: Record<string, unknown> | null) {
      // fake-indexeddb clones typed arrays into Node's realm, not jsdom's.
      if (saved) for (const [key, value] of Object.entries(saved)) {
        if (ArrayBuffer.isView(value)) {
          const { buffer, byteOffset, byteLength } = value;
          const type = Object.prototype.toString.call(value);
          if (type === '[object Uint8Array]') saved[key] = new Uint8Array(buffer, byteOffset, byteLength);
          else if (type === '[object Uint16Array]') saved[key] = new Uint16Array(buffer, byteOffset, byteLength / 2);
          else {
            expect(type).toBe('[object Uint32Array]');
            saved[key] = new Uint32Array(buffer, byteOffset, byteLength / 4);
          }
        }
      }
      return saved;
    }

    it('commits the first worker-held source and its search index together and opens both without writes', async () => {
      const channels = [channel('ch1'), channel('ch2')];
      holdInWorker(channels);
      const writes = new Set<IDBTransaction>();
      const put = IDBObjectStore.prototype.put;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore, ...args
      ) {
        writes.add(this.transaction);
        return put.apply(this, args);
      });
      try {
        expect(await setCachedPlaylist(channels, [], 1000, null)).toBe(true);
        expect(writes.size).toBe(1);
        writes.clear();
        vi.resetModules();
        const cold = await import('./idb-cache');
        const loaded = (await cold.getCachedPlaylist(null))!;
        const ref = cold.cacheRecordRef(loaded.channels)!;
        const reader = new IdbSearchCacheReader(indexedDB);
        const saved = await reader.read({ store: SEARCH_INDEX_STORE, key: sourceIndexKey(ref) }, 1000);
        expect(parseSourceIndex(ref, localViews(saved))).toMatchObject({ length: 2 });
        const usage = await cold.getCacheUsage();
        expect(usage.categories.search.entries).toBe(1);
        expect(usage.total.bytes).toBe(usage.categories.playlist.bytes + usage.categories.search.bytes);
        await cold.flushCacheWrites();
        expect(writes.size).toBe(0);
      } finally {
        spy.mockRestore();
      }
    });

    it('replaces a held list and its index without accumulating old versions or charges', async () => {
      const key = 'x1|vod_all';
      const reader = new IdbSearchCacheReader(indexedDB);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
      try {
        for (const data of [list(), list().slice(1)]) {
          holdInWorker(data);
          clock.mockReturnValue(Date.now() + 1);
          const timestamp = (await setCachedCatalog(key, data))!;
          const ref = { store: CATALOG_STORE, key, timestamp } as const;
          const saved = await reader.read({ store: SEARCH_INDEX_STORE, key: sourceIndexKey(ref) }, 1000);
          expect(parseSourceIndex(ref, localViews(saved))).toMatchObject({ length: data.length });
          const usage = await getCacheUsage();
          expect(usage.categories.search).toEqual({ entries: 1, bytes: saved!.byteSize });
          expect(usage.total.bytes).toBe(usage.categories.catalog.bytes + usage.categories.search.bytes);
        }
        const db = (await openPersistenceDb())!;
        expect(await requestResult(db.transaction(SEARCH_INDEX_STORE).objectStore(SEARCH_INDEX_STORE).count())).toBe(1);
      } finally {
        clock.mockRestore();
      }
    });

    it('drops expired indexes but keeps a different source sharing the same key prefix', async () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
      try {
        for (const key of ['x2|vod_all', 'x1|vod_all|series_all', 'x1|vod_all']) {
          const items = list();
          holdInWorker(items);
          await setCachedCatalog(key, items, null);
          if (key === 'x2|vod_all') clock.mockReturnValue(Date.now() + 8 * 86400000);
        }
        const db = (await openPersistenceDb())!;
        const keys = await requestResult(db.transaction(SEARCH_INDEX_STORE).objectStore(SEARCH_INDEX_STORE).getAllKeys());
        expect(keys).toEqual(['x1|vod_all', 'x1|vod_all|series_all'].map(key =>
          sourceIndexKey({ store: CATALOG_STORE, key, timestamp: Date.now() })));
        const usage = await getCacheUsage();
        expect(usage.categories.search.entries).toBe(2);
        expect(usage.total.entries).toBe(5);
      } finally {
        clock.mockRestore();
      }
    });

    it('retries just the source when its optional search index exceeds the device quota', async () => {
      const data = list();
      holdInWorker(data);
      const key = 'x1|vod_all';
      const put = IDBObjectStore.prototype.put;
      let rejected = 0;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore, ...args
      ) {
        if (this.name === SEARCH_INDEX_STORE) {
          rejected++;
          throw new DOMException('Full', 'QuotaExceededError');
        }
        return put.apply(this, args);
      });
      try {
        expect(await setCachedCatalog(key, data)).not.toBeNull();
      } finally {
        spy.mockRestore();
      }
      expect(rejected).toBe(1);
      expect((await getCachedCatalog(key))?.data).toEqual(data);
      const usage = await getCacheUsage();
      expect(usage.categories.search).toEqual({ bytes: 0, entries: 0 });
      expect(usage.total).toEqual(usage.categories.catalog);
    });

    // Read-write transactions on the catalog store, the page's and the worker's
    // alike, once the cache accounting is built.
    async function countCatalogWrites(): Promise<{ count: number; restore: () => void }> {
      await getCacheUsage();
      const transaction = IDBDatabase.prototype.transaction;
      const counter = { count: 0, restore: () => spy.mockRestore() };
      const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
        this: IDBDatabase,
        storeNames: string | Iterable<string>,
        mode?: IDBTransactionMode,
        options?: IDBTransactionOptions,
      ) {
        const names = typeof storeNames === 'string' ? [storeNames] : Array.from(storeNames);
        if (mode === 'readwrite' && names.includes(CATALOG_STORE)) counter.count++;
        return transaction.call(this, storeNames, mode, options);
      });
      return counter;
    }

    it('reads a held catalog as one list and removes its chunks on a shorter page write', async () => {
      const key = 'x1|vod_all';
      const items = Array.from({ length: CATALOG_CHUNK_SIZE + 1 }, (_, id) => ({ id }));
      const held = holdInWorker(items);
      const timestamp = await setCachedCatalog(key, items, null);
      expect(held.write).toHaveBeenCalledTimes(1);
      const db = (await openPersistenceDb())!;
      const keys = () => requestResult(db.transaction(CATALOG_STORE).objectStore(CATALOG_STORE).getAllKeys());
      expect(await keys()).toEqual([[key, -1], [key, 0], [key, 1]]);
      const meta = await requestResult(db.transaction(CACHE_META_STORE).objectStore(CACHE_META_STORE)
        .get(`entry:catalog-cache:${key}`));
      expect(meta).toMatchObject({ timestamp, format: CACHE_FORMAT.catalog, chunkCount: 2 });
      expect(await getCachedCatalogMetadata(key)).toMatchObject({ timestamp });
      const reader = new IdbSearchCacheReader(indexedDB);
      const ref = { store: CATALOG_STORE, key };
      expect(await reader.count(ref, 5000)).toBe(1);
      expect((await reader.read(ref, 5000))?.data).toEqual(items);
      expect(await getCachedCatalog(key)).toMatchObject({ timestamp, data: items });
      expect((await getCacheUsage()).categories.catalog.entries).toBe(1);
      await setCachedCatalog(key, list(), null);
      expect(await keys()).toEqual([key]);
      expect((await reader.read(ref, 5000))?.data).toEqual(list());
    });

    it('rejects an incomplete catalog in both readers and rolls back failed replacements', async () => {
      const key = 'x1|series_all';
      const items = Array.from({ length: CATALOG_CHUNK_SIZE + 1 }, (_, id) => ({ id }));
      await setCachedCatalog(key, items, null);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        expect(await setCachedCatalog(key, [...items, { invalid: () => 0 }], null)).toBeNull();
      } finally {
        warn.mockRestore();
      }
      expect((await getCachedCatalog(key))?.data).toEqual(items);
      const tx = (await openPersistenceDb())!.transaction(CATALOG_STORE, 'readwrite');
      tx.objectStore(CATALOG_STORE).delete([key, 0]);
      await transactionDone(tx);
      expect(await new IdbSearchCacheReader(indexedDB).read({ store: CATALOG_STORE, key }, 5000)).toBeNull();
      expect(await getCachedCatalogMetadata(key)).toBeNull();
      expect(await getCachedCatalog(key)).toBeNull();
      expect((await getCacheUsage()).categories.catalog.entries).toBe(0);
      await setCachedCatalog(key, list());
      expect((await getCachedCatalog(key))?.data).toEqual(list());
    });

    it('discards mixed versions but preserves a replacement queued before cleanup', async () => {
      const key = 'x1|vod_all';
      const items = Array.from({ length: CATALOG_CHUNK_SIZE + 1 }, (_, id) => ({ id }));
      const timestamp = await setCachedCatalog(key, items, null);
      const db = (await openPersistenceDb())!;
      const tx = db.transaction(CATALOG_STORE, 'readwrite');
      tx.objectStore(CATALOG_STORE).put({ key: [key, 1], timestamp: 0, items: [{}] });
      await transactionDone(tx);
      await discardBrokenCatalog(key, timestamp!);
      expect(await getCachedCatalogMetadata(key)).toBeNull();
      const writing = setCachedCatalog(key, items, null);
      await discardBrokenCatalog(key, timestamp!);
      expect(await getCachedCatalogMetadata(key)).toMatchObject({ timestamp: await writing });
    });

    it('reads catalog metadata and its chunk count from one snapshot while a refresh commits', async () => {
      const key = 'x1|vod_all';
      const items = Array.from({ length: CATALOG_CHUNK_SIZE + 1 }, (_, id) => ({ id }));
      const first = (await setCachedCatalog(key, items, null))!;
      const db = (await openPersistenceDb())!;
      const meta = await requestResult(db.transaction(CACHE_META_STORE).objectStore(CACHE_META_STORE)
        .get(`entry:catalog-cache:${key}`));
      const head = await requestResult(db.transaction(CATALOG_STORE).objectStore(CATALOG_STORE).get([key, -1]));
      const refreshed = first + 1;
      let pending = true;
      const transaction = IDBDatabase.prototype.transaction;
      const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
        this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>
      ) {
        const [stores, mode] = args;
        if (pending && mode === 'readonly'
          && (stores === CATALOG_STORE || (Array.isArray(stores) && stores.includes(CATALOG_STORE)))) {
          pending = false;
          // A refresh with one more chunk commits before the parts are counted.
          const tx = transaction.call(this, [CATALOG_STORE, CACHE_META_STORE], 'readwrite');
          const records = tx.objectStore(CATALOG_STORE);
          records.put({ ...head, timestamp: refreshed, chunkSize: 1, chunkCount: 3, itemCount: 3 });
          for (let i = 0; i < 3; i++) records.put({
            key: [key, i], format: head.format, writeId: head.writeId, timestamp: refreshed, items: [{ id: i }],
          });
          tx.objectStore(CACHE_META_STORE).put({ ...meta, timestamp: refreshed, chunkCount: 3 });
        }
        return transaction.apply(this, args);
      });
      try {
        expect(await getCachedCatalogMetadata(key)).toMatchObject({ timestamp: refreshed });
      } finally {
        spy.mockRestore();
      }
      expect(await getCachedCatalog(key)).toMatchObject({
        timestamp: refreshed, data: [{ id: 0 }, { id: 1 }, { id: 2 }],
      });
    });

    it('answers a broken catalog metadata read without waiting for queued writes', async () => {
      const key = 'x1|vod_all';
      await setCachedCatalog(key, Array.from({ length: CATALOG_CHUNK_SIZE + 1 }, (_, id) => ({ id })), null);
      const db = (await openPersistenceDb())!;
      const tx = db.transaction(CATALOG_STORE, 'readwrite');
      tx.objectStore(CATALOG_STORE).delete([key, 0]);
      await transactionDone(tx);
      let finish: (result: HeldWriteResult) => void = () => undefined;
      const blocked = list();
      const write = vi.fn(() => new Promise<HeldWriteResult>((resolve) => { finish = resolve; }));
      holdRecord(blocked, { bytes: serializedBytes(blocked), write, release: () => undefined });
      const writing = setCachedCatalog('x1|held', blocked, null);
      try {
        await vi.waitFor(() => expect(write).toHaveBeenCalled());
        const read = getCachedCatalogMetadata(key);
        const late = new Promise(resolve => setTimeout(() => resolve('blocked'), 100));
        expect(await Promise.race([read, late])).toBeNull();
      } finally {
        finish('written');
        await writing;
        await flushCacheWrites();
      }
      const parts = await requestResult(db.transaction(CATALOG_STORE).objectStore(CATALOG_STORE)
        .count(IDBKeyRange.bound([key, -1], [key, Infinity])));
      expect(parts).toBe(0);
    });

    it('logs a failed cleanup of a broken catalog found by a metadata read', async () => {
      const key = 'x1|vod_all';
      await setCachedCatalog(key, Array.from({ length: CATALOG_CHUNK_SIZE + 1 }, (_, id) => ({ id })), null);
      const db = (await openPersistenceDb())!;
      const tx = db.transaction(CATALOG_STORE, 'readwrite');
      tx.objectStore(CATALOG_STORE).delete([key, 0]);
      await transactionDone(tx);
      const failure = new Error('cleanup failed');
      const transaction = IDBDatabase.prototype.transaction;
      const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
        this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>
      ) {
        if (args[0] === CACHE_META_STORE && args[1] === 'readonly') throw failure;
        return transaction.apply(this, args);
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        expect(await getCachedCatalogMetadata(key)).toBeNull();
        await flushCacheWrites();
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          '[CacheStorage]', 'Cache eviction failed', 'event=persistence.cache.eviction.failed',
          'operation=evict', 'category=catalog', failure,
        );
      } finally {
        spy.mockRestore();
        warn.mockRestore();
      }
    });

    it('is written there, with no list sent back and the accounting of a page write', async () => {
      await setCachedCatalog('x1|page', list(), null);
      const items = list();
      const held = holdInWorker(items);

      await setCachedCatalog('x1|held', items, null);

      expect(held.write).toHaveBeenCalledTimes(1);
      expect(held.write.mock.calls[0][0].writes[0].value.data).toBeNull();
      expect((await getCachedCatalog('x1|held'))?.data).toEqual(list());
      expect(await entryBytes('x1|held')).toBe(await entryBytes('x1|page'));
      const usage = await getCacheUsage();
      expect(usage.categories.catalog).toEqual({ bytes: 2 * await entryBytes('x1|page'), entries: 2 });
      expect(held.release).toHaveBeenCalledTimes(1);
      expect(cacheRecordRef(items)).toMatchObject({ store: CATALOG_STORE, key: 'x1|held' });
    });

    it('writes a companion list in the held list\'s transaction, after the list and its metadata', async () => {
      const items = list();
      const held = holdInWorker(items);
      const categories = [{ id: '1', name: 'Cat A' }];
      const companion: CatalogCompanion = { key: 'x1|vod_categories', data: categories, timestamp: Date.now() - 5 };
      const writes = await countCatalogWrites();
      try {
        await setCachedCatalog('x1|vod_all', items, null, undefined, undefined, { companion });
      } finally {
        writes.restore();
      }

      expect(writes.count).toBe(1);
      const request = held.write.mock.calls[0][0];
      expect(request.writes[0].value.key).toBe('x1|vod_all');
      expect(request.writes[1].value.category).toBe(cacheEntryMetaId(CATALOG_STORE, 'x1|vod_all'));
      expect(companion.settled).toBe('written');
      expect(await getCachedCatalog('x1|vod_categories'))
        .toMatchObject({ data: categories, timestamp: companion.timestamp });
      expect((await getCacheUsage()).categories.catalog).toEqual({
        bytes: await entryBytes('x1|vod_all') + await entryBytes('x1|vod_categories'), entries: 2,
      });
    });

    it('counts a companion whose expired copy a quota retry pruned as new', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await setCachedCatalog('x1|vod_categories', [{ id: '0' }], 1, undefined, undefined, { timestamp: Date.now() - 1000 });
        const items = list();
        let quota = true;
        holdInWorker(items, () => (quota ? (quota = false, 'quota_exceeded') : null));
        const companion: CatalogCompanion = {
          key: 'x1|vod_categories', data: [{ id: '1', name: 'Cat A' }], timestamp: Date.now(),
        };
        await setCachedCatalog('x1|vod_all', items, null, undefined, undefined, { companion });

        expect(companion.settled).toBe('written');
        expect((await getCachedCatalog('x1|vod_categories'))?.data).toEqual(companion.data);
        expect((await getCacheUsage()).categories.catalog).toEqual({
          bytes: await entryBytes('x1|vod_all') + await entryBytes('x1|vod_categories'), entries: 2,
        });
      } finally {
        warn.mockRestore();
      }
    });

    it('rolls back the page catalog and its charges if cloning the categories fails', async () => {
      const key = 'x1|vod_all';
      const original = list();
      await setCachedCatalog(key, original, null);
      const before = await getCacheUsage();
      const companion: CatalogCompanion = {
        key: 'x1|vod_categories', data: [{ name: () => 'invalid' }], timestamp: Date.now(),
      };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        expect(await setCachedCatalog(key, list().slice(1), null, undefined, undefined, { companion })).toBeNull();
        expect(companion.settled).toBeUndefined();
        expect((await getCachedCatalog(key))?.data).toEqual(original);
        expect((await getCacheUsage()).total).toEqual(before.total);
      } finally {
        warn.mockRestore();
      }
    });

    it('writes a companion list with a page write, unless a newer one is cached', async () => {
      const categories = [{ id: '1', name: 'Cat A' }];
      const companion: CatalogCompanion = { key: 'x1|vod_categories', data: categories, timestamp: Date.now() - 5 };
      const writes = await countCatalogWrites();
      try {
        await setCachedCatalog('x1|vod_all', list(), null, undefined, undefined, { companion });
      } finally {
        writes.restore();
      }
      expect(writes.count).toBe(1);
      expect((await getCachedCatalog('x1|vod_categories'))?.data).toEqual(categories);

      const newer = await setCachedCatalog('x1|series_categories', ['b'], null);
      const older: CatalogCompanion = { key: 'x1|series_categories', data: ['a'], timestamp: newer! - 1 };
      await setCachedCatalog('x1|series_all', list(), null, undefined, undefined, { companion: older });
      expect(older.settled).toBe('newer');
      expect(await setCachedCatalog('x1|series_categories', ['a'], null, undefined, undefined, { timestamp: newer! - 1 }))
        .toBeNull();
      expect(await getCachedCatalog('x1|series_categories')).toMatchObject({ data: ['b'], timestamp: newer });
      expect((await getCacheUsage()).categories.catalog.entries).toBe(4);
    });

    it('writes held playlist channels beside the page\'s EPG sources', async () => {
      const epg: EpgSource[] = [{ url: 'http://host/e', playlistIds: ['p1'], kind: 'm3u' }];
      // Other channels of the same size, so the held write is not a renewal.
      await setCachedPlaylist([channel('ch3'), channel('ch4')], epg, 1000, null);
      const pageBytes = await entryBytes('combined-v6', 'playlist-cache');
      const channels = [channel('ch1'), channel('ch2')];
      const held = holdInWorker(channels);

      await setCachedPlaylist(channels, epg, 1000, null);

      expect(held.write).toHaveBeenCalledTimes(1);
      const request = held.write.mock.calls[0][0];
      expect(request.field).toBe('data.channels');
      expect(request.writes[0].value.data).toMatchObject({ channels: null, epgSources: epg });
      expect(await getCachedPlaylist(null)).toEqual({
        channels: [channel('ch1'), channel('ch2')],
        epgSources: epg,
        timestamp: 1000,
      });
      expect(await entryBytes('combined-v6', 'playlist-cache')).toBe(pageBytes);
      expect(held.release).toHaveBeenCalledTimes(1);
    });

    it('measures, writes and reopens compact worker batches without rewriting an unchanged playlist', async () => {
      const channels = Array.from({ length: 2 * PLAYLIST_FIRST_CHUNK_SIZE }, (_, i) => channel(`ch${String(i)}`));
      const held = bindHeld(channels, holdBatches([channels.slice(0, 1500), channels.slice(1500)]));

      expect(await setCachedPlaylist(channels, [], 1000, null)).toBe(true);

      expect(held.measure).toHaveBeenCalledOnce();
      expect(held.write.mock.calls[0][0].chunkKeyPath).toBe('key');
      const db = (await openPersistenceDb())!;
      const store = db.transaction('playlist-cache').objectStore('playlist-cache');
      const [head, first, packed] = await requestResult(store.getAll());
      expect(head.key).toBe('combined-v6');
      expect(first.channels).toHaveLength(PLAYLIST_FIRST_CHUNK_SIZE);
      expect(packed.channels.flat).toBeInstanceOf(Array);
      expect(packed.channels.count).toBe(PLAYLIST_FIRST_CHUNK_SIZE);
      const bytes = await entryBytes(head.key, 'playlist-cache');
      expect(bytes).toBeLessThan(serializedBytes(channels));

      vi.resetModules();
      const cold = await import('./idb-cache');
      const loaded = (await cold.getCachedPlaylist(null))!;
      expect(loaded.channels).toEqual(channels);
      const ref = cold.cacheRecordRef(loaded.channels)!;
      const reader = new IdbSearchCacheReader(indexedDB);
      const readIndex = () => reader.read({ store: SEARCH_INDEX_STORE, key: sourceIndexKey(ref) }, 5000);
      const saved = localViews(await readIndex());
      expect(saved?.ends).toBeInstanceOf(Uint8Array);
      const index = parseSourceIndex(ref, saved)!;
      expect(sourceIndexValue(index, channels.length - 1, PLAYLIST_FIELD.tvgId)).toBe(channels[channels.length - 1].id);
      expect(await cold.setCachedPlaylist(channels, [], 2000, null)).toBe(true);
      expect(cold.cacheRecordRef(channels)).toEqual(ref);
      expect((await cold.getCachedPlaylist(null))?.timestamp).toBe(2000);
      expect(localViews(await readIndex())).toEqual(saved);

      const tx = db.transaction(CACHE_META_STORE, 'readwrite');
      tx.objectStore(CACHE_META_STORE).clear();
      await transactionDone(tx);
      vi.resetModules();
      const rebuilt = await import('./idb-cache');
      expect((await rebuilt.getCacheUsage()).categories.playlist).toEqual({ entries: 1, bytes });
    });

    it('lets the worker drop held channels whose scheduled write is cancelled', async () => {
      const channels = [channel('ch1')];
      const held = holdInWorker(channels);
      scheduleCachedPlaylist(channels);
      scheduleCachedPlaylist(channels);
      expect(held.release).not.toHaveBeenCalled();

      await clearCachedPlaylist();

      expect(held.release).toHaveBeenCalledTimes(1);
      await flushCacheWrites();
      expect(held.write).not.toHaveBeenCalled();
    });

    it('drops held channels whose refresh went stale or was replaced', async () => {
      const token = playlistCacheToken();
      await clearCachedPlaylist();
      const staleChannels = [channel('ch1')];
      const staleHeld = holdInWorker(staleChannels);
      scheduleCachedPlaylist(staleChannels, [], Date.now(), null, token);
      expect(staleHeld.release).toHaveBeenCalledTimes(1);

      const first = [channel('ch1')];
      const firstHeld = holdInWorker(first);
      scheduleCachedPlaylist(first);
      const second = [channel('ch2')];
      const secondHeld = holdInWorker(second);
      scheduleCachedPlaylist(second);
      expect(firstHeld.release).toHaveBeenCalledTimes(1);
      expect(secondHeld.release).not.toHaveBeenCalled();

      await flushCacheWrites();
      expect(firstHeld.write).not.toHaveBeenCalled();
      expect(secondHeld.write).toHaveBeenCalledTimes(1);
      expect(secondHeld.release).toHaveBeenCalledTimes(1);
      expect((await getCachedPlaylist(null))?.channels).toEqual([channel('ch2')]);
    });

    it('stores the source ids a scheduled write recorded', async () => {
      scheduleCachedPlaylist([channel('ch1')], [], Date.now(), null, playlistCacheToken(), ['p1']);

      await flushCacheWrites();
      expect((await getCachedPlaylist(null))?.sourceIds).toEqual(['p1']);
    });

    it('drops held channels whose worker write failed', async () => {
      const channels = [channel('ch1')];
      const held = holdInWorker(channels, () => 'failed');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      expect(await setCachedPlaylist(channels, [], 1000, null)).toBe(false);

      expect(held.release).toHaveBeenCalledTimes(1);
      expect(await getCachedPlaylist(null)).toBeNull();
      warn.mockRestore();
    });

    it('keeps a playlist a held refresh repeats, comparing the parser\'s values the worker would write', async () => {
      const epg: EpgSource[] = [{ url: 'http://host/e', playlistIds: ['p1'], kind: 'm3u' }];
      await setCachedPlaylist([channel('ch1'), channel('ch2')], epg, 1000, null);
      // The page renamed its copy; the worker holds the channels as parsed.
      const channels = [channel('ch1'), { ...channel('ch2'), name: 'Renamed', sourceName: 'Alpha' }];
      const held = holdInWorker(channels, undefined, false, false, [channel('ch1'), channel('ch2')]);

      expect(await setCachedPlaylist(channels, epg, 2000, null)).toBe(true);

      expect(held.write).not.toHaveBeenCalled();
      expect(held.release).toHaveBeenCalledTimes(1);
      expect(cacheRecordRef(channels)).toMatchObject({ timestamp: 1000 });
      expect(await getCachedPlaylist(null)).toMatchObject({
        timestamp: 2000, channels: [channel('ch1'), channel('ch2')],
      });
    });

    it('asks the worker for the size of channels it left unmeasured', async () => {
      const epg: EpgSource[] = [{ url: 'http://host/e', playlistIds: ['p1'], kind: 'm3u' }];
      // Other channels of the same size, so the held write is not a renewal.
      await setCachedPlaylist([channel('ch3'), channel('ch4')], epg, 1000, null);
      const pageBytes = await entryBytes('combined-v6', 'playlist-cache');
      const channels = [channel('ch1'), channel('ch2')];
      const held = holdInWorker(channels, undefined, false, true);

      await setCachedPlaylist(channels, epg, 1000, null);

      expect(held.measure).toHaveBeenCalledTimes(1);
      expect(held.write).toHaveBeenCalledTimes(1);
      expect(await entryBytes('combined-v6', 'playlist-cache')).toBe(pageBytes);
      expect((await getCacheUsage()).categories.playlist.bytes).toBe(pageBytes);
    });

    it('writes the page\'s channels when the worker lost them before measuring', async () => {
      const channels = [channel('ch1'), channel('ch2')];
      const held = holdInWorker(channels, undefined, false, true);
      releaseHeldValue(held.token);

      await setCachedPlaylist(channels, [], 1000, null);

      expect(held.write).not.toHaveBeenCalled();
      expect((await getCachedPlaylist(null))?.channels).toEqual(channels);
      expect((await getCacheUsage()).categories.playlist.bytes)
        .toBe(await entryBytes('combined-v6', 'playlist-cache'));
    });

    it('measures the page\'s own channels when the worker lost them', async () => {
      const epg: EpgSource[] = [{ url: 'http://host/e', playlistIds: ['p1'], kind: 'm3u' }];
      const channels = [channel('ch1'), channel('ch2')];
      const held = holdInWorker(channels);
      releaseHeldValue(held.token);
      // The page renames a channel after the worker measured them.
      Object.assign(channels[0], { name: 'Renamed channel', sourceName: channels[0].name });

      await setCachedPlaylist(channels, epg, 1000, null);

      const request = held.write.mock.calls[0][0];
      expect(request.field).toBe('data.channels');
      expect(channels).toHaveLength(2);
      expect((await getCachedPlaylist(null))?.channels).toEqual(channels);
      const heldBytes = await entryBytes('combined-v6', 'playlist-cache');
      await setCachedPlaylist([...channels], epg, 1000, null);
      expect(heldBytes).toBe(await entryBytes('combined-v6', 'playlist-cache'));
      expect((await getCacheUsage()).categories.playlist.bytes).toBe(heldBytes);
    });

    const guide = () => ({
      channels: { ch1: { name: 'Alpha', icon: '' } },
      programmes: { ch1: [{
        start: new Date(1000), stop: new Date(2000), title: 'Bravo', description: '', category: '', icon: '',
      }] },
    });

    it('stores a guide\'s filter lists as one string and reads them back', async () => {
      const filter = { ids: ['ch1', 'ch2'], names: ['alpha', 'bravo'], key: 'k1' };
      await setCachedEpg('http://host/f', guide(), filter, 1000, null);

      const db = await openPersistenceDb();
      const raw = await requestResult(
        db!.transaction('epg-cache', 'readonly').objectStore('epg-cache').get('http://host/f'),
      ) as { filter: Record<string, unknown> };
      expect(raw.filter).toEqual({ lists: expect.any(String), key: 'k1' });
      const read = (await getCachedEpg('http://host/f'))!.filter!;
      expect({ ids: read.ids, names: read.names, key: read.key }).toEqual(filter);
    });

    it('rejects a guide with unpacked filter lists in both readers and evicts it', async () => {
      await setCachedEpg('http://host/f', guide(), null, 1000, null);
      const db = await openPersistenceDb();
      const tx = db!.transaction('epg-cache', 'readwrite');
      const store = tx.objectStore('epg-cache');
      const raw = await requestResult(store.get('http://host/f')) as Record<string, unknown>;
      store.put({ ...raw, filter: { ids: ['ch1'], names: ['alpha'], key: 'k1' } });
      await transactionDone(tx);

      const worker = new IdbSearchCacheReader(indexedDB);
      expect(await worker.read({ store: 'epg-cache', key: 'http://host/f' }, 1200)).toBeNull();
      expect(await getCachedEpg('http://host/f')).toBeNull();
      await flushCacheWrites();
      expect(await requestResult(db!.transaction('epg-cache').objectStore('epg-cache').count())).toBe(0);
      expect((await getCacheUsage()).categories.epg).toEqual({ entries: 0, bytes: 0 });
    });

    it('does not wait for queued writes or evict a replacement when a guide filter is invalid', async () => {
      const url = 'http://host/f';
      await setCachedEpg(url, guide(), null, 1000, null);
      const db = (await openPersistenceDb())!;
      const tx = db.transaction('epg-cache', 'readwrite');
      const store = tx.objectStore('epg-cache');
      const raw = await requestResult(store.get(url));
      store.put({ ...raw, filter: { ids: [], names: [] } });
      await transactionDone(tx);

      const blocked = list();
      let finish!: (result: HeldWriteResult) => void;
      const write = vi.fn(() => new Promise<HeldWriteResult>(resolve => { finish = resolve; }));
      holdRecord(blocked, { bytes: serializedBytes(blocked), write, release: () => undefined });
      const writing = setCachedCatalog('x1|held', blocked);
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      const replacement = setCachedEpg(url, guide(), { ids: ['ch1'], names: [] }, 1000, null);
      const read = getCachedEpg(url);
      try {
        await expect(Promise.race([read, new Promise(resolve => setTimeout(resolve, 100, 'blocked'))]))
          .resolves.toBeNull();
      } finally {
        finish('written');
        await Promise.all([writing, replacement, read]);
        await flushCacheWrites();
      }
      expect((await getCachedEpg(url))?.filter?.ids).toEqual(['ch1']);
    });

    it('writes a held guide there, under the page\'s filter', async () => {
      const filter = { ids: ['ch1'], names: [] };
      await setCachedEpg('http://host/page', guide(), filter, 1000, null);
      const data = guide();
      const held = holdInWorker(data, undefined, false, false, packEpg(data));

      await setCachedEpg('http://host/held', data, filter, 1000, null);

      expect(held.write).toHaveBeenCalledTimes(1);
      const request = held.write.mock.calls[0][0];
      expect(request.field).toBe('data');
      expect(request.writes[0].value).toMatchObject({ data: null, filter: packEpgFilter(filter) });
      expect(await getCachedEpg('http://host/held')).toMatchObject({ data: guide(), filter });
      expect(await entryBytes('http://host/held', 'epg-cache'))
        .toBe(await entryBytes('http://host/page', 'epg-cache'));
      expect(held.release).toHaveBeenCalledTimes(1);
    });

    it('writes the page\'s guide when the worker no longer holds it', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const data = guide();
      const held = holdInWorker(data, undefined, false, true);
      releaseHeldValue(held.token);

      await setCachedEpg('http://host/held', data, null, 1000, null);

      expect(held.measure).toHaveBeenCalledTimes(1);
      expect(held.write).not.toHaveBeenCalled();
      expect((await getCachedEpg('http://host/held'))?.data).toEqual(guide());
      expect(warn.mock.calls.map(call => call.join(' ')).filter(line => line.includes('held.fallback')))
        .toEqual([expect.stringContaining('event=persistence.cache.held.fallback stage=measure category=epg outcome=page')]);
      warn.mockRestore();
    });

    it('reuses compressed pages if the worker loses the guide before writing it', async () => {
      const packed = packEpg(guide(), true);
      const data = await unpackEpgSliced(packed, async () => undefined, 10);
      const held = holdInWorker(data, undefined, false, false, packed);
      releaseHeldValue(held.token);
      const key = 'http://host/recover';
      await setCachedEpg(key, data, null, 1000, null);
      const worker = new IdbSearchCacheReader(indexedDB);
      expect((await worker.read({ store: 'epg-cache', key }, 1200))?.data).toEqual(packed);
      const db = (await openPersistenceDb())!;
      const tx = db.transaction('epg-cache', 'readwrite');
      tx.objectStore('epg-cache').delete([key, 0]);
      await transactionDone(tx);
      expect(await getCachedEpg(key)).toBeNull();
      await flushCacheWrites();
      await vi.waitFor(async () => {
        expect(await requestResult(db.transaction('epg-cache').objectStore('epg-cache').count(key))).toBe(0);
      });
    });

    it('packs the page\'s guide when the worker loses it during the write', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const data = guide();
      const held = holdInWorker(data, undefined, false, false, packEpg(data));
      releaseHeldValue(held.token);

      await setCachedEpg('http://host/held', data, null, 1000, null);

      expect(held.write).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.map(call => call.join(' ')).filter(line => line.includes('held.fallback')))
        .toEqual([expect.stringContaining('event=persistence.cache.held.fallback stage=write category=epg outcome=page')]);
      warn.mockRestore();
      expect((await getCachedEpg('http://host/held'))?.data).toEqual(guide());
    });

    it('writes the page copy when the worker no longer holds the list', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const items = list();
      const held = holdInWorker(items);
      releaseHeldValue(held.token);

      await setCachedCatalog('x1|held', items, null);

      expect(held.write).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.map(call => call.join(' ')).filter(line => line.includes('held.fallback')))
        .toEqual([expect.stringContaining('event=persistence.cache.held.fallback stage=write category=catalog outcome=page')]);
      warn.mockRestore();
      expect((await getCachedCatalog('x1|held'))?.data).toEqual(list());
      expect((await getCacheUsage()).categories.catalog.entries).toBe(1);
    });

    it('skips a list only the worker had once it is gone before its size is known', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const lost: never[] = [];
      const held = holdInWorker(lost, undefined, true, true);
      releaseHeldValue(held.token);

      expect(await setCachedCatalog('x1|lost', lost, null)).toBeNull();

      expect(held.write).not.toHaveBeenCalled();
      expect(warn.mock.calls.map(call => call.join(' ')).filter(line => line.includes('held.fallback')))
        .toEqual([expect.stringContaining('stage=measure category=catalog outcome=skipped')]);
      warn.mockRestore();
    });

    it('never stores an empty stand-in for a list only the worker had', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const lost: never[] = [];
      const held = holdInWorker(lost, undefined, true);
      releaseHeldValue(held.token);
      expect(await setCachedCatalog('x1|lost', lost, null)).toBeNull();
      expect(await getCachedCatalog('x1|lost')).toBeNull();

      const stand: never[] = [];
      holdInWorker(stand, undefined, true);
      const first = await setCachedCatalog('x1|stand', stand, null);
      expect(first).toEqual(expect.any(Number));
      // The worker's list is written, so the stand-in has nothing left to store.
      expect(await setCachedCatalog('x1|stand', stand, null)).toBeNull();
      expect((await getCachedCatalog('x1|stand'))?.timestamp).toBe(first);
      warn.mockRestore();
    });

    it('prunes and retries when the worker write runs out of quota', async () => {
      const items = list();
      let answers = 0;
      const held = holdInWorker(items, () => (answers++ ? null : 'quota_exceeded'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await setCachedCatalog('x1|vod_all', items, null);

      expect(held.write).toHaveBeenCalledTimes(2);
      expect(held.write.mock.calls[0][0].search).toBeDefined();
      expect(held.write.mock.calls[1][0].search).toBeUndefined();
      expect((await getCachedCatalog('x1|vod_all'))?.data).toEqual(list());
      expect(warn.mock.calls.some(call => call.join(' ').includes('event=persistence.cache.quota.exceeded'))).toBe(true);
      warn.mockRestore();
    });

    it('retries its own copy after a quota error without asking the worker again', async () => {
      const channels = [channel('ch1'), channel('ch2')];
      const held = holdInWorker(channels);
      releaseHeldValue(held.token);
      const put = IDBObjectStore.prototype.put;
      let failed = false;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore['put']>
      ) {
        if (this.name === 'playlist-cache' && !failed) {
          failed = true;
          throw new DOMException('full', 'QuotaExceededError');
        }
        return put.apply(this, args);
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await setCachedPlaylist(channels, [], 1000, null);
      spy.mockRestore();
      warn.mockRestore();

      expect(failed).toBe(true);
      expect(held.write).toHaveBeenCalledTimes(1);
      expect((await getCachedPlaylist(null))?.channels).toEqual(channels);
    });

    it('stores nothing when the worker write fails', async () => {
      const items = list();
      holdInWorker(items, () => 'failed');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await setCachedCatalog('x1|held', items, null);

      expect(await getCachedCatalog('x1|held')).toBeNull();
      expect((await getCacheUsage()).categories.catalog).toEqual({ bytes: 0, entries: 0 });
      warn.mockRestore();
    });
  });

  it('touches access metadata without rewriting a cached payload', async () => {
    await setCachedCatalog('x1|vod_all', Array.from({ length: 100 }, (_, index) => index));
    const db = await openPersistenceDb();
    expect(db).not.toBeNull();
    const beforeTx = db!.transaction(CATALOG_STORE, 'readonly');
    const before = await requestResult(beforeTx.objectStore(CATALOG_STORE).get('x1|vod_all'));

    expect(await getCachedCatalog('x1|vod_all')).not.toBeNull();
    await new Promise(resolve => setTimeout(resolve, 0));

    const afterTx = db!.transaction([CATALOG_STORE, CACHE_META_STORE], 'readonly');
    const after = await requestResult(afterTx.objectStore(CATALOG_STORE).get('x1|vod_all'));
    const access = await requestResult(
      afterTx.objectStore(CACHE_META_STORE).get('entry:catalog-cache:x1|vod_all'),
    );
    expect(after).toEqual(before);
    expect(access).toMatchObject({
      store: CATALOG_STORE,
      key: 'x1|vod_all',
    });
  });

  it('counts a metadata hit for eviction without a separate write', async () => {
    const key = 'x1|metadata_touch';
    const other = 'x1|other';
    const value = ['a'.repeat(400_000)];
    await setCachedCatalog(key, value);
    await setCachedCatalog(other, value);
    const db = (await openPersistenceDb())!;
    const metaId = `entry:catalog-cache:${key}`;
    const stale = db.transaction(CACHE_META_STORE, 'readwrite');
    const meta = await requestResult(stale.objectStore(CACHE_META_STORE).get(metaId)) as { lastAccessedAt: number };
    await requestResult(stale.objectStore(CACHE_META_STORE).put({ ...meta, lastAccessedAt: 1 }));

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
    try {
      expect(await getCachedCatalogMetadata(key)).not.toBeNull();
      await flushCacheWrites();
    } finally {
      clock.mockRestore();
    }

    const after = await requestResult(
      db.transaction(CACHE_META_STORE, 'readonly').objectStore(CACHE_META_STORE).get(metaId),
    ) as { lastAccessedAt: number };
    expect(after.lastAccessedAt).toBe(1);
    await withQuota(quotaForBudget(1_000_000), 0, () => setCachedSubtitle('s1', 'x'.repeat(250_000)));
    expect(await getCachedCatalogMetadata(other)).toBeNull();
    expect(await getCachedCatalogMetadata(key)).not.toBeNull();
  });

  it('keeps accounting correct when pruning the record being updated', async () => {
    await setCachedSubtitle('subdl:4', 'WEBVTT\n\nold');
    await withQuota(100, 0, async () => {
      await setCachedSubtitle('subdl:4', 'WEBVTT\n\nreplacement');
    });

    const usage = await getCacheUsage();
    expect(usage.categories.subtitle.entries).toBe(1);
    expect(usage.total.entries).toBe(1);
  });

  describe('search index records', () => {
    const MiB = 1024 * 1024;
    const candidate = (key: string, bytes: number, timestamp = 1) => ({
      key: `catalog-cache|${key}|${String(timestamp)}|v1`,
      prefix: `catalog-cache|${key}|`,
      bytes,
    });

    async function seedSource(key: string, timestamp = 1): Promise<void> {
      const now = vi.spyOn(Date, 'now').mockReturnValue(timestamp);
      try {
        await setCachedCatalog(key, [key], null);
      } finally {
        now.mockRestore();
      }
    }

    let sourceBytes = 0;
    beforeEach(async () => {
      await seedSource('x1|vod_all');
      await seedSource('x1|series_all');
      sourceBytes = (await getCacheUsage()).total.bytes;
    });

    async function writeIndex(key: string, extra: object = {}): Promise<void> {
      const db = (await openPersistenceDb())!;
      const tx = db.transaction(SEARCH_INDEX_STORE, 'readwrite');
      tx.objectStore(SEARCH_INDEX_STORE).put({ key, text: 'alpha', ...extra });
      await transactionDone(tx);
    }

    async function storedIndexKeys(): Promise<string[]> {
      const db = (await openPersistenceDb())!;
      const tx = db.transaction(SEARCH_INDEX_STORE, 'readonly');
      return await requestResult(tx.objectStore(SEARCH_INDEX_STORE).getAllKeys()) as string[];
    }

    it.each(['initial', 'catalog', 'playlist', 'epg', 'search'] as const)(
      'invalidates only outdated sources and their indexes on a %s format change',
      async change => {
        const db = (await openPersistenceDb())!;
        const guide = 'http://host/e';
        await setCachedPlaylist([channel('ch1')], []);
        await setCachedEpg(guide, { channels: {}, programmes: {} }, null, 1, null);
        await setCachedStreamMime('http://host/live', 'video/mp2t');
        await setCachedCatalog('x1|series_all', Array.from({ length: CATALOG_CHUNK_SIZE + 1 }, (_, i) => i));
        const movie = candidate('x1|vod_all', MiB);
        const epg = { key: `epg-cache|${guide}|1|v1`, prefix: `epg-cache|${guide}|`, bytes: 2 * MiB };
        for (const entry of [movie, epg]) {
          const reservation = await reserveSearchIndex(entry);
          await writeIndex(entry.key, reservation!.fields);
          await settleSearchIndex(entry.key, reservation!, true);
        }
        const users = [...USER_DATA_STORES, USER_META_STORE];
        const tx = db.transaction([CACHE_META_STORE, ...users], 'readwrite');
        const formats = change === 'initial' ? undefined : { ...CACHE_FORMAT, [change]: CACHE_FORMAT[change] - 1 };
        tx.objectStore(CACHE_META_STORE).put({ category: 'entry-index', version: 1, formats });
        for (const store of users) tx.objectStore(store).put({ key: 'u1', value: store });
        await transactionDone(tx);

        vi.resetModules();
        const fresh = await import('./idb-cache');
        const catalogChanged = change === 'catalog' || change === 'initial';
        expect(!!await fresh.getCachedPlaylist()).toBe(change !== 'initial' && change !== 'playlist');
        expect(!!await fresh.getCachedEpg(guide)).toBe(change !== 'initial' && change !== 'epg');
        expect(!!await fresh.getCachedCatalogMetadata('x1|series_all')).toBe(!catalogChanged);
        expect(!!await fresh.getCachedCatalog('x1|vod_all')).toBe(!catalogChanged);
        expect(await fresh.getCachedStreamMime('http://host/live')).toBe('video/mp2t');
        const kept = change === 'initial' || change === 'search' ? []
          : [movie, epg].filter(entry => entry === movie ? !catalogChanged : change !== 'epg');
        expect(await storedIndexKeys()).toEqual(kept.map(entry => entry.key));
        const usage = await fresh.getCacheUsage();
        expect(usage.categories.search).toEqual({
          bytes: kept.reduce((sum, entry) => sum + entry.bytes, 0), entries: kept.length,
        });
        expect(usage.categories.catalog.entries).toBe(catalogChanged ? 1 : 3);
        if (catalogChanged) {
          expect(await requestResult(db.transaction(CATALOG_STORE).objectStore(CATALOG_STORE).count())).toBe(0);
        }
        const read = db.transaction(users);
        await Promise.all(users.map(async store => {
          expect(await requestResult(read.objectStore(store).get('u1'))).toEqual({ key: 'u1', value: store });
        }));
        const cleanup = db.transaction(users, 'readwrite');
        for (const store of users) cleanup.objectStore(store).delete('u1');
        await transactionDone(cleanup);
        await fresh.setCachedCatalog('x1|vod_all', ['new']);
        vi.resetModules();
        const reopened = await import('./idb-cache');
        expect((await reopened.getCachedCatalog('x1|vod_all'))?.data).toEqual(['new']);
      },
    );

    it('accounts for a reserved index in its own category', async () => {
      const reservation = await reserveSearchIndex(candidate('x1|vod_all', MiB));
      expect(reservation?.fields).toMatchObject({ cacheCategory: 'search', byteSize: MiB });
      await writeIndex(candidate('x1|vod_all', MiB).key, reservation!.fields);
      await settleSearchIndex(candidate('x1|vod_all', MiB).key, reservation!, true);

      const usage = await getCacheUsage();
      expect(usage.categories.search).toEqual({ bytes: MiB, entries: 1 });
      expect(usage.total).toEqual({ bytes: sourceBytes + MiB, entries: 3 });
      expect(await storedIndexKeys()).toEqual([candidate('x1|vod_all', MiB).key]);
    });

    it('skips an index larger than its share of the room left', async () => {
      // The 384 MiB budget: 10% is 38.4 MiB.
      const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      expect(await reserveSearchIndex(candidate('x1|vod_all', 39 * MiB))).toBeNull();
      expect(info.mock.calls.map(call => call.join(' '))).toContainEqual(expect.stringContaining(
        `event=search.index.persist.skipped reason=budget bytes=${String(39 * MiB)} roomBytes=${String(384 * MiB - sourceBytes)}`,
      ));
      info.mockRestore();
      expect(await reserveSearchIndex(candidate('x1|vod_all', 38 * MiB))).not.toBeNull();
      // Reserved bytes shrink the room for the next index.
      expect(await reserveSearchIndex(candidate('x1|series_all', 35 * MiB))).toBeNull();
      expect((await getCacheUsage()).categories.search.entries).toBe(1);
    });

    it('measures the room against the origin quota as well', async () => {
      await withQuota(100 * MiB, 75 * MiB, async () => {
        // 80% of quota leaves 5 MiB; 10% of that is 0.5 MiB.
        expect(await reserveSearchIndex(candidate('x1|vod_all', MiB))).toBeNull();
        expect(await reserveSearchIndex(candidate('x1|vod_all', MiB / 4))).not.toBeNull();
      });
    });

    it('replaces the older index of the same source', async () => {
      const old = candidate('x1|vod_all', MiB);
      const reservation = await reserveSearchIndex(old);
      expect(reservation?.evicted).toBe(0);
      await writeIndex(old.key, reservation!.fields);
      await writeIndex('catalog-cache|x1|vod_all|untracked|v1');
      await writeIndex('catalog-cache|x1|series_all|0|v1');
      await seedSource('x1|vod_all', 2);

      expect((await reserveSearchIndex(candidate('x1|vod_all', 2 * MiB, 2)))?.evicted).toBe(1);

      // The older index is gone even when the new one does not fit.
      const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      expect(await reserveSearchIndex(candidate('x1|vod_all', 39 * MiB, 2))).toBeNull();
      expect(info.mock.calls.map(call => call.join(' '))).toContainEqual(expect.stringMatching(
        /event=search\.index\.persist\.skipped reason=budget bytes=\d+ roomBytes=\d+ evicted=1$/,
      ));
      info.mockRestore();
      expect(await storedIndexKeys()).toEqual(['catalog-cache|x1|series_all|0|v1']);
      expect((await getCacheUsage()).categories.search).toEqual({ bytes: 0, entries: 0 });
    });

    it('evicts index records before any source data', async () => {
      const reservation = await reserveSearchIndex(candidate('x1|vod_all', 8 * MiB));
      await writeIndex(candidate('x1|vod_all', 0).key, reservation!.fields);
      await setCachedStreamMime('http://host/live', 'video/mp2t');
      await setCachedSubtitle('subdl:1', 'WEBVTT\n\nkept');
      const used = (await getCacheUsage()).total.bytes;

      // A budget that fits everything but the index, with room for the pruning margin.
      await withQuota(quotaForBudget(used - 2 * MiB), 0, async () => {
        await setCachedCatalog('x1|vod_categories', ['a']);
      });

      expect(await storedIndexKeys()).toEqual([]);
      expect((await getCacheUsage()).categories.search.entries).toBe(0);
      expect(await getCachedSubtitle('subdl:1')).toBe('WEBVTT\n\nkept');
      expect(await getCachedCatalog('x1|vod_categories')).not.toBeNull();
    });

    it('gives the room back when the write failed', async () => {
      const reservation = await reserveSearchIndex(candidate('x1|vod_all', MiB));
      await settleSearchIndex(candidate('x1|vod_all', MiB).key, reservation!, false);
      expect((await getCacheUsage()).categories.search).toEqual({ bytes: 0, entries: 0 });
    });

    it('removes an index whose write raced a cache clear', async () => {
      const reservation = await reserveSearchIndex(candidate('x1|vod_all', MiB));
      await clearAllCachedData();
      await writeIndex(candidate('x1|vod_all', MiB).key, reservation!.fields);
      await settleSearchIndex(candidate('x1|vod_all', MiB).key, reservation!, true);

      expect(await storedIndexKeys()).toEqual([]);
      expect((await getCacheUsage()).categories.search).toEqual({ bytes: 0, entries: 0 });
    });

    it('reserves nothing once a clear started after the request', async () => {
      const pending = reserveSearchIndex(candidate('x1|vod_all', MiB));
      const cleared = clearAllCachedData();
      // The reservation was queued first, so it lands before the clear wipes it.
      await pending;
      await cleared;
      expect((await getCacheUsage()).categories.search.entries).toBe(0);
      expect(await storedIndexKeys()).toEqual([]);
    });

    it('goes with its source store when that store is cleared', async () => {
      await setCachedEpg('http://host/e', { channels: {}, programmes: {} } as never, null, 1, null);
      const epg = {
        key: 'epg-cache|http://host/e|1|v1',
        prefix: 'epg-cache|http://host/e|',
        bytes: 2 * MiB,
      };
      for (const entry of [candidate('x1|vod_all', MiB), candidate('x1|series_all', MiB), epg]) {
        const reservation = await reserveSearchIndex(entry);
        await writeIndex(entry.key, reservation!.fields);
        await settleSearchIndex(entry.key, reservation!, true);
      }

      await clearCachedCatalog();
      expect(await storedIndexKeys()).toEqual([epg.key]);
      let usage = await getCacheUsage();
      expect(usage.categories.search).toEqual({ bytes: 2 * MiB, entries: 1 });
      expect(usage.categories.catalog.entries).toBe(0);
      expect(usage.total.entries).toBe(2);

      await clearCachedEpg();
      expect(await storedIndexKeys()).toEqual([]);
      usage = await getCacheUsage();
      expect(usage.categories.search).toEqual({ bytes: 0, entries: 0 });
      expect(usage.total).toEqual({ bytes: 0, entries: 0 });
    });

    it('removes an index whose write raced a clear of its source', async () => {
      const reservation = await reserveSearchIndex(candidate('x1|vod_all', MiB));
      await clearCachedCatalog();
      await writeIndex(candidate('x1|vod_all', MiB).key, reservation!.fields);
      await settleSearchIndex(candidate('x1|vod_all', MiB).key, reservation!, true);

      expect(await storedIndexKeys()).toEqual([]);
      expect((await getCacheUsage()).categories.search).toEqual({ bytes: 0, entries: 0 });
    });

    it('skips an index built from a record that was cleared or replaced', async () => {
      const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await seedSource('x1|vod_all', 2);
      expect(await reserveSearchIndex(candidate('x1|vod_all', MiB, 1))).toBeNull();
      await clearCachedCatalog();
      expect(await reserveSearchIndex(candidate('x1|series_all', MiB))).toBeNull();
      expect(info.mock.calls.map(call => call.join(' ')).filter(line =>
        line.includes('event=search.index.persist.skipped '))).toEqual([
        expect.stringMatching(/reason=source_changed bytes=\d+$/),
        expect.stringMatching(/reason=source_changed bytes=\d+$/),
      ]);
      info.mockRestore();
      expect((await getCacheUsage()).categories.search.entries).toBe(0);
    });

    it('is emptied by a full cache clear', async () => {
      const reservation = await reserveSearchIndex(candidate('x1|vod_all', MiB));
      await writeIndex(candidate('x1|vod_all', MiB).key, reservation!.fields);
      await clearAllCachedData();
      expect(await storedIndexKeys()).toEqual([]);
    });

    it('notifies listeners once a scheduled playlist write lands', async () => {
      const listener = vi.fn();
      const stop = onPlaylistCacheWritten(listener);
      try {
        await setCachedPlaylist([channel('ch1')], [], Date.now(), null);
        expect(listener).not.toHaveBeenCalled();
        vi.useFakeTimers();
        scheduleCachedPlaylist([channel('ch1')], [], Date.now(), null, playlistCacheToken());
        await vi.runAllTimersAsync();
        vi.useRealTimers();
        await flushCacheWrites();
        await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
      } finally {
        vi.useRealTimers();
        stop();
      }
    });
  });
});

it('stores paged guides atomically, rejects missing blocks and clears them on replacement', async () => {
  const { XmltvBlocks } = await import('../parsers/xmltv-blocks');
  const sink = new XmltvBlocks();
  for (let i = 0; i < 1200; i++) {
    sink.programme('c' + String(i), {
      title: 'item' + String(i), description: 'details', category: '', icon: '',
      start: new Date(10000), stop: new Date(20000),
    });
  }
  const data = sink.finish({ channels: {}, programmes: {} });
  const db = (await openPersistenceDb())!;
  const key = 'http://host/guide';
  const store = 'epg-cache';
  const worker = new IdbSearchCacheReader(indexedDB);
  const count = () => requestResult(db.transaction(store).objectStore(store).count());
  await worker.write(store, { url: key, timestamp: 10, data }, 1200);
  expect(await count()).toBeGreaterThan(1);
  expect((await worker.read({ store, key }, 1200))?.data).toEqual(data);
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).delete([key, 0]);
  await transactionDone(tx);
  expect(await worker.read({ store, key }, 1200)).toBeNull();
  await worker.write(store, { url: key, timestamp: 11, data: packEpg({ channels: {}, programmes: {} }) }, 1200);
  expect(await count()).toBe(1);
});

it('keeps existing version 3 guide data available across the paged format upgrade', async () => {
  const key = 'http://host/previous';
  const data = packEpg({ channels: { ch1: { name: 'Alpha', icon: '' } }, programmes: {} });
  const worker = new IdbSearchCacheReader(indexedDB);
  await openPersistenceDb();
  await worker.write('epg-cache', { url: key, timestamp: 1, data: { ...data, format: 'epg-packed-v3' } }, 1200);
  expect((await worker.read({ store: 'epg-cache', key }, 1200))?.data).toEqual(data);
});

it('protects the previous guide across two failed quota writes', async () => {
  const key = 'http://host/guide';
  const data = { channels: {}, programmes: {} };
  await setCachedEpg(key, data, null, 1, null);
  const put = IDBObjectStore.prototype.put;
  let calls = 0;
  const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>
  ) {
    if (this.name === 'epg-cache') {
      calls++;
      throw new DOMException('full', 'QuotaExceededError');
    }
    return put.apply(this, args);
  });
  try {
    expect(await setCachedEpg(key, data, null, 2, null)).toBeNull();
  } finally {
    spy.mockRestore();
  }
  expect(calls).toBe(2);
  expect((await getCachedEpg(key))?.timestamp).toBe(1);
});

it.each([false, true])('discards damaged guide payloads without evicting a concurrent replacement (%s)', async replace => {
  const key = 'http://host/corrupt';
  const store = 'epg-cache';
  const data = await unpackEpgSliced(packEpg({
    channels: {}, programmes: {
      c1: [{ title: 'Alpha', start: new Date(0), stop: new Date(1), description: '', category: '', icon: '' }],
    },
  }, true), async () => undefined, 10);
  await setCachedEpg(key, data, null, 1000, null);
  const db = (await openPersistenceDb())!;
  const tx = db.transaction(store, 'readwrite');
  const records = tx.objectStore(store);
  const entry = records.get(key);
  entry.onsuccess = () => {
    entry.result.data.programmeCount++;
    records.put(entry.result);
  };
  await transactionDone(tx);
  const read = getCachedEpg(key);
  if (replace) await setCachedEpg(key, data, null, 2000, null);
  const restored = await read;
  if (replace) expect([null, 2000]).toContain(restored?.timestamp ?? null);
  else expect(restored).toBeNull();
  await flushCacheWrites();
  const count = await requestResult(db.transaction(store).objectStore(store).count(key));
  expect(count).toBe(replace ? 1 : 0);
  if (replace) expect((await getCachedEpg(key))?.timestamp).toBe(2000);
});
