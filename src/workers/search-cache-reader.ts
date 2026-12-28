import { putEpg, readEpg } from '../services/epg-chunks';
import {
  CACHE_FORMAT, CACHE_META_STORE, CATALOG_STORE, DB_NAME, DB_VERSION, EPG_STORE, PLAYLIST_STORE, SEARCH_INDEX_STORE,
  cacheEntryMetaId, indexBelongsTo,
} from '../services/idb-schema';
import { isPackedEpgRecord } from '../services/epg-cache-codec';
import { catalogChunkRange, chunkableCatalogKey, joinCatalogRecord, putCatalogRecord } from '../services/catalog-chunks';
import {
  joinPlaylistRecord,
  playlistChunkInfo,
  playlistChunkRange,
} from '../services/playlist-chunks';

const OPEN_TIMEOUT_MS = 5000;

export type CachedRecord = Record<string, unknown>;

/** One record of any store the Search worker reads. */
export interface SearchCacheKey {
  store: string;
  key: string;
}

export class SearchCacheError extends Error {
  constructor(readonly reason: string) {
    super(`Search cache access failed: ${reason}`);
    this.name = 'SearchCacheError';
  }
}

// Each call runs in its own single-store transaction and settles within
// `timeoutMs`. Only `write` ever opens a readwrite transaction.
export interface SearchCacheReader {
  read(record: SearchCacheKey, timeoutMs: number): Promise<CachedRecord | null>;
  count(record: SearchCacheKey, timeoutMs: number): Promise<number>;
  write(store: string, value: CachedRecord, timeoutMs: number): Promise<void>;
}

export interface CacheWrite {
  store: string;
  value?: CachedRecord;
  replaceIndexPrefix?: string;
  /** Deletes the keys in [lower, upper] before the puts after it. */
  deleteRange?: [string, string];
}

// The source and its counters are already queued. Read the post-write
// total and replace only the index generation belonging to this source.
function replaceIndex(tx: IDBTransaction, ranges: typeof IDBKeyRange, prefix: string, index: CachedRecord): IDBRequest {
  const store = tx.objectStore(SEARCH_INDEX_STORE);
  const meta = tx.objectStore(CACHE_META_STORE);
  const start = cacheEntryMetaId(SEARCH_INDEX_STORE, '');
  const old = meta.getAll(ranges.bound(start, `${start}\uffff`));
  const keys = store.getAllKeys(ranges.bound(prefix, `${prefix}\uffff`));
  const search = meta.get('search');
  const total = meta.get('total');
  total.onsuccess = () => {
    try {
      let bytes = Number(index.byteSize);
      let entries = 1;
      for (const key of keys.result) {
        if (key !== index.key && indexBelongsTo(key, prefix)) store.delete(key);
      }
      for (const entry of old.result) {
        if (!indexBelongsTo(entry.key, prefix)) {
          if (typeof entry.expiresAt !== 'number' || entry.expiresAt > Number(index.updatedAt)) continue;
          store.delete(entry.key);
        }
        bytes -= entry.byteSize;
        entries--;
        if (entry.key !== index.key) meta.delete(entry.category);
      }
      for (const [category, counter] of [['search', search.result], ['total', total.result]] as const) {
        meta.put({
          category, bytes: (counter?.bytes ?? 0) + bytes,
          entries: (counter?.entries ?? 0) + entries, updatedAt: index.updatedAt,
        });
      }
      meta.put({
        category: cacheEntryMetaId(SEARCH_INDEX_STORE, index.key), store: SEARCH_INDEX_STORE, key: index.key,
        cacheCategory: 'search', byteSize: index.byteSize, expiresAt: index.expiresAt, lastAccessedAt: index.lastAccessedAt,
      });
    } catch {
      tx.abort();
    }
  };
  return store.put(index);
}

// Failures that will not clear up while this worker lives.
const PERMANENT_OPEN_FAILURES = ['open_timeout', 'open_failed', 'version_mismatch'];

// The page owns the schema: this connection never creates or upgrades the
// database, and it closes as soon as the page asks for a version change.
export class IdbSearchCacheReader implements SearchCacheReader {
  private connection: Promise<IDBDatabase> | null = null;
  private unavailable = false;

  constructor(
    private readonly factory: IDBFactory | undefined,
    private readonly keyRange: typeof IDBKeyRange | undefined =
      typeof IDBKeyRange === 'undefined' ? undefined : IDBKeyRange,
  ) {}

