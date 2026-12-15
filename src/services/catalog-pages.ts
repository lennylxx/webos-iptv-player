import type { SeriesItem, VodItem } from '../types';
import { catalogHeader, catalogItems } from './catalog-chunks';
import {
  catalogBlocks, catalogCacheGeneration, discardBrokenCatalog, ensureMetadata, isCatalogClearing,
  reportCatalogEvictionFailure,
} from './idb-cache';
import { CACHE_META_STORE, CATALOG_STORE, openPersistenceDb, requestResult, transactionDone } from './idb-database';
import { CACHE_FORMAT, cacheEntryMetaId } from './idb-schema';
import { createPagedDataSource, type BlockRead, type OpenPageResult } from './paged-data-source';

export const CATALOG_PAGE_SIZE = 100;

interface Catalog<T> {
  key: string;
  accountId: string;
  accepts: (item: unknown, accountId: string) => item is T;
}

interface Header {
  version: string;
  count: number;
  chunkSize: number;
}

type WindowResult<T> = { status: 'ok'; header: Header; rows: T[] }
  | { status: 'broken'; timestamp: number }
  | { status: 'unpaged' | 'cacheMiss' | 'stale' };

function isTitle(value: unknown, accountId: string): value is Omit<SeriesItem, 'seriesId'> {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<SeriesItem>;
  return item.accountId === accountId
    && typeof item.name === 'string' && typeof item.categoryId === 'string'
    && typeof item.rating === 'string' && typeof item.poster === 'string'
    && (item.year === undefined || Number.isFinite(item.year))
    && (item.addedAt === undefined || Number.isFinite(item.addedAt))
    && (item.genre === undefined || typeof item.genre === 'string')
    && (item.backdrop === undefined || typeof item.backdrop === 'string');
}

function isMovie(value: unknown, accountId: string): value is VodItem {
  return isTitle(value, accountId) && 'streamId' in value && typeof value.streamId === 'string'
    && !!value.streamId && 'containerExtension' in value && typeof value.containerExtension === 'string';
}

function isSeries(value: unknown, accountId: string): value is SeriesItem {
  return isTitle(value, accountId) && 'seriesId' in value && typeof value.seriesId === 'string' && !!value.seriesId;
}

async function readWindow<T>(
  db: IDBDatabase, catalog: Catalog<T>, snapshot: Header | null, start: number, count: number,
  mayCache?: () => boolean,
  prefetch = false,
): Promise<WindowResult<T>> {
  const { key } = catalog;
  const tx = db.transaction([CATALOG_STORE, CACHE_META_STORE], 'readonly');
  const store = tx.objectStore(CATALOG_STORE);
  // Detect a flat list without reading its payload.
  const flat = store.count(key);
  const head = store.get([key, -1]);
  const meta = tx.objectStore(CACHE_META_STORE).get(cacheEntryMetaId(CATALOG_STORE, key));
  const done = transactionDone(tx);
  const end = start + count;
  const parts: BlockRead<unknown>[] = [];
  const first = snapshot ? Math.floor(start / snapshot.chunkSize) : 0;
  try {
    if (snapshot && count) {
      const last = Math.floor((end - 1) / snapshot.chunkSize);
      for (let i = first; i <= last; i++) {
        // A transaction can fail before its individual requests report an abort.
        const load = () => Promise.all([
          requestResult<unknown>(store.get([key, i])), done,
        ]).then(([block]) => block);
        // Corruption cleanup always rechecks the stored blocks, not the LRU.
        parts.push(mayCache ? catalogBlocks.acquire(snapshot.version, i, load) : { result: load() });
      }
    }
    const [, blocks] = await Promise.all([done, Promise.all(parts.map(part => part.result))]);

    const entry = meta.result as { format?: number; timestamp?: number; chunkCount?: number } | undefined;
    if (entry?.format !== CACHE_FORMAT.catalog) return { status: 'cacheMiss' };
    const timestamp = entry.timestamp;
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return { status: 'cacheMiss' };
    if (flat.result && entry.chunkCount === undefined) return { status: snapshot ? 'stale' : 'unpaged' };
    const record = catalogHeader(key, head.result);
    if (flat.result || !record || record.timestamp !== timestamp || record.chunkCount !== entry.chunkCount) {
      return { status: 'broken', timestamp };
    }
    const { chunkSize, itemCount: length } = record;
    const version = `${key}:${timestamp}:${record.writeId}`;
    if (snapshot && (version !== snapshot.version || length !== snapshot.count || chunkSize !== snapshot.chunkSize)) {
      return { status: 'stale' };
    }
    const rows: T[] = [];
    for (let i = 0; i < blocks.length; i++) {
      const items = catalogItems(key, record, first + i, blocks[i]);
      if (!items) return { status: 'broken', timestamp };
      const offset = (first + i) * chunkSize;
      for (let j = Math.max(start - offset, 0); j < Math.min(end - offset, items.length); j++) {
        const item = items[j];
        if (!catalog.accepts(item, catalog.accountId)) return { status: 'cacheMiss' };
        rows.push({ ...item });
      }
    }
    if (mayCache?.()) {
      for (let i = 0; i < blocks.length; i++) catalogBlocks.remember(version, first + i, blocks[i], prefetch);
    }
    return { status: 'ok', header: { version, count: length, chunkSize }, rows };
  } finally {
    for (const part of parts) part.release?.();
  }
}

