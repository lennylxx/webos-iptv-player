// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SeriesItem, VodItem } from '../types';
import { PageBlockCache, type PagedDataSource, type PageResult } from './paged-data-source';
import { CATALOG_CHUNK_SIZE as size, CATEGORY_PAGE_THRESHOLD } from './catalog-chunks';
import * as cache from './idb-cache';
import { clearCachedCatalog, getCachedCatalog, getCachedCatalogMetadata, setCachedCatalog } from './idb-cache';
import { CACHE_META_STORE, CATALOG_STORE, openPersistenceDb, requestResult, transactionDone } from './idb-database';
import { CATALOG_PAGE_SIZE, openMovieCategory, openSeriesCategory } from './catalog-pages';
import { PageNavigator } from './page-navigator';
import { holdRecord, type HeldWriteResult } from './held-records';
import { serializedBytes } from '../utils/serialized-bytes';
import { IdbSearchCacheReader } from '../workers/search-cache-reader';

const account = 'x1';
const category = 'c1';
const key = `${account}|vod_streams|${category}`;
const seriesKey = `${account}|series|${category}`;
const pagedCount = CATEGORY_PAGE_THRESHOLD + 1;

function movies(count = pagedCount, accountId = account): VodItem[] {
  return Array.from({ length: count }, (_, i) => ({
    accountId, streamId: String(i + 1), name: `Title ${i}`, categoryId: category,
    rating: '7', poster: '', containerExtension: 'mp4',
  }));
}

async function open(accountId = account) {
  const snapshot = await openMovieCategory(accountId, category);
  if (snapshot.status !== 'ready') throw new Error(`Unexpected snapshot state: ${snapshot.status}`);
  return snapshot;
}

async function collect<T>(source: PagedDataSource<T>): Promise<T[]> {
  const rows: T[] = [];
  for (let i = 0; i < source.count; i += CATALOG_PAGE_SIZE) {
    const page = await source.readRange(i, CATALOG_PAGE_SIZE);
    if (page.status !== 'ok') throw new Error(`Unexpected page state: ${page.status}`);
    rows.push(...page.rows);
  }
  return rows;
}

describe('page block cache', () => {
  it('enforces the byte limit and serves oversized blocks without displacing smaller ones', async () => {
    const blocks = new PageBlockCache<string>(3, 10);
    const load = vi.fn(async (index: number) => ['aaa', 'bbb', 'cccc', 'oversized'][index]);
    const read = async (index: number) => {
      const part = blocks.acquire('v1', index, () => load(index));
      const value = await part.result;
      blocks.remember('v1', index, value);
      part.release?.();
      return value;
    };
    for (const index of [0, 1, 3, 3, 0, 1, 2, 2, 1]) await read(index);
    expect(load.mock.calls.map(([index]) => index)).toEqual([0, 1, 3, 3, 2, 1]);
  });

  it('evicts speculative blocks first and promotes only foreground hits', async () => {
    const blocks = new PageBlockCache<string>(3, 100);
    const load = vi.fn(async (index: number) => String(index));
    async function read(index: number, prefetch = false) {
      const part = blocks.acquire('v1', index, () => load(index));
      blocks.remember('v1', index, await part.result, prefetch);
      part.release?.();
    }
    await read(0);
    await read(1, true);
    await read(2);
    await read(1, true);
    await read(3);
    await read(0);
    await read(1, true);
    await read(1);
    await read(4);
    await read(1);
    expect(load.mock.calls.map(([index]) => index)).toEqual([0, 1, 2, 3, 1, 4]);
  });

  it('keeps foreground blocks if a speculative block cannot fit beside the current block', async () => {
    const blocks = new PageBlockCache<string>(3, 12);
    blocks.remember('v1', 0, 'one');
    blocks.remember('v1', 1, 'two');
    blocks.remember('v1', 2, 'oversized', true);
    const load = vi.fn(async () => 'miss');
    for (const index of [0, 1]) {
      const read = blocks.acquire('v1', index, load);
      expect(await read.result).toBe(index ? 'two' : 'one');
      read.release?.();
    }
    expect(load).not.toHaveBeenCalled();
  });

  it('retries failed blocks before prior readers release and keeps the new read shared', async () => {
    const blocks = new PageBlockCache<string>(3, 10);
    const failed = vi.fn(async () => { throw new Error('read failed'); });
    const a = blocks.acquire('v1', 0, failed);
    const b = blocks.acquire('v1', 0, failed);
    await expect(Promise.all([a.result, b.result])).rejects.toThrow('read failed');
    expect(failed).toHaveBeenCalledOnce();
    const retry = blocks.acquire('v1', 0, async () => 'new');
    expect(await retry.result).toBe('new');
    a.release?.();
    b.release?.();
    const other = blocks.acquire('v1', 0, async () => 'duplicate');
    expect(await other.result).toBe('new');
    other.release?.();
    retry.release?.();
  });

  it('does not detach a replacement when an earlier read fails after a clear', async () => {
    const blocks = new PageBlockCache<string>(3, 10);
    let fail!: (error: Error) => void;
    const old = blocks.acquire('v1', 0, () => new Promise((_, reject) => { fail = reject; }));
    blocks.clear();
    const fresh = blocks.acquire('v1', 0, async () => 'new');
    fail(new Error('late failure'));
    await expect(old.result).rejects.toThrow('late failure');
    old.release?.();
    const other = blocks.acquire('v1', 0, async () => 'duplicate');
    expect(await other.result).toBe('new');
    other.release?.();
    fresh.release?.();
  });
});