  read(record: SearchCacheKey, timeoutMs: number): Promise<CachedRecord | null> {
    let guide: ReturnType<typeof readEpg> | undefined;
    const chunked = record.store === PLAYLIST_STORE && !!this.keyRange;
    let chunks: IDBRequest | null = null;
    return this.run([record.store], 'readonly', timeoutMs, (tx, progress) => {
      const store = tx.objectStore(record.store);
      if (record.store === EPG_STORE && this.keyRange) {
        guide = readEpg(store, record.key, this.keyRange, progress);
        return guide.head;
      }
      const head = store.get(record.key);
      // A chunked playlist comes back whole, as the readers expect it.
      if (chunked) {
        const [lower, upper] = playlistChunkRange(record.key);
        chunks = store.getAll(this.keyRange!.bound(lower, upper));
      } else if (record.store === CATALOG_STORE && chunkableCatalogKey(record.key) && this.keyRange) {
        chunks = store.getAll(catalogChunkRange(record.key, this.keyRange));
      }
      return head;
    }, (result) => {
      if (guide) return guide.finish();
      const parts = chunks as IDBRequest | null;
      const head = result && typeof result === 'object' ? result as CachedRecord : undefined;
      if (record.store === CATALOG_STORE && chunkableCatalogKey(record.key)) {
        return joinCatalogRecord(record.key, head, parts && !parts.error ? parts.result as unknown[] : []);
      }
      if (!head) return null;
      if (record.store === EPG_STORE && !isPackedEpgRecord(head)) return null;
      if ((record.store === CATALOG_STORE || (record.store === CACHE_META_STORE
        && record.key.startsWith(cacheEntryMetaId(CATALOG_STORE, '')))) && head.format !== CACHE_FORMAT.catalog) return null;
      if (!chunked || !playlistChunkInfo(head.data)) return head;
      return parts && !parts.error ? joinPlaylistRecord(head, parts.result as unknown[]) : null;
    });
  }

  count(record: SearchCacheKey, timeoutMs: number): Promise<number> {
    let split: IDBRequest<number> | undefined;
    return this.run([record.store], 'readonly', timeoutMs, (tx) => {
      const store = tx.objectStore(record.store);
      if (record.store === CATALOG_STORE && chunkableCatalogKey(record.key)) split = store.count([record.key, -1]);
      return store.count(record.key);
    }, (result) => {
      if (split?.result) return 1;
      return typeof result === 'number' ? result : 0;
    });
  }

  write(store: string, value: CachedRecord, timeoutMs: number): Promise<void> {
    return this.writeAll([{ store, value }], timeoutMs);
  }

  /** Puts every value in one transaction, so all of them land or none does. */
  writeAll(writes: CacheWrite[], timeoutMs: number): Promise<void> {
    if (!this.keyRange && writes.some(write => write.replaceIndexPrefix
      || (write.store === CATALOG_STORE && chunkableCatalogKey(write.value?.key)))) {
      return Promise.reject(new SearchCacheError('range_unavailable'));
    }
    const stores = writes.map(write => write.store).filter((store, i, all) => all.indexOf(store) === i);
    return this.run(stores, 'readwrite', timeoutMs, (tx) => {
      let last: IDBRequest | null = null;
      for (const write of writes) {
        const store = tx.objectStore(write.store);
        if (write.deleteRange) {
          if (!this.keyRange) throw new Error('IDBKeyRange is unavailable');
          last = store.delete(this.keyRange.bound(write.deleteRange[0], write.deleteRange[1]));
        }
        if (write.value) {
          if (write.replaceIndexPrefix && this.keyRange) {
            last = replaceIndex(tx, this.keyRange, write.replaceIndexPrefix, write.value);
            continue;
          }
          if (write.store === EPG_STORE && this.keyRange) {
            last = putEpg(store, write.value, this.keyRange);
            continue;
          }
          last = write.store === CATALOG_STORE && this.keyRange
            ? putCatalogRecord(store, write.value, this.keyRange)
            : store.put(write.value);
        }
      }
      return last as IDBRequest;
    }, () => undefined);
  }

