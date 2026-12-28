import { createLogger } from '../utils/logger';
import {
  CACHE_META_STORE,
  CATALOG_STORE,
  DB_NAME,
  DB_VERSION,
  EPG_STORE,
  PLAYLIST_STORE,
  SEARCH_INDEX_STORE,
} from './idb-schema';

const log = createLogger('PersistenceDB');

export { CACHE_META_STORE, CATALOG_STORE, EPG_STORE, PLAYLIST_STORE, SEARCH_INDEX_STORE };
export const SUBTITLE_STORE = 'subtitle-cache';
export const STREAM_MIME_STORE = 'stream-mime-cache';
export const CHANNEL_HEALTH_STORE = 'channel-health-cache';
export const LLM_STORE = 'llm-cache';
export const CACHE_STORES = [
  EPG_STORE,
  CATALOG_STORE,
  SUBTITLE_STORE,
  PLAYLIST_STORE,
  STREAM_MIME_STORE,
  CHANNEL_HEALTH_STORE,
  SEARCH_INDEX_STORE,
  LLM_STORE,
] as const;
export type CacheStore = typeof CACHE_STORES[number];

export const USER_DATA_STORES = [
  'favorites',
  'reminders',
  'channel-state',
  'watchlist',
  'playback-progress',
  'recently-watched',
  'online-sub-picks',
  'parental-control',
] as const;
export type UserDataStore = typeof USER_DATA_STORES[number];
export const USER_META_STORE = 'user-meta';

let dbPromise: Promise<IDBDatabase | null> | null = null;

export function cacheKeyPath(store: CacheStore): 'url' | 'key' {
  return store === EPG_STORE ? 'url' : 'key';
}

function ensureCacheIndexes(store: IDBObjectStore): void {
  if (!store.indexNames.contains('expiresAt')) store.createIndex('expiresAt', 'expiresAt');
  if (!store.indexNames.contains('lastAccessedAt')) {
    store.createIndex('lastAccessedAt', 'lastAccessedAt');
  }
}

export function openPersistenceDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    if (typeof indexedDB === 'undefined') {
      log.warn(
        'IndexedDB unavailable',
        'event=persistence.db.unavailable',
        'operation=open',
      );
      resolve(null);
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      log.info(
        'Upgrading persistence database',
        'event=persistence.db.upgrade',
        `from=${event.oldVersion}`,
        `to=${DB_VERSION}`,
      );
      const db = req.result;
      const tx = req.transaction;
      if (!tx) return;
      for (const storeName of CACHE_STORES) {
        let store: IDBObjectStore;
        if (!db.objectStoreNames.contains(storeName)) {
          store = db.createObjectStore(storeName, {
            keyPath: cacheKeyPath(storeName),
          });
        } else {
          store = tx.objectStore(storeName);
        }
        ensureCacheIndexes(store);
      }
      if (!db.objectStoreNames.contains(CACHE_META_STORE)) {
        db.createObjectStore(CACHE_META_STORE, { keyPath: 'category' });
      }
      for (const storeName of USER_DATA_STORES) {
        if (db.objectStoreNames.contains(storeName)) continue;
        const store = db.createObjectStore(storeName, { keyPath: 'key' });
        if (storeName === 'watchlist') store.createIndex('scope', 'scope');
        if (storeName === 'playback-progress') {
          store.createIndex('expiresAt', 'expiresAt');
          store.createIndex('updatedAt', 'updatedAt');
        }
        if (storeName === 'recently-watched') store.createIndex('updatedAt', 'updatedAt');
      }
      if (!db.objectStoreNames.contains(USER_META_STORE)) {
        db.createObjectStore(USER_META_STORE, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      // The browser can close a connection on its own — e.g. suspending an
      // open connection when webOS backgrounds the app. Without this, every
      // read/write after that keeps reusing the dead connection and fails
      // with "The database connection is closing" until the app relaunches.
      // Clearing the cache here lets the next call reconnect instead.
      db.onclose = () => {
        log.warn(
          'Connection closed unexpectedly',
          'event=persistence.db.closed.unexpected',
          'operation=open',
        );
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      log.warn(
        'Open failed',
        'event=persistence.db.open.failed',
        'operation=open',
        req.error,
      );
      dbPromise = null;
      resolve(null);
    };
    req.onblocked = () => {
      log.warn(
        'Open blocked',
        'event=persistence.db.open.blocked',
        'operation=open',
      );
      dbPromise = null;
      resolve(null);
    };
  }).catch((err: unknown) => {
    // open() can throw instead of failing its request.
    log.warn(
      'Open failed',
      'event=persistence.db.open.failed',
      'operation=open',
      err,
    );
    dbPromise = null;
    return null;
  });
  return dbPromise;
}

export function transactionDone(
  tx: IDBTransaction,
  onAbort?: (error: DOMException | null) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => {
      onAbort?.(tx.error);
      reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    };
  });
}

export function requestResult<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}