describe('catalog pages', () => {
  beforeEach(async () => { await clearCachedCatalog(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('pages only oversized categories and drops the blocks on a smaller replacement', async () => {
    const data = movies(CATEGORY_PAGE_THRESHOLD);
    await setCachedCatalog(key, data);
    expect(await openMovieCategory(account, category)).toEqual({ status: 'unpaged' });
    const flatBytes = (await cache.getCacheUsage()).categories.catalog.bytes;
    data.push({ ...data[0], streamId: 'last', genre: 'g2 / g3' });
    data[0].genre = 'g1, g2';
    const timestamp = await setCachedCatalog(key, data);
    expect((await cache.getCacheUsage()).categories.catalog.bytes).toBeLessThan(flatBytes);
    const all = vi.spyOn(IDBObjectStore.prototype, 'getAll');
    const source = await open();
    expect(source.count).toBe(data.length);
    expect(source.genres).toEqual(['g1', 'g2', 'g3']);
    expect(source.timestamp).toBe(timestamp);
    expect(await source.readRange(size - 1, 3)).toEqual({ status: 'ok', rows: data.slice(size - 1, size + 2) });
    expect(await source.readRange(data.length - 1, 1)).toEqual({ status: 'ok', rows: data.slice(-1) });
    expect(all).not.toHaveBeenCalled();
    expect((await getCachedCatalog(key))?.data).toEqual(data);
    const reader = new IdbSearchCacheReader(indexedDB);
    expect(await reader.count({ store: CATALOG_STORE, key }, 5000)).toBe(1);
    expect((await reader.read({ store: CATALOG_STORE, key }, 5000))?.data).toEqual(data);
    await setCachedCatalog(key, data.slice(0, 3));
    expect(await source.readRange(0, 1)).toEqual({ status: 'stale' });
    source.close();
    const db = (await openPersistenceDb())!;
    expect(await requestResult(db.transaction(CATALOG_STORE).objectStore(CATALOG_STORE).count())).toBe(1);
    expect((await getCachedCatalog(key))?.data).toEqual(data.slice(0, 3));
  });

  it.each(['accountId', 'streamId'])('rejects a broken category %s on both a page and a full read', async field => {
    const rows = movies();
    rows[size] = { ...rows[size], [field]: field === 'accountId' ? 'x2' : '' };
    await setCachedCatalog(key, rows);
    const source = await open();
    expect(await source.readRange(size, 1)).toEqual({ status: 'cacheMiss' });
    source.close();
    await cache.flushCacheWrites();
    expect(await getCachedCatalogMetadata(key)).toBeNull();
    await setCachedCatalog(key, rows);
    expect(await getCachedCatalog(key)).toBeNull();
    expect(await getCachedCatalogMetadata(key)).toBeNull();
  });

  it('reads a small category without scanning the chunk range', async () => {
    const rows = movies(4);
    await setCachedCatalog(key, rows);
    const all = vi.spyOn(IDBObjectStore.prototype, 'getAll');
    expect((await getCachedCatalog(key))?.data).toEqual(rows);
    expect(all).not.toHaveBeenCalled();
  });

  it('preserves series fields and renewed freshness on a paged category after a metadata rebuild', async () => {
    const rows = movies().map(({ streamId, containerExtension: _ext, ...item }) => ({
      ...item, seriesId: streamId, genre: 'g1', year: 2021,
    }));
    const timestamp = (await setCachedCatalog(seriesKey, rows))!;
    const freshSince = timestamp + 100;
    await cache.setCachedCatalogState(seriesKey, timestamp, { complete: true, freshSince, refreshAfter: freshSince + 5000 });
    const bytes = (await cache.getCacheUsage()).categories.catalog.bytes;
    const db = (await openPersistenceDb())!;
    const tx = db.transaction(CACHE_META_STORE, 'readwrite');
    tx.objectStore(CACHE_META_STORE).delete('entry-index');
    await transactionDone(tx);
    vi.resetModules();
    const cold = await import('./idb-cache');
    expect((await cold.getCacheUsage()).categories.catalog.bytes).toBe(bytes);
    const source = await openSeriesCategory(account, category);
    if (source.status !== 'ready') throw new Error(source.status);
    expect(source.state?.freshSince).toBe(freshSince);
    expect(await source.readRange(size, 1)).toEqual({ status: 'ok', rows: [rows[size]] });
    await clearCachedCatalog();
    expect(await source.readRange(size, 1)).toEqual({ status: 'stale' });
    source.close();
  });

  it('stores compact movie blocks without losing optional fields or delimiter characters', async () => {
    const key = `${account}|vod_all`;
    const data = movies(size + 3);
    data[0].name = 'Alpha|Bravo';
    data[1].genre = 'g1|g2';
    data[2].backdrop = 'http://host/a';
    data[2].year = 2020;
    data[3].addedAt = 123;
    data[size - 1].rating = '';
    const timestamp = await setCachedCatalog(key, data);
    const db = (await openPersistenceDb())!;
    const block = await requestResult(db.transaction(CATALOG_STORE).objectStore(CATALOG_STORE).get([key, 0]));
    expect(serializedBytes(block)).toBeLessThan(serializedBytes(data) / 2);
    const bytes = (await cache.getCacheUsage()).categories.catalog.bytes;
    expect(bytes).toBeLessThan(serializedBytes(data) / 2);
    const reader = new IdbSearchCacheReader(indexedDB);
    expect((await reader.read({ store: CATALOG_STORE, key }, 5000))?.data).toStrictEqual(data);
    const loaded = await getCachedCatalog<VodItem[]>(key);
    expect(loaded?.data).toStrictEqual(data);
    expect(cache.cacheRecordRef(loaded!.data)).toEqual({ store: CATALOG_STORE, key, timestamp });
  });

  it('charges exactly the same bytes after rebuilding a highly repetitive catalog', async () => {
    const key = `${account}|vod_all`;
    const data = movies(size + 1);
    for (const item of data) item.name = 'Alpha';
    await setCachedCatalog(key, data);
    const bytes = (await cache.getCacheUsage()).categories.catalog.bytes;
    const db = (await openPersistenceDb())!;
    const tx = db.transaction(CACHE_META_STORE, 'readwrite');
    tx.objectStore(CACHE_META_STORE).clear();
    await transactionDone(tx);
    vi.resetModules();
    const cold = await import('./idb-cache');
    expect((await cold.getCacheUsage()).categories.catalog.bytes).toBe(bytes);
  });

  it.each(['short', 'long'])('rejects a %s text column in both the worker and a paged read', async length => {
    await setCachedCatalog(key, movies());
    const db = (await openPersistenceDb())!;
    const block = await requestResult(db.transaction(CATALOG_STORE).objectStore(CATALOG_STORE).get([key, 0]));
    block.columns.name = length === 'short' ? 'short|column' : `${block.columns.name}|extra`;
    const tx = db.transaction(CATALOG_STORE, 'readwrite');
    tx.objectStore(CATALOG_STORE).put(block);
    await transactionDone(tx);
    const reader = new IdbSearchCacheReader(indexedDB);
    expect(await reader.read({ store: CATALOG_STORE, key }, 5000)).toBeNull();
    expect(await (await open()).readRange(0, 1)).toEqual({ status: 'cacheMiss' });
    await cache.flushCacheWrites();
    expect(await getCachedCatalogMetadata(key)).toBeNull();
  });

  it('reads only the requested blocks in physical order, including a partial last page', async () => {
    const lastBlock = Math.ceil(CATEGORY_PAGE_THRESHOLD / size);
    const data = movies(lastBlock * size + 3);
    await setCachedCatalog(key, data);
    const get = vi.spyOn(IDBObjectStore.prototype, 'get');
    const all = vi.spyOn(IDBObjectStore.prototype, 'getAll');
    const keys = () => get.mock.calls.filter((_, i) => (get.mock.contexts[i] as IDBObjectStore).name === CATALOG_STORE)
      .map(([id]) => id);
    const snapshot = await open();
    expect(snapshot.count).toBe(data.length);
    expect(keys()).toEqual([[key, -1]]);
    get.mockClear();
    expect(await snapshot.readRange(size + 1, 1)).toEqual({ status: 'ok', rows: [data[size + 1]] });
    expect(keys()).toEqual([[key, -1], [key, 1]]);
    get.mockClear();
    expect(await snapshot.readRange(size - 2, 5)).toEqual({ status: 'ok', rows: data.slice(size - 2, size + 3) });
    expect(keys()).toEqual([[key, -1], [key, 0]]);
    get.mockClear();
    expect(await snapshot.readRange(lastBlock * size, CATALOG_PAGE_SIZE)).toEqual({ status: 'ok', rows: data.slice(-3) });
    expect(keys()).toEqual([[key, -1], [key, lastBlock]]);
    expect(await snapshot.readRange(0, 1)).toEqual({ status: 'ok', rows: [data[0]] });
    expect(all).not.toHaveBeenCalled();
  });

  it('hands a cold block to a queued jump and rechecks the header before delivering it', async () => {
    const data = movies();
    await setCachedCatalog(key, data);
    const snapshot = await open();
    const nav = new PageNavigator();
    let next: Promise<PageResult<VodItem>> | undefined;
    const original = IDBObjectStore.prototype.get;
    const get = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore, id: IDBValidKey | IDBKeyRange,
    ) {
      const request = original.call(this, id);
      if (Array.isArray(id) && id[1] === 0 && !next) {
        request.addEventListener('success', () => {
          next = nav.read(snapshot, 100, 100);
        });
      }
      return request;
    });
    expect(await nav.read(snapshot, 0, 100)).toEqual({ status: 'cancelled' });
    expect(await next).toEqual({ status: 'ok', rows: data.slice(100, 200) });
    const reads = (index: number) => get.mock.calls.filter(([id]) => Array.isArray(id) && id[1] === index);
    expect(reads(-1)).toHaveLength(2);
    expect(reads(0)).toHaveLength(1);
    snapshot.close();
    const reopened = await open();
    expect((await reopened.readRange(0, 1)).status).toBe('ok');
    expect(reads(0)).toHaveLength(2);
    reopened.close();
  });

  it('retries a queued jump after the superseded transaction aborts before reading the block', async () => {
    const data = movies();
    await setCachedCatalog(key, data);
    const snapshot = await open();
    const nav = new PageNavigator();
    let next: Promise<PageResult<VodItem>> | undefined;
    const original = IDBObjectStore.prototype.get;
    const get = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore, id: IDBValidKey | IDBKeyRange,
    ) {
      const request = original.call(this, id);
      if (Array.isArray(id) && id[1] === -1 && !next) {
        request.addEventListener('success', () => {
          next = nav.read(snapshot, 1, 1);
          this.transaction.abort();
        });
      }
      return request;
    });
    expect(await nav.read(snapshot, 0, 1)).toEqual({ status: 'cancelled' });
    await expect(next).resolves.toEqual({ status: 'ok', rows: [data[1]] });
    expect(get.mock.calls.filter(([id]) => Array.isArray(id) && id[1] === 0)).toHaveLength(2);
    snapshot.close();
  });

  it('releases the queued block when a same-block jump is itself cancelled', async () => {
    await setCachedCatalog(key, movies());
    const snapshot = await open();
    const nav = new PageNavigator();
    const original = IDBObjectStore.prototype.get;
    const range = vi.spyOn(snapshot, 'readRange');
    let next: Promise<PageResult<VodItem>> | undefined;
    const get = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore, id: IDBValidKey | IDBKeyRange,
    ) {
      const request = original.call(this, id);
      if (Array.isArray(id) && id[1] === 0 && !next) {
        request.addEventListener('success', () => {
          next = nav.read(snapshot, 1, 1);
          nav.cancel();
        });
      }
      return request;
    });
    expect(await nav.read(snapshot, 0, 1)).toEqual({ status: 'cancelled' });
    expect(await next).toEqual({ status: 'cancelled' });
    await range.mock.results[0].value;
    expect((await snapshot.readRange(2, 1)).status).toBe('ok');
    expect(get.mock.calls.filter(([id]) => Array.isArray(id) && id[1] === 0)).toHaveLength(2);
    snapshot.close();
  });

  it('warms the adjacent block for navigation without issuing a second physical read', async () => {
    const data = movies();
    await setCachedCatalog(key, data);
    const snapshot = await open();
    const nav = new PageNavigator();
    const get = vi.spyOn(IDBObjectStore.prototype, 'get');
    const prefetch = vi.spyOn(snapshot, 'prefetch');
    expect(await nav.read(snapshot, size - 2, 2)).toEqual({ status: 'ok', rows: data.slice(size - 2, size) });
    expect(prefetch).toHaveBeenCalledOnce();
    await prefetch.mock.results[0].value;
    expect(await nav.read(snapshot, size, 2)).toEqual({ status: 'ok', rows: data.slice(size, size + 2) });
    expect(get.mock.calls.filter(([id]) => Array.isArray(id) && id[1] === 1)).toHaveLength(1);
    expect(prefetch).toHaveBeenCalledOnce();
    snapshot.close();
  });

  it('does not evict a valid foreground page when a speculative block is missing', async () => {
    const data = movies();
    await setCachedCatalog(key, data);
    const snapshot = await open();
    const db = (await openPersistenceDb())!;
    const tx = db.transaction(CATALOG_STORE, 'readwrite');
    tx.objectStore(CATALOG_STORE).delete([key, 1]);
    await transactionDone(tx);
    const get = vi.spyOn(IDBObjectStore.prototype, 'get');
    await snapshot.readRange(0, 1);
    await snapshot.prefetch(size);
    await cache.flushCacheWrites();
    expect(await snapshot.readRange(1, 1)).toEqual({ status: 'ok', rows: [data[1]] });
    expect(get.mock.calls.filter(([id]) => Array.isArray(id) && id[1] === 0)).toHaveLength(1);
    snapshot.close();
  });

  it('does not fill the cache after navigation cancels a prefetch already in IndexedDB', async () => {
    const data = movies();
    await setCachedCatalog(key, data);
    const snapshot = await open();
    const nav = new PageNavigator();
    const prefetch = vi.spyOn(snapshot, 'prefetch');
    const original = IDBObjectStore.prototype.get;
    const get = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore, id: IDBValidKey | IDBKeyRange,
    ) {
      const request = original.call(this, id);
      if (Array.isArray(id) && id[1] === 1) nav.cancel();
      return request;
    });
    expect((await nav.read(snapshot, size - 1, 1)).status).toBe('ok');
    await prefetch.mock.results[0].value;
    expect(await snapshot.readRange(size, 1)).toEqual({ status: 'ok', rows: [data[size]] });
    expect(get.mock.calls.filter(([id]) => Array.isArray(id) && id[1] === 1)).toHaveLength(2);
    snapshot.close();
  });

  it('shares in-flight blocks without sharing cancellation or mutable page rows', async () => {
    const data = movies();
    await setCachedCatalog(key, data);
    const snapshot = await open();
    const abort = new AbortController();
    const original = IDBObjectStore.prototype.get;
    const get = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore, id: IDBValidKey | IDBKeyRange,
    ) {
      const request = original.call(this, id);
      if (Array.isArray(id) && id[1] === 0) abort.abort();
      return request;
    });
    const first = snapshot.readRange(0, 1, abort.signal);
    const second = snapshot.readRange(1, 1);
    const third = snapshot.readRange(2, 1);
    expect(await first).toEqual({ status: 'cancelled' });
    const page = await second;
    if (page.status !== 'ok') throw new Error(page.status);
    page.rows[0].name = 'Edited';
    expect(await third).toEqual({ status: 'ok', rows: [data[2]] });
    expect(await snapshot.readRange(1, 1)).toEqual({ status: 'ok', rows: [data[1]] });
    expect(get.mock.calls.filter(([id]) => Array.isArray(id) && id[1] === 0)).toHaveLength(1);
    expect(get.mock.calls.filter(([id]) => Array.isArray(id) && id[1] === -1).length).toBeGreaterThanOrEqual(3);
    snapshot.close();
    expect(await (await open()).readRange(0, 1)).toEqual({ status: 'ok', rows: [data[0]] });
    expect(get.mock.calls.filter(([id]) => Array.isArray(id) && id[1] === 0)).toHaveLength(2);
  });

  it('does not retain a block that finishes after close', async () => {
    await setCachedCatalog(key, movies());
    const snapshot = await open();
    const original = IDBObjectStore.prototype.get;
    const get = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore, id: IDBValidKey | IDBKeyRange,
    ) {
      if (Array.isArray(id) && id[1] === 0) snapshot.close();
      return original.call(this, id);
    });
    expect(await snapshot.readRange(0, 1)).toEqual({ status: 'cancelled' });
    expect((await (await open()).readRange(0, 1)).status).toBe('ok');
    expect(get.mock.calls.filter(([id]) => Array.isArray(id) && id[1] === 0)).toHaveLength(2);
  });

  it('shares a completed first block until the whole cross-block read is validated', async () => {
    const data = movies();
    await setCachedCatalog(key, data);
    const snapshot = await open();
    const original = IDBObjectStore.prototype.get;
    let overlap: ReturnType<typeof snapshot.readRange> | undefined;
    const get = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore, id: IDBValidKey | IDBKeyRange,
    ) {
      const request = original.call(this, id);
      if (Array.isArray(id) && id[1] === 1) {
        request.addEventListener('success', () => { overlap = snapshot.readRange(1, 1); });
      }
      return request;
    });
    expect(await snapshot.readRange(size - 1, 2)).toEqual({ status: 'ok', rows: data.slice(size - 1, size + 1) });
    expect(await overlap).toEqual({ status: 'ok', rows: [data[1]] });
    expect(get.mock.calls.filter(([id]) => Array.isArray(id) && id[1] === 0)).toHaveLength(1);
  });

  it('keeps a warm block until the last snapshot closes, even before a read yields', async () => {
    const data = movies();
    await setCachedCatalog(key, data);
    const first = await open();
    const second = await open();
    expect(await first.readRange(0, 1)).toEqual({ status: 'ok', rows: [data[0]] });
    const get = vi.spyOn(IDBObjectStore.prototype, 'get');
    const pending = second.readRange(1, 1);
    first.close();
    first.close();
    expect(await pending).toEqual({ status: 'ok', rows: [data[1]] });
    expect(get).not.toHaveBeenCalledWith([key, 0]);
    second.close();
    const reopened = await open();
    expect(await reopened.readRange(2, 1)).toEqual({ status: 'ok', rows: [data[2]] });
    expect(get.mock.calls.filter(([id]) => Array.isArray(id) && id[1] === 0)).toHaveLength(1);
    reopened.close();
  });

  it('keeps a cache hit shared while another snapshot closes during validation', async () => {
    const data = movies();
    await setCachedCatalog(key, data);
    const first = await open();
    const second = await open();
    expect(await first.readRange(0, 1)).toEqual({ status: 'ok', rows: [data[0]] });
    let overlap: ReturnType<typeof second.readRange> | undefined;
    const original = IDBObjectStore.prototype.get;
    const get = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore, id: IDBValidKey | IDBKeyRange,
    ) {
      const request = original.call(this, id);
      if (Array.isArray(id) && id[1] === -1 && !overlap) {
        request.addEventListener('success', () => {
          first.close();
          overlap = second.readRange(2, 1);
        });
      }
      return request;
    });
    expect(await second.readRange(1, 1)).toEqual({ status: 'ok', rows: [data[1]] });
    expect(await overlap).toEqual({ status: 'ok', rows: [data[2]] });
    expect(get).not.toHaveBeenCalledWith([key, 0]);
    second.close();
    expect((await (await open()).readRange(0, 1)).status).toBe('ok');
    expect(get).toHaveBeenCalledWith([key, 0]);
  });

  it.each(['abort', 'active'])('handles a failed opening transaction with signal state %s', async state => {
    await setCachedCatalog(key, movies());
    const abort = new AbortController();
    const original = IDBObjectStore.prototype.get;
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore, id: IDBValidKey | IDBKeyRange,
    ) {
      const request = original.call(this, id);
      if (Array.isArray(id) && id[1] === -1) {
        request.addEventListener('success', () => {
          if (state === 'abort') abort.abort();
          this.transaction.abort();
        });
      }
      return request;
    });
    const opening = openMovieCategory(account, category, abort.signal);
    if (state === 'active') await expect(opening).rejects.toThrow(/IndexedDB transaction (failed|aborted)/);
    else await expect(opening).resolves.toEqual({ status: 'cancelled' });
  });

  it.each(['close', 'abort', 'active'])('handles a failed transaction with reader state %s', async state => {
    await setCachedCatalog(key, movies());
    const snapshot = await open();
    const abort = new AbortController();
    const original = IDBObjectStore.prototype.get;
    const get = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore, id: IDBValidKey | IDBKeyRange,
    ) {
      const request = original.call(this, id);
      if (Array.isArray(id) && id[1] === 0) {
        request.addEventListener('success', () => {
          if (state === 'close') snapshot.close();
          if (state === 'abort') abort.abort();
          this.transaction.abort();
        });
      }
      return request;
    });
    const read = snapshot.readRange(0, 1, abort.signal);
    if (state === 'active') await expect(read).rejects.toThrow('IndexedDB transaction aborted');
    else await expect(read).resolves.toEqual({ status: 'cancelled' });
    get.mockRestore();
    const next = await open();
    expect((await next.readRange(0, 1)).status).toBe('ok');
  });

  it('evicts the least recently used block across movie and series snapshots', async () => {
    const data = movies();
    await setCachedCatalog(key, data);
    const series = data.map(({ streamId, containerExtension: _ext, ...row }) => ({ ...row, seriesId: streamId }));
    await setCachedCatalog(seriesKey, series);
    const titles = await open();
    const shows = await openSeriesCategory(account, category);
    if (shows.status !== 'ready') throw new Error(shows.status);
    const get = vi.spyOn(IDBObjectStore.prototype, 'get');
    for (const i of [0, 1, 2, 0]) expect((await titles.readRange(i * size, 1)).status).toBe('ok');
    expect(await shows.readRange(0, 1)).toEqual({ status: 'ok', rows: [series[0]] });
    expect(await titles.readRange(0, 1)).toEqual({ status: 'ok', rows: [data[0]] });
    expect(await titles.readRange(size, 1)).toEqual({ status: 'ok', rows: [data[size]] });
    expect(get.mock.calls.map(([id]) => id).filter(id => Array.isArray(id) && id[1] !== -1))
      .toEqual([[key, 0], [key, 1], [key, 2], [seriesKey, 0], [key, 1]]);
    titles.close();
    shows.close();
  });

  it('distinguishes missing and flat lists without loading their contents', async () => {
    await setCachedCatalog(key, movies(2));
    const get = vi.spyOn(IDBObjectStore.prototype, 'get');
    expect(await openMovieCategory('x2', category)).toEqual({ status: 'cacheMiss' });
    expect(await openMovieCategory(account, 'c2')).toEqual({ status: 'cacheMiss' });
    expect(await openMovieCategory(account, category)).toEqual({ status: 'unpaged' });
    expect(get).not.toHaveBeenCalledWith(key);
  });

  it('reports a clear during open as a miss, not a user cancellation', async () => {
    await setCachedCatalog(key, movies());
    const pending = openMovieCategory(account, category);
    await clearCachedCatalog();
    expect(await pending).toEqual({ status: 'cacheMiss' });
  });

  it.each(['catalog', 'all'])('does not reopen old data while clearing %s waits for writes', async scope => {
    await setCachedCatalog(key, movies());
    const previous = await open();
    const held = ['waiting'];
    let finish!: (result: HeldWriteResult) => void;
    const write = vi.fn(() => new Promise<HeldWriteResult>(resolve => { finish = resolve; }));
    holdRecord(held, { bytes: 10, write, release: () => undefined });
    const writing = setCachedCatalog('x2|held', held);
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    const clearing = scope === 'catalog' ? clearCachedCatalog() : cache.clearAllCachedData();
    try {
      expect(await previous.readRange(0, 1)).toEqual({ status: 'stale' });
      expect(await openMovieCategory(account, category)).toEqual({ status: 'cacheMiss' });
    } finally {
      finish('written');
      await Promise.all([writing, clearing]);
    }
    await setCachedCatalog(key, movies(pagedCount + 1));
    expect((await open()).count).toBe(pagedCount + 1);
  });

  it('distinguishes empty ranges, invalid inputs, cancellation and a closed snapshot', async () => {
    await setCachedCatalog(key, movies());
    const snapshot = await open();
    const abort = new AbortController();
    abort.abort();
    expect(await openMovieCategory(account, category, abort.signal)).toEqual({ status: 'cancelled' });
    expect(await snapshot.readRange(0, 1, abort.signal)).toEqual({ status: 'cancelled' });
    for (const [start, count] of [[-1, 1], [0, -1], [0.5, 1], [0, NaN], [0, CATALOG_PAGE_SIZE + 1]]) {
      await expect(snapshot.readRange(start, count)).rejects.toThrow(RangeError);
    }
    expect(await snapshot.readRange(1, 0)).toEqual({ status: 'ok', rows: [] });
    expect(await snapshot.readRange(snapshot.count, 2)).toEqual({ status: 'ok', rows: [] });
    const pending = snapshot.readRange(0, 1);
    snapshot.close();
    expect(await pending).toEqual({ status: 'cancelled' });
    expect(await snapshot.readRange(0, 1)).toEqual({ status: 'cancelled' });
  });

  it('isolates accounts and rejects a same-size rewrite within the same millisecond', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
    const data = movies();
    await setCachedCatalog(key, data);
    const snapshot = await open();
    await setCachedCatalog(`x2|vod_streams|${category}`, movies(pagedCount, 'x2'));
    const other = await open('x2');
    expect(await snapshot.readRange(0, 1)).toEqual({ status: 'ok', rows: [data[0]] });
    data[0].name = 'Replacement';
    await setCachedCatalog(key, data);
    expect(await snapshot.readRange(0, 1)).toEqual({ status: 'stale' });
    expect(await (await open()).readRange(0, 1)).toEqual({ status: 'ok', rows: [data[0]] });
    expect(await other.readRange(0, 1)).toMatchObject({ status: 'ok', rows: [{ accountId: 'x2' }] });
    await clearCachedCatalog();
    expect(await other.readRange(0, 1)).toEqual({ status: 'stale' });
  });

  it('never returns a partial page or reads the whole catalog to discard a broken block', async () => {
    await setCachedCatalog(key, movies());
    const snapshot = await open();
    const db = (await openPersistenceDb())!;
    const tx = db.transaction(CATALOG_STORE, 'readwrite');
    tx.objectStore(CATALOG_STORE).delete([key, 1]);
    await transactionDone(tx);
    const all = vi.spyOn(IDBObjectStore.prototype, 'getAll');
    expect(await snapshot.readRange(size - 1, 2)).toEqual({ status: 'cacheMiss' });
    await cache.flushCacheWrites();
    expect(all.mock.contexts.some(store => (store as IDBObjectStore).name === CATALOG_STORE)).toBe(false);
    expect(await getCachedCatalogMetadata(key)).toBeNull();
  });

  it('answers a broken page before cleanup finishes and reports cleanup failures separately', async () => {
    await setCachedCatalog(key, movies());
    const snapshot = await open();
    const db = (await openPersistenceDb())!;
    const tx = db.transaction(CATALOG_STORE, 'readwrite');
    tx.objectStore(CATALOG_STORE).delete([key, 0]);
    await transactionDone(tx);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = new Error('cleanup failed');
    let rejectCleanup!: (error: Error) => void;
    const blocked = new Promise<void>((_, reject) => { rejectCleanup = reject; });
    const discard = vi.spyOn(cache, 'discardBrokenCatalog').mockReturnValueOnce(blocked);
    const reply = vi.fn();
    const pending = snapshot.readRange(0, 1).then(reply, reply);
    try {
      await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
      expect(reply).toHaveBeenCalledWith({ status: 'cacheMiss' });
    } finally {
      rejectCleanup(error);
      await pending;
    }
    expect(warn).toHaveBeenCalledWith(
      '[CacheStorage]', 'Cache eviction failed', 'event=persistence.cache.eviction.failed',
      'operation=evict', 'category=catalog', error,
    );
  });

  it.each(['format', 'writeId', 'chunkSize'])('rejects a split catalog missing %s without guessing', async field => {
    const data = movies();
    await setCachedCatalog(key, data);
    const db = (await openPersistenceDb())!;
    const head = await requestResult(db.transaction(CATALOG_STORE).objectStore(CATALOG_STORE).get([key, -1]));
    delete head[field];
    const tx = db.transaction(CATALOG_STORE, 'readwrite');
    tx.objectStore(CATALOG_STORE).put(head);
    await transactionDone(tx);
    expect(await openMovieCategory(account, category)).toEqual({ status: 'cacheMiss' });
    await cache.flushCacheWrites();
    expect(await getCachedCatalogMetadata(key)).toBeNull();
    expect(await getCachedCatalog(key)).toBeNull();
  });

  it('restores missing accounting before opening an intact split list', async () => {
    const data = movies();
    await setCachedCatalog(key, data);
    const db = (await openPersistenceDb())!;
    const tx = db.transaction(CACHE_META_STORE, 'readwrite');
    tx.objectStore(CACHE_META_STORE).clear();
    await transactionDone(tx);
    vi.resetModules();
    const fresh = await import('./catalog-pages');
    const snapshot = await fresh.openMovieCategory(account, category);
    expect(snapshot.status).toBe('ready');
    if (snapshot.status === 'ready') {
      expect(await snapshot.readRange(size, 1)).toEqual({ status: 'ok', rows: [data[size]] });
    }
  });

  it('uses the stored block size rather than the current writer size', async () => {
    const data = movies();
    await setCachedCatalog(key, data);
    const db = (await openPersistenceDb())!;
    const head = await requestResult(db.transaction(CATALOG_STORE).objectStore(CATALOG_STORE).get([key, -1]));
    // Keep the block count in sync with the cache metadata.
    const chunkSize = Math.ceil(data.length / head.chunkCount);
    const tx = db.transaction(CATALOG_STORE, 'readwrite');
    const store = tx.objectStore(CATALOG_STORE);
    store.put({ ...head, chunkSize });
    for (let i = 0; i < head.chunkCount; i++) {
      store.put({
        key: [key, i], format: head.format, timestamp: head.timestamp, writeId: head.writeId,
        items: data.slice(i * chunkSize, (i + 1) * chunkSize),
      });
    }
    await transactionDone(tx);
    const snapshot = await open();
    expect(await snapshot.readRange(chunkSize - 1, 2)).toEqual({
      status: 'ok', rows: data.slice(chunkSize - 1, chunkSize + 1),
    });
    expect((await getCachedCatalog(key))?.data).toEqual(data);
  });

  it('does not use or evict the whole catalog when the category is missing', async () => {
    const whole = `${account}|vod_all`;
    const data = movies(size + 1);
    await setCachedCatalog(whole, data);
    expect(await openMovieCategory(account, category)).toEqual({ status: 'cacheMiss' });
    expect((await getCachedCatalog(whole))?.data).toEqual(data);
  });

  it('walks movie and series categories page by page in exactly the stored order', async () => {
    const data = movies(pagedCount + 2);
    data[1].categoryIds = ['c1', 'c2'];
    data[1].isAdult = true;
    const series: SeriesItem[] = data.map(({ streamId, accountId, name, categoryId, rating, poster }) =>
      ({ seriesId: streamId, accountId, name, categoryId, rating, poster, genre: 'g1', year: 2020 }));
    await setCachedCatalog(key, data);
    await setCachedCatalog(seriesKey, series);
    const db = (await openPersistenceDb())!;
    const store = db.transaction(CATALOG_STORE).objectStore(CATALOG_STORE);
    const blocks = await Promise.all([key, seriesKey].map(k => requestResult(store.get([k, 0]))));
    for (const block of blocks) expect(block.columns.name).toBe(data.slice(0, size).map(item => item.name).join('|'));
    const titles = await open();
    const shows = await openSeriesCategory(account, category);
    if (shows.status !== 'ready') throw new Error(shows.status);
    expect(await collect(titles)).toEqual(data);
    expect(await collect(shows)).toEqual(series);
    expect(await shows.readRange(size - 1, 3)).toEqual({ status: 'ok', rows: series.slice(size - 1, size + 2) });
    await setCachedCatalog(key, movies(1));
    expect(await titles.readRange(0, 1)).toEqual({ status: 'stale' });
    expect(await shows.readRange(0, 1)).toEqual({ status: 'ok', rows: series.slice(0, 1) });
  });

  it.each(['writeId', 'length', 'itemCount'])('discards a catalog with inconsistent %s', async field => {
    const data = movies(pagedCount + 1);
    await setCachedCatalog(key, data);
    const db = (await openPersistenceDb())!;
    const lastBlock = Math.floor((data.length - 1) / size);
    const index = field === 'itemCount' ? -1 : lastBlock;
    const record = await requestResult(db.transaction(CATALOG_STORE).objectStore(CATALOG_STORE).get([key, index]));
    if (field === 'itemCount') record.itemCount++;
    else if (field === 'length') record.count--;
    else record.writeId = 'another-write';
    const tx = db.transaction(CATALOG_STORE, 'readwrite');
    tx.objectStore(CATALOG_STORE).put(record);
    await transactionDone(tx);
    const snapshot = await open();
    expect(await snapshot.readRange(lastBlock * size - 1, 2)).toEqual({ status: 'cacheMiss' });
    await cache.flushCacheWrites();
    expect(await getCachedCatalogMetadata(key)).toBeNull();
  });

  it.each([0, 1])('keeps a replacement written %i ms later before corruption cleanup', async delay => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
    const data = movies();
    await setCachedCatalog(key, data);
    const snapshot = await open();
    const db = (await openPersistenceDb())!;
    const tx = db.transaction(CATALOG_STORE, 'readwrite');
    tx.objectStore(CATALOG_STORE).delete([key, 1]);
    await transactionDone(tx);
    const discard = cache.discardBrokenCatalog;
    const cleanup = vi.spyOn(cache, 'discardBrokenCatalog').mockImplementationOnce(async (...args) => {
      clock.mockReturnValue(1700000000000 + delay);
      data[size].name = 'Replacement';
      await setCachedCatalog(key, data);
      await discard(...args);
    });
    expect(await snapshot.readRange(size, 1)).toEqual({ status: 'cacheMiss' });
    expect(cleanup).toHaveBeenCalledOnce();
    await cleanup.mock.results[0].value;
    expect(await snapshot.readRange(size, 1)).toEqual({ status: 'stale' });
    expect(await (await open()).readRange(size, 1)).toEqual({ status: 'ok', rows: [data[size]] });
  });
});