  private run<T>(
    storeNames: string[],
    mode: IDBTransactionMode,
    timeoutMs: number,
    issue: (tx: IDBTransaction, progress: () => void) => IDBRequest,
    map: (result: unknown) => T,
  ): Promise<T> {
    if (this.unavailable || !this.factory) {
      return Promise.reject(new SearchCacheError('unavailable'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let tx: IDBTransaction | null = null;
      const settle = (): boolean => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        return true;
      };
      const fail = (reason: string): void => {
        if (settle()) reject(new SearchCacheError(reason));
      };
      // A result arriving after this is dropped with its aborted transaction;
      // a pending open keeps running and is reused by the next call.
      const expire = () => {
        if (!settle()) return;
        if (tx) {
          try {
            tx.abort();
          } catch {
            // Already finished.
          }
        }
        reject(new SearchCacheError(mode === 'readwrite' ? 'write_timeout' : 'read_timeout'));
      };
      let timer = setTimeout(expire, Math.max(0, timeoutMs));
      const progress = () => {
        if (settled) return;
        clearTimeout(timer);
        timer = setTimeout(expire, Math.max(0, timeoutMs));
      };
      this.open().then((db) => {
        if (settled) return;
        if (!storeNames.length || storeNames.some(name => !db.objectStoreNames.contains(name))) {
          fail('store_missing');
          return;
        }
        let request: IDBRequest;
        try {
          tx = db.transaction(storeNames.length === 1 ? storeNames[0] : storeNames, mode);
          request = issue(tx, progress);
        } catch (error) {
          if (!tx) this.forget(db);
          else if (mode === 'readwrite') tx.abort();
          fail(isQuotaError(error) ? 'quota_exceeded' : 'transaction_failed');
          return;
        }
        let succeeded = false;
        request.onsuccess = () => {
          succeeded = true;
        };
        // Mapped once every request in the transaction has its result.
        tx.oncomplete = () => {
          if (!settle()) return;
          try {
            resolve(succeeded ? map(request.result) : undefined as T);
          } catch {
            reject(new SearchCacheError('record_invalid'));
          }
        };
        // A failed write aborts its transaction; a failed read only reports.
        if (mode !== 'readwrite') tx.onerror = (event) => event.preventDefault();
        const current = tx;
        tx.onabort = () => {
          if (settled) return;
          if (isQuotaError(current.error)) {
            fail('quota_exceeded');
            return;
          }
          if (mode !== 'readwrite') this.forget(db);
          fail(mode === 'readwrite' ? 'write_failed' : 'read_aborted');
        };
      }, (error: unknown) => {
        fail(error instanceof SearchCacheError ? error.reason : 'open_failed');
      });
    });
  }

  private open(): Promise<IDBDatabase> {
    if (this.connection) return this.connection;
    const connection = openExisting(this.factory as IDBFactory, db => this.forget(db));
    this.connection = connection;
    connection.catch((error: unknown) => {
      if (this.connection === connection) this.connection = null;
      if (error instanceof SearchCacheError
          && PERMANENT_OPEN_FAILURES.indexOf(error.reason) >= 0) {
        this.unavailable = true;
      }
    });
    return connection;
  }

  private forget(db: IDBDatabase): void {
    const connection = this.connection;
    if (!connection) return;
    void connection.then((current) => {
      if (current !== db || this.connection !== connection) return;
      this.connection = null;
      current.close();
    }, () => undefined);
  }
}

function openExisting(
  factory: IDBFactory,
  onClosed: (db: IDBDatabase) => void,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (reason: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new SearchCacheError(reason));
    };
    const timer = setTimeout(() => fail('open_timeout'), OPEN_TIMEOUT_MS);
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(DB_NAME);
    } catch {
      fail('open_failed');
      return;
    }
    request.onupgradeneeded = () => {
      try {
        request.transaction?.abort();
      } catch {
        // The open request fails either way.
      }
      fail('upgrade_needed');
    };
    request.onblocked = () => fail('open_blocked');
    request.onerror = (event) => {
      event.preventDefault();
      fail('open_failed');
    };
    request.onsuccess = () => {
      const db = request.result;
      if (settled || db.version !== DB_VERSION) {
        db.close();
        fail('version_mismatch');
        return;
      }
      db.onversionchange = () => {
        db.close();
        onClosed(db);
      };
      db.onclose = () => onClosed(db);
      settled = true;
      clearTimeout(timer);
      resolve(db);
    };
  });
}

function isQuotaError(error: unknown): boolean {
  return !!error && typeof error === 'object'
    && (error as { name?: unknown }).name === 'QuotaExceededError';
}