async function read<T>(
  catalog: Catalog<T>, snapshot: Header | null, start: number, count: number, cancelled: () => boolean,
  prefetch = false,
) {
  if (cancelled()) return { status: 'cancelled' } as const;
  const generation = catalogCacheGeneration();
  if (isCatalogClearing()) return { status: 'cacheMiss' } as const;
  if (!snapshot && !await ensureMetadata()) return { status: 'cacheMiss' } as const;
  const db = await openPersistenceDb();
  if (!db) throw new Error('IndexedDB unavailable');
  if (cancelled()) return { status: 'cancelled' } as const;
  if (generation !== catalogCacheGeneration()) return { status: 'stale' } as const;
  const result = await readWindow(db, catalog, snapshot, start, count,
    () => !cancelled() && generation === catalogCacheGeneration(), prefetch);
  if (cancelled()) return { status: 'cancelled' } as const;
  // A speculative miss must not invalidate a foreground page or schedule eviction.
  if (prefetch && result.status !== 'ok') return { status: 'cacheMiss' } as const;
  if (snapshot && result.status !== 'ok') catalogBlocks.evict(snapshot.version);
  if (result.status !== 'broken') return result;
  void discardBrokenCatalog(catalog.key, result.timestamp, async current => {
    const check = await readWindow(current, catalog, snapshot, start, count);
    return check.status === 'broken' && check.timestamp === result.timestamp;
  }).catch(reportCatalogEvictionFailure);
  return { status: 'cacheMiss' } as const;
}

// Physical catalog order, before any UI sorting, filtering or concealment.
async function openCatalog<T>(catalog: Catalog<T>, signal?: AbortSignal): Promise<OpenPageResult<T>> {
  if (!catalog.accountId) throw new TypeError('A catalog snapshot requires an account ID');
  const generation = catalogCacheGeneration();
  let result;
  try {
    result = await read(catalog, null, 0, 0, () => !!signal?.aborted);
  } catch (error) {
    if (signal?.aborted) return { status: 'cancelled' };
    throw error;
  }
  if (signal?.aborted) return { status: 'cancelled' };
  if (generation !== catalogCacheGeneration()) return { status: 'cacheMiss' };
  if (result.status !== 'ok') return { status: result.status === 'stale' ? 'cacheMiss' : result.status };
  const { header } = result;
  return createPagedDataSource<T>(header, CATALOG_PAGE_SIZE, async (start, count, cancelled, prefetch) => {
    if (generation !== catalogCacheGeneration()) return { status: 'stale' };
    const page = await read(catalog, header, start, count, cancelled, prefetch);
    if (generation !== catalogCacheGeneration() || page.status === 'unpaged') return { status: 'stale' };
    if (page.status !== 'ok') return { status: page.status };
    return { status: 'ok', rows: page.rows };
  }, catalogBlocks);
}

export function openMovies(accountId: string, signal?: AbortSignal): Promise<OpenPageResult<VodItem>> {
  return openCatalog({ accountId, key: `${accountId}|vod_all`, accepts: isMovie }, signal);
}

export function openSeries(accountId: string, signal?: AbortSignal): Promise<OpenPageResult<SeriesItem>> {
  return openCatalog({ accountId, key: `${accountId}|series_all`, accepts: isSeries }, signal);
}
