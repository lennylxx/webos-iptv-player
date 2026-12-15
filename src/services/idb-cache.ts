import { CONFIG } from '../config';
import {
  catalogChunkMeta, catalogChunkRange, joinCatalogRecord, putCatalogRecord, wholeCatalogKey,
} from './catalog-chunks';
import type { Channel, EpgSource, ParsedEpg } from '../types';
import { createLogger } from '../utils/logger';
import type { SearchIndexCandidate } from '../workers/tasks';
import {
  CACHE_META_STORE as META_STORE,
  CACHE_STORES,
  cacheKeyPath,
  CATALOG_STORE,
  CHANNEL_HEALTH_STORE,
  EPG_STORE,
  openPersistenceDb,
  PLAYLIST_STORE,
  requestResult,
  SEARCH_INDEX_STORE,
  STREAM_MIME_STORE,
  SUBTITLE_STORE,
  LLM_STORE,
  transactionDone,
  type CacheStore,
} from './idb-database';
import {
  heldRecord,
  isSpentStandIn,
  releaseHeldRecord,
  withHeldValue,
  type HeldRecord,
} from './held-records';
import {
  cacheEntryMetaId,
  cacheRecordTimestamp,
  PLAYLIST_CACHE_KEY,
} from './idb-schema';
import { JSON_NULL_BYTES, serializedBytes } from '../utils/serialized-bytes';
import { yieldToEventLoop } from '../utils/yield';
import {
  type EpgFilterLists,
  isPackedEpg,
  packEpg,
  packEpgFilter,
  unpackEpgFilter,
  unpackEpgSliced,
} from './epg-cache-codec';
import {
  chunkedPlaylistWrites,
  isPlaylistChunkKey,
  playlistChunkChannels,
  playlistChunkInfo,
  playlistChunkKey,
  playlistChunkRange,
} from './playlist-chunks';

const log = createLogger('CacheStorage');
const CACHE_CATEGORIES = ['playlist', 'epg', 'catalog', 'subtitle', 'health', 'search', 'ai'] as const;
const MAX_BUDGET_BYTES = 1024 * 1024 * 1024;
const STANDARD_QUOTA_SHARE = 0.5;
// The prefixed API reports no usage, so nothing checks the origin before a
// write. On the webOS 4 emulator writes failed at about 60% of its quota, and
// personal records need the rest.
const PREFIXED_QUOTA_SHARE = 0.25;
const PREFIXED_QUOTA_TIMEOUT_MS = 1000;
// Least valuable first. Pruning ahead of a write never evicts the playlist the
// app boots from; only the engine's quota error does.
const EVICTION_ORDER: readonly CacheCategory[] = ['search', 'subtitle', 'ai', 'catalog', 'epg', 'playlist'];
const BUDGET_EVICTION_ORDER = EVICTION_ORDER.filter((category) => category !== 'playlist');
const SUBTITLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SEARCH_INDEX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LLM_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const CLEANUP_MARGIN_BYTES = 4 * 1024 * 1024;
const ENTRY_META_PREFIX = 'entry:';
const ENTRY_META_INDEX_KEY = 'entry-index';
const ENTRY_META_VERSION = 1;
const ACCESS_TOUCH_INTERVAL_MS = 60 * 60 * 1000;
const STORAGE_ESTIMATE_TTL_MS = 60 * 1000;

export type CacheCategory = typeof CACHE_CATEGORIES[number];

interface CacheFields {
  cacheCategory: CacheCategory;
  createdAt: number;
  updatedAt: number;
  lastAccessedAt: number;
  expiresAt: number | null;
  byteSize: number;
}

interface CacheMeta {
  category: CacheCategory | 'total';
  bytes: number;
  entries: number;
  updatedAt: number;
}

interface CacheEntryMeta {
  category: string;
  cacheCategory: CacheCategory;
  store: CacheStore;
  key: IDBValidKey;
  byteSize: number;
  expiresAt: number | null;
  lastAccessedAt: number;
  /** The record's own timestamp, so the app worker can tell its version cheaply. */
  timestamp?: number;
  chunkTimestamp?: number;
  chunkCount?: number;
  state?: CatalogListState;
}

interface CacheCandidate {
  store: CacheStore;
  key: IDBValidKey;
  category: CacheCategory;
  byteSize: number;
  expiresAt: number | null;
  lastAccessedAt: number;
}

export interface CacheUsageEntry {
  bytes: number;
  entries: number;
}

export interface CacheUsageSummary {
  total: CacheUsageEntry;
  categories: Record<CacheCategory, CacheUsageEntry>;
  // Null when the engine reports no quota.
  budgetBytes: number | null;
  originUsageBytes: number | null;
  quotaBytes: number | null;
}

export interface CachedEpgFilter extends EpgFilterLists {
  /** Fingerprint of the inputs the filter was built from. */
  key?: string;
}

export interface CachedEpgEntry {
  url: string;
  timestamp: number;
  data: ParsedEpg;
  /** Channel filter the entry was parsed with; absent means the whole feed. */
  filter?: CachedEpgFilter | null;
}

export interface CachedCatalogMetadata {
  timestamp: number;
  state?: CatalogListState;
}

export interface CachedCatalogEntry<T = unknown> extends CachedCatalogMetadata {
  key: string;
  data: T;
}

export interface CatalogListState {
  complete: boolean;
  refreshAfter: number;
  freshSince?: number;
}

interface StreamMimeEntry {
  mime: string;
  updatedAt: number;
}

interface CachedPlaylistPayload {
  sourceSignature: string;
  // The channels a write carries; they are stored as chunk records (`chunkCount`).
  channels?: Channel[];
  chunkCount?: number;
  channelCount?: number;
  epgSources: EpgSource[];
  timestamp: number;
  // Every playlist id the channels may carry, so a load can skip scanning them.
  sourceIds?: string[];
}

type StoredRecord = Record<string, unknown> & CacheFields;

interface QuotaEstimate {
  usage: number | null;
  quota: number | null;
  /** The part of the quota the cache may budget for. */
  share: number;
}

// Chromium's pre-StorageManager quota API, `navigator.webkitTemporaryStorage`.
interface WebkitTemporaryStorage {
  queryUsageAndQuota(onQuota: (usage: number, quota: number) => void, onError: () => void): void;
}

const UNKNOWN_QUOTA: QuotaEstimate = { usage: null, quota: null, share: STANDARD_QUOTA_SHARE };

let metadataPromise: Promise<void> | null = null;
let mutationChain: Promise<void> = Promise.resolve();
const accessTouches = new Map<string, number>();
let storageEstimateCache: { value: QuotaEstimate; timestamp: number } | null = null;
let prefixedQuery: Promise<QuotaEstimate> | null = null;
let prefixedQuotaSilent = false;
let scheduledPlaylist: {
  channels: Channel[];
  epgSources: EpgSource[];
  timestamp: number;
  refreshIntervalMs: number | null;
  sourceSignature: string;
  sourceIds: string[] | undefined;
  scheduledAt: number;
} | null = null;
let playlistFrame: number | null = null;
let playlistGeneration = 0;
let playlistTimer: ReturnType<typeof setTimeout> | null = null;
let clearGeneration = 0;

function enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
  const result = mutationChain.then(operation, operation);
  mutationChain = result.then(() => {}, () => {});
  return result;
}

function cancelPlaylistSchedule(): void {
  if (playlistFrame !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(playlistFrame);
  }
  if (playlistTimer !== null) clearTimeout(playlistTimer);
  playlistFrame = null;
  playlistTimer = null;
}

function discardScheduledPlaylist(
  reason: 'cache_clear' | 'rescheduled',
  next: Channel[] | null = null,
): void {
  cancelPlaylistSchedule();
  if (scheduledPlaylist) {
    if (scheduledPlaylist.channels !== next) releaseHeldRecord(scheduledPlaylist.channels);
    log.info(
      'Playlist cache write cancelled',
      'event=playlist.cache.write.cancelled',
      `reason=${reason}`,
      `channels=${String(scheduledPlaylist.channels.length)}`,
      `epg=${String(scheduledPlaylist.epgSources.length)}`,
    );
  }
  scheduledPlaylist = null;
}

function persistScheduledPlaylist(): void {
  cancelPlaylistSchedule();
  const pending = scheduledPlaylist;
  scheduledPlaylist = null;
  if (!pending) return;
  const started = Date.now();
  log.info(
    'Playlist cache write started',
    'event=playlist.cache.write.started',
    `channels=${String(pending.channels.length)}`,
    `epg=${String(pending.epgSources.length)}`,
    `delayMs=${String(started - pending.scheduledAt)}`,
  );
  void setCachedPlaylistWithSignature(
    pending.channels,
    pending.epgSources,
    pending.timestamp,
    pending.sourceSignature,
    pending.refreshIntervalMs,
    pending.sourceIds,
  ).then((stored) => {
    if (stored) {
      for (const listener of playlistWriteListeners) listener();
      log.info(
        'Playlist cache write completed',
        'event=playlist.cache.write.completed',
        `channels=${String(pending.channels.length)}`,
        `epg=${String(pending.epgSources.length)}`,
        `elapsedMs=${String(Date.now() - started)}`,
      );
    } else {
      log.warn(
        'Playlist cache write was not accepted',
        'event=playlist.cache.write.skipped',
        'operation=write',
        `channels=${String(pending.channels.length)}`,
        `elapsedMs=${String(Date.now() - started)}`,
      );
    }
  }, (err) => log.error(
    'Playlist cache write failed',
    'event=playlist.cache.write.failed',
    'operation=write',
    `channels=${String(pending.channels.length)}`,
    `elapsedMs=${String(Date.now() - started)}`,
    err,
  ));
}

const playlistWriteListeners: Array<() => void> = [];

/** Called after a scheduled playlist write lands in IndexedDB. */
export function onPlaylistCacheWritten(listener: () => void): () => void {
  playlistWriteListeners.push(listener);
  return () => {
    const index = playlistWriteListeners.indexOf(listener);
    if (index >= 0) playlistWriteListeners.splice(index, 1);
  };
}

export interface CacheRecordRef {
  store: typeof PLAYLIST_STORE | typeof CATALOG_STORE;
  key: string;
  timestamp: number;
}

// The stored record an in-memory array was read from or written to, so the
// app worker can read the same strings from IndexedDB instead of a postMessage.
const recordRefs = new WeakMap<object, CacheRecordRef>();

export function cacheRecordRef(value: object): CacheRecordRef | null {
  return recordRefs.get(value) ?? null;
}

function rememberRecord(value: unknown, ref: CacheRecordRef): void {
  if (value && typeof value === 'object') recordRefs.set(value, ref);
}

export interface PlaylistCacheToken {
  signature: string;
  generation: number;
}

// Taken when a refresh starts, so a response that outlives a source edit or a
// cache clear is not stored under the new configuration.
export function playlistCacheToken(): PlaylistCacheToken {
  return { signature: playlistSourceSignature(), generation: playlistGeneration };
}

export function scheduleCachedPlaylist(
  channels: Channel[],
  epgSources: EpgSource[] = [],
  timestamp = Date.now(),
  refreshIntervalMs: number | null = CONFIG.DEFAULT_PLAYLIST_REFRESH_INTERVAL_MS,
  token: PlaylistCacheToken = playlistCacheToken(),
  sourceIds?: string[],
): void {
  if (!channels.length) return;
  if (
    token.generation !== playlistGeneration
    || token.signature !== playlistSourceSignature()
  ) {
    releaseHeldRecord(channels);
    log.info(
      'Playlist cache write skipped',
      'event=playlist.cache.write.skipped',
      'operation=schedule',
      'reason=stale_refresh',
      `channels=${String(channels.length)}`,
    );
    return;
  }
  if (scheduledPlaylist) discardScheduledPlaylist('rescheduled', channels);
  const scheduledAt = Date.now();
  scheduledPlaylist = {
    channels,
    epgSources,
    timestamp,
    refreshIntervalMs,
    sourceSignature: token.signature,
    sourceIds,
    scheduledAt,
  };
  cancelPlaylistSchedule();
  log.info(
    'Playlist cache write scheduled',
    'event=playlist.cache.write.scheduled',
    `channels=${String(channels.length)}`,
    `epg=${String(epgSources.length)}`,
    `delayMs=${String(CONFIG.PLAYLIST_CACHE_WRITE_DELAY_MS)}`,
  );
  if (typeof requestAnimationFrame === 'function') {
    playlistFrame = requestAnimationFrame(() => {
      playlistFrame = requestAnimationFrame(() => {
        playlistFrame = null;
        playlistTimer = setTimeout(
          persistScheduledPlaylist,
          CONFIG.PLAYLIST_CACHE_WRITE_DELAY_MS,
        );
      });
    });
  } else {
    playlistTimer = setTimeout(
      persistScheduledPlaylist,
      CONFIG.PLAYLIST_CACHE_WRITE_DELAY_MS,
    );
  }
}

export async function flushCacheWrites(): Promise<void> {
  if (scheduledPlaylist) persistScheduledPlaylist();
  await mutationChain;
}

function categoryForStore(store: CacheStore): CacheCategory {
  switch (store) {
    case PLAYLIST_STORE: return 'playlist';
    case EPG_STORE: return 'epg';
    case CATALOG_STORE: return 'catalog';
    case STREAM_MIME_STORE: return 'catalog';
    case SUBTITLE_STORE: return 'subtitle';
    case CHANNEL_HEALTH_STORE: return 'health';
    case SEARCH_INDEX_STORE: return 'search';
    case LLM_STORE: return 'ai';
  }
}

function ttlFor(category: CacheCategory): number {
  switch (category) {
    case 'playlist': return CONFIG.DEFAULT_PLAYLIST_REFRESH_INTERVAL_MS;
    case 'epg': return CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS;
    case 'catalog': return CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS;
    case 'subtitle': return SUBTITLE_TTL_MS;
    case 'health': return 30 * 24 * 60 * 60 * 1000;
    case 'search': return SEARCH_INDEX_TTL_MS;
    case 'ai': return LLM_TTL_MS;
  }
}

const openDb = openPersistenceDb;

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function entryMetaId(store: CacheStore, key: IDBValidKey): string {
  return cacheEntryMetaId(store, key);
}

function entryMeta(
  store: CacheStore,
  key: IDBValidKey,
  record: StoredRecord,
  lastAccessedAt = record.lastAccessedAt,
): CacheEntryMeta {
  const state = store === CATALOG_STORE ? catalogListState(record.state) : undefined;
  const meta: CacheEntryMeta = {
    category: entryMetaId(store, key),
    cacheCategory: categoryForStore(store),
    store,
    key,
    byteSize: record.byteSize,
    expiresAt: record.expiresAt,
    lastAccessedAt,
    timestamp: cacheRecordTimestamp(record),
    ...(state ? { state } : {}),
  };
  return store === CATALOG_STORE && typeof record.chunkCount === 'number'
    ? catalogChunkMeta(meta, { key, chunkCount: record.chunkCount }) : meta;
}

function isCacheEntryMeta(value: unknown): value is CacheEntryMeta {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<CacheEntryMeta>;
  return typeof record.category === 'string'
    && record.category.indexOf(ENTRY_META_PREFIX) === 0
    && typeof record.store === 'string'
    && CACHE_STORES.includes(record.store as CacheStore)
    && record.key !== undefined
    && typeof record.byteSize === 'number'
    && typeof record.lastAccessedAt === 'number';
}

function isNormalizedRecord(store: CacheStore, raw: Record<string, unknown>): raw is StoredRecord {
  return raw.cacheCategory === categoryForStore(store)
    && typeof raw.createdAt === 'number'
    && Number.isFinite(raw.createdAt)
    && typeof raw.updatedAt === 'number'
    && Number.isFinite(raw.updatedAt)
    && typeof raw.lastAccessedAt === 'number'
    && Number.isFinite(raw.lastAccessedAt)
    && (raw.expiresAt === null
      || (typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt)))
    && typeof raw.byteSize === 'number'
    && Number.isFinite(raw.byteSize)
    && raw.byteSize > 0;
}

/** A value the app worker holds, and where it goes in the record. */
interface HeldSlot {
  record: HeldRecord;
  field: string;
  /** The page's copy of a top-level `field` as stored, when it differs from
   *  the value the record was built with. */
  pageValue?: () => unknown;
}

function usePageValue(record: Record<string, unknown>, slot: HeldSlot): void {
  if (slot.pageValue) record[slot.field] = slot.pageValue();
}

// Null once the worker lost the value, so only the page's copy is left.
async function heldBytes(record: HeldRecord): Promise<number | null> {
  if (record.bytes !== undefined) return record.bytes;
  return record.measure ? record.measure() : null;
}

function normalizeRecord(
  store: CacheStore,
  raw: Record<string, unknown>,
  now = Date.now(),
  held: { field: string; bytes: number } | null = null,
): StoredRecord {
  const category = categoryForStore(store);
  const timestamp = finiteNumber(raw.timestamp, now);
  const updatedAt = finiteNumber(raw.updatedAt, timestamp);
  const createdAt = finiteNumber(raw.createdAt, updatedAt);
  const expiresAt = raw.expiresAt === null
    ? null
    : finiteNumber(raw.expiresAt, updatedAt + ttlFor(category));
  const normalized: StoredRecord = {
    ...raw,
    cacheCategory: category,
    createdAt,
    updatedAt,
    lastAccessedAt: finiteNumber(raw.lastAccessedAt, updatedAt),
    expiresAt,
    byteSize: 0,
  };
  // The worker already measured a held value; walking it here would stall.
  normalized.byteSize = held
    ? serializedBytes(withHeldValue(normalized, held.field, null)) - JSON_NULL_BYTES + held.bytes
    : serializedBytes(normalized);
  return normalized;
}

async function readRaw(store: CacheStore, key: IDBValidKey): Promise<StoredRecord | null> {
  const db = await openDb();
  if (!db) {
    if (store === CATALOG_STORE) {
      log.warn(
        'Catalog cache is unavailable',
        'event=xtream.cache.unavailable',
        'operation=read',
      );
    }
    return null;
  }
  try {
    let raw: Record<string, unknown> | null | undefined;
    if (store === CATALOG_STORE && wholeCatalogKey(key)) {
      // A rebuild first restores the entries of every list it finds.
      await ensureMetadata();
      const records = db.transaction(CATALOG_STORE, 'readonly').objectStore(CATALOG_STORE);
      const [record, chunks] = await Promise.all([
        requestResult<Record<string, unknown> | undefined>(records.get(key)),
        requestResult(records.getAll(catalogChunkRange(key, IDBKeyRange))),
      ]);
      raw = joinCatalogRecord(key, record, chunks);
      const orphaned = raw ? await orphanedCatalogRead(key, record !== undefined, chunks) : null;
      if (orphaned !== null) {
        void discardOrphanedCatalogChunks(key, orphaned);
        return null;
      }
      if (!raw && (record || chunks.length || (await readEntryMeta(store, key))?.chunkCount)) {
        await discardBrokenCatalog(key);
        throw new Error('Incomplete catalog cache record');
      }
    } else {
      raw = await requestResult<Record<string, unknown> | undefined>(
        db.transaction(store, 'readonly').objectStore(store).get(key),
      );
    }
    if (!raw) return null;
    const normalized = isNormalizedRecord(store, raw) ? raw : normalizeRecord(store, raw);
    if (!isNormalizedRecord(store, raw)) {
      void persistNormalizedRecord(store, normalized);
    } else {
      void touchRecord(store, normalized);
    }
    return normalized;
  } catch (err) {
    if (store === CATALOG_STORE) {
      log.warn(
        'Catalog cache read failed',
        'event=xtream.cache.read.failed',
        'operation=read',
        'category=catalog',
        err,
      );
    } else {
      log.warn(
        'Cache read failed',
        'event=persistence.cache.read.failed',
        'operation=read',
        `category=${categoryForStore(store)}`,
        err,
      );
    }
    return null;
  }
}

function touchRecord(store: CacheStore, record: StoredRecord): Promise<void> {
  const key = record[cacheKeyPath(store)] as IDBValidKey;
  return touchEntry(store, key, cacheRecordTimestamp(record), now => entryMeta(store, key, record, now));
}

// Without a record at hand, an entry missing its metadata stays untouched.
async function touchEntry(
  store: CacheStore,
  key: IDBValidKey,
  timestamp: number | undefined,
  missing: ((now: number) => CacheEntryMeta) | null,
): Promise<void> {
  const id = entryMetaId(store, key);
  const now = Date.now();
  const lastTouch = accessTouches.get(id);
  if (lastTouch !== undefined && now - lastTouch < ACCESS_TOUCH_INTERVAL_MS) return;
  accessTouches.set(id, now);
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction(META_STORE, 'readwrite');
    const metadata = tx.objectStore(META_STORE);
    const request = metadata.get(id);
    request.onsuccess = () => {
      const current: unknown = request.result;
      if (isCacheEntryMeta(current) && (current.timestamp ?? current.chunkTimestamp) !== undefined) {
        if ((current.timestamp ?? current.chunkTimestamp) === timestamp) {
          metadata.put({ ...current, lastAccessedAt: now });
        }
      } else if (missing) {
        metadata.put(missing(now));
      }
    };
    await transactionDone(tx);
  } catch {
    // Access-time bookkeeping must not turn a valid cache hit into a miss.
  }
}

async function persistNormalizedRecord(store: CacheStore, record: StoredRecord): Promise<void> {
  try {
    await putRaw(store, record, false);
  } catch {
    // Legacy metadata backfill is best-effort; the payload remains readable.
  }
}

function emptyUsage(): Record<CacheCategory, CacheUsageEntry> {
  return {
    playlist: { bytes: 0, entries: 0 },
    epg: { bytes: 0, entries: 0 },
    catalog: { bytes: 0, entries: 0 },
    subtitle: { bytes: 0, entries: 0 },
    health: { bytes: 0, entries: 0 },
    search: { bytes: 0, entries: 0 },
    ai: { bytes: 0, entries: 0 },
  };
}

async function rebuildMetadata(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const categories = emptyUsage();
  const entries: CacheEntryMeta[] = [];
  // A list's chunks count toward its head entry, not as entries of their own.
  const chunkBytes = new Map<string, number>();
  const flatCatalogs = new Set<string>();
  const superseded = new Set<string>();
  // Search indexes are disposable and too large to re-measure here, so a
  // rebuild drops them instead.
  const scanned = CACHE_STORES.filter(store => store !== SEARCH_INDEX_STORE);
  try {
    const tx = db.transaction(scanned, 'readonly');
    const done = transactionDone(tx);
    await Promise.all(scanned.map((storeName) => new Promise<void>((resolve, reject) => {
      const category = categoryForStore(storeName);
      const req = tx.objectStore(storeName).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve();
          return;
        }
        const key = cursor.primaryKey;
        // String keys sort before compound keys. An older app can replace a
        // list without knowing that its predecessor also left chunks.
        if (storeName === CATALOG_STORE) {
          if (wholeCatalogKey(key) && Array.isArray(cursor.value.data)) flatCatalogs.add(key);
          if (Array.isArray(key) && flatCatalogs.has(String(key[0]))) {
            superseded.add(String(key[0]));
            cursor.continue();
            return;
          }
        }
        if ((storeName === PLAYLIST_STORE && isPlaylistChunkKey(key))
          || (storeName === CATALOG_STORE && Array.isArray(key) && key[1] !== -1)) {
          const head = Array.isArray(key) ? String(key[0]) : String(key).split('#')[0];
          const id = entryMetaId(storeName, head);
          const bytes = serializedBytes(cursor.value);
          categories[category].bytes += bytes;
          chunkBytes.set(id, (chunkBytes.get(id) ?? 0) + bytes);
          cursor.continue();
          return;
        }
        const record = normalizeRecord(storeName, cursor.value as Record<string, unknown>);
        categories[category].bytes += record.byteSize;
        categories[category].entries++;
        const logicalKey = storeName === CATALOG_STORE && Array.isArray(key) ? String(key[0]) : key;
        entries.push(entryMeta(storeName, logicalKey, record));
        cursor.continue();
      };
      req.onerror = () => reject(req.error ?? new Error('Cache scan failed'));
    })));
    await done;
    for (const entry of entries) {
      entry.byteSize += chunkBytes.get(entry.category) ?? 0;
    }

    const now = Date.now();
    const total = CACHE_CATEGORIES.reduce((sum, category) => ({
      bytes: sum.bytes + categories[category].bytes,
      entries: sum.entries + categories[category].entries,
    }), { bytes: 0, entries: 0 });
    const keysTx = db.transaction(META_STORE, 'readonly');
    const existingKeys = await requestResult(keysTx.objectStore(META_STORE).getAllKeys());
    const metaTx = db.transaction([META_STORE, SEARCH_INDEX_STORE, CATALOG_STORE], 'readwrite');
    superseded.forEach(key => metaTx.objectStore(CATALOG_STORE).delete(catalogChunkRange(key, IDBKeyRange)));
    metaTx.objectStore(SEARCH_INDEX_STORE).clear();
    const metaStore = metaTx.objectStore(META_STORE);
    for (const key of existingKeys) {
      if (typeof key === 'string' && key.indexOf(ENTRY_META_PREFIX) === 0) {
        metaStore.delete(key);
      }
    }
    for (const category of CACHE_CATEGORIES) {
      metaStore.put({ category, ...categories[category], updatedAt: now } satisfies CacheMeta);
    }
    metaStore.put({ category: 'total', ...total, updatedAt: now } satisfies CacheMeta);
    for (const entry of entries) metaStore.put(entry);
    metaStore.put({
      category: ENTRY_META_INDEX_KEY,
      version: ENTRY_META_VERSION,
      updatedAt: now,
    });
    await transactionDone(metaTx);
  } catch (err) {
    log.warn(
      'Cache accounting rebuild failed',
      'event=persistence.cache.accounting.rebuild.failed',
      'operation=rebuild',
      err,
    );
  }
}

async function ensureMetadata(): Promise<void> {
  if (metadataPromise) return metadataPromise;
  metadataPromise = (async () => {
    const db = await openDb();
    if (!db) return;
    try {
      const tx = db.transaction(META_STORE, 'readonly');
      const store = tx.objectStore(META_STORE);
      const [total, entryIndex] = await Promise.all([
        requestResult(store.get('total')),
        requestResult(store.get(ENTRY_META_INDEX_KEY)),
      ]);
      const indexVersion = (entryIndex as { version?: unknown } | undefined)?.version;
      if (!total || indexVersion !== ENTRY_META_VERSION) await rebuildMetadata();
    } catch {
      await rebuildMetadata();
    }
    try {
      await adoptLegacyCatalogEntries(db);
    } catch (err) {
      metadataPromise = null;
      log.warn(
        'Cache accounting rebuild failed',
        'event=persistence.cache.accounting.rebuild.failed',
        'operation=rebuild',
        'category=catalog',
        err,
      );
    }
  })();
  return metadataPromise;
}

const CATALOG_ENTRY_PREFIX = cacheEntryMetaId(CATALOG_STORE, '');

function legacyCatalogKey(id: IDBValidKey): string | null {
  if (typeof id !== 'string' || id.indexOf(CATALOG_ENTRY_PREFIX) !== 0) return null;
  const match = /^(.*),-?\d+$/.exec(id.slice(CATALOG_ENTRY_PREFIX.length));
  return match && wholeCatalogKey(match[1]) ? match[1] : null;
}

// An older app's rebuild gives each record of a split list an entry of its own,
// keyed by the compound record key, and keeps the current index version.
// Merge them back into the list's entry so it is neither evicted in parts nor
// fetched again; parts of a list rewritten flat or missing its head go.
async function adoptLegacyCatalogEntries(db: IDBDatabase): Promise<void> {
  const ids = await requestResult(db.transaction(META_STORE, 'readonly').objectStore(META_STORE)
    .getAllKeys(IDBKeyRange.bound(CATALOG_ENTRY_PREFIX, `${CATALOG_ENTRY_PREFIX}\uffff`)));
  const keys = new Set<string>();
  for (const id of ids) {
    const key = legacyCatalogKey(id);
    if (key !== null) keys.add(key);
  }
  if (!keys.size) return;
  const tx = db.transaction([META_STORE, CATALOG_STORE], 'readwrite');
  const metadata = tx.objectStore(META_STORE);
  const records = tx.objectStore(CATALOG_STORE);
  const lists = Array.from(keys, (key) => {
    const id = entryMetaId(CATALOG_STORE, key);
    return {
      key,
      id,
      parts: metadata.getAll(IDBKeyRange.bound(`${id},`, `${id},\uffff`)),
      entry: metadata.count(id),
      flat: records.count(key),
      head: records.get([key, -1]),
    };
  });
  const usage = [metadata.get('catalog'), metadata.get('total')];
  // Requests settle in order, so the others are done when the last one is.
  usage[1].onsuccess = () => {
    let bytes = 0;
    let entries = 0;
    for (const list of lists) {
      const parts = (list.parts.result as unknown[]).filter((part): part is CacheEntryMeta =>
        isCacheEntryMeta(part) && Array.isArray(part.key) && part.key[0] === list.key);
      if (!parts.length) continue;
      const size = parts.reduce((sum, part) => sum + part.byteSize, 0);
      for (const part of parts) metadata.delete(part.category);
      const head = list.head.result as Record<string, unknown> | undefined;
      if (list.flat.result === 0 && list.entry.result === 0 && head
        && typeof head.chunkCount === 'number' && typeof head.timestamp === 'number') {
        const base = parts.find(part => (part.key as unknown[])[1] === -1) ?? parts[0];
        const state = catalogListState(base.state) ?? catalogListState(head.state);
        metadata.put(catalogChunkMeta({
          ...base,
          category: list.id,
          key: list.key,
          byteSize: size,
          lastAccessedAt: Math.max(...parts.map(part => part.lastAccessedAt)),
          timestamp: head.timestamp,
          ...(state ? { state } : {}),
        }, { key: list.key, chunkCount: head.chunkCount }));
        entries += parts.length - 1;
        continue;
      }
      // A list refreshed since keeps its chunks and the entry it wrote.
      if (list.flat.result > 0 || list.entry.result === 0) {
        records.delete(catalogChunkRange(list.key, IDBKeyRange));
      }
      bytes += size;
      entries += parts.length;
    }
    const now = Date.now();
    for (const request of usage) {
      const current = request.result as CacheMeta | undefined;
      if (!current) continue;
      metadata.put({
        ...current,
        bytes: Math.max(0, finiteNumber(current.bytes, 0) - bytes),
        entries: Math.max(0, finiteNumber(current.entries, 0) - entries),
        updatedAt: now,
      } satisfies CacheMeta);
    }
  };
  await transactionDone(tx);
}

async function readMetadata(): Promise<{
  categories: Record<CacheCategory, CacheUsageEntry>;
  total: CacheUsageEntry;
}> {
  await ensureMetadata();
  const categories = emptyUsage();
  const total = { bytes: 0, entries: 0 };
  const db = await openDb();
  if (!db) return { categories, total };
  try {
    const tx = db.transaction(META_STORE, 'readonly');
    const records = await requestResult(tx.objectStore(META_STORE).getAll()) as CacheMeta[];
    for (const record of records) {
      if (record.category === 'total') {
        total.bytes = Math.max(0, finiteNumber(record.bytes, 0));
        total.entries = Math.max(0, finiteNumber(record.entries, 0));
      } else if (CACHE_CATEGORIES.includes(record.category)) {
        categories[record.category] = {
          bytes: Math.max(0, finiteNumber(record.bytes, 0)),
          entries: Math.max(0, finiteNumber(record.entries, 0)),
        };
      }
    }
  } catch (err) {
    log.warn(
      'Cache accounting read failed',
      'event=persistence.cache.accounting.read.failed',
      'operation=read',
      err,
    );
  }
  return { categories, total };
}

async function readEntryMeta(
  store: CacheStore,
  key: IDBValidKey,
): Promise<CacheEntryMeta | null> {
  const db = await openDb();
  if (!db) return null;
  const tx = db.transaction(META_STORE, 'readonly');
  return entryMetaOf(await requestResult(
    tx.objectStore(META_STORE).get(entryMetaId(store, key)),
  ));
}

function entryMetaOf(raw: unknown): CacheEntryMeta | null {
  if (!isCacheEntryMeta(raw)) return null;
  return raw.chunkTimestamp === undefined ? raw : { ...raw, timestamp: raw.chunkTimestamp };
}

function positiveOrNull(value: unknown): number | null {
  return typeof value === 'number' && value > 0 ? value : null;
}

async function standardEstimate(storage: StorageManager): Promise<QuotaEstimate> {
  try {
    const { usage, quota } = await storage.estimate();
    return {
      usage: typeof usage === 'number' ? usage : null,
      quota: positiveOrNull(quota),
      share: STANDARD_QUOTA_SHARE,
    };
  } catch {
    return UNKNOWN_QUOTA;
  }
}

function prefixedEstimate(storage: WebkitTemporaryStorage): Promise<QuotaEstimate> {
  return new Promise((resolve) => {
    let timedOut = false;
    const answer = (quota: unknown): void => {
      clearTimeout(timer);
      const value = positiveOrNull(quota);
      const estimate = value === null
        ? UNKNOWN_QUOTA
        : { usage: null, quota: value, share: PREFIXED_QUOTA_SHARE };
      if (!timedOut) {
        resolve(estimate);
      } else if (estimate.quota !== null) {
        // A slow engine answered after all; trust it again.
        prefixedQuotaSilent = false;
        storageEstimateCache = { value: estimate, timestamp: Date.now() };
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      prefixedQuotaSilent = true;
      log.warn(
        'Storage quota query never answered; using the fallback budget',
        'event=persistence.cache.quota.unavailable',
        'reason=timeout',
      );
      resolve(UNKNOWN_QUOTA);
    }, PREFIXED_QUOTA_TIMEOUT_MS);
    try {
      storage.queryUsageAndQuota((_usage, quota) => answer(quota), () => answer(null));
    } catch {
      answer(null);
    }
  });
}

async function storageEstimate(): Promise<QuotaEstimate> {
  if (typeof navigator === 'undefined') return UNKNOWN_QUOTA;
  // estimate() arrived in Chromium 61; older engines, webOS 4's Chromium 53
  // included, have only the prefixed API.
  // eslint-disable-next-line compat/compat
  const standard = navigator.storage as StorageManager | undefined;
  if (standard && typeof standard.estimate === 'function') return standardEstimate(standard);
  const prefixed = (navigator as Navigator & { webkitTemporaryStorage?: WebkitTemporaryStorage })
    .webkitTemporaryStorage;
  if (prefixedQuotaSilent || !prefixed || typeof prefixed.queryUsageAndQuota !== 'function') {
    return UNKNOWN_QUOTA;
  }
  if (!prefixedQuery) {
    const query = prefixedEstimate(prefixed);
    const settled = (): void => { prefixedQuery = null; };
    query.then(settled, settled);
    prefixedQuery = query;
  }
  return prefixedQuery;
}

async function cachedStorageEstimate(): Promise<QuotaEstimate> {
  const now = Date.now();
  const age = storageEstimateCache ? now - storageEstimateCache.timestamp : -1;
  // A clock set back, as when the TV syncs its time after boot, expires it too.
  if (storageEstimateCache && age >= 0 && age < STORAGE_ESTIMATE_TTL_MS) {
    return storageEstimateCache.value;
  }
  const value = await storageEstimate();
  if (value.quota !== null) storageEstimateCache = { value, timestamp: now };
  return value;
}

// Budget pruning keeps the playlist, so a playlist larger than the quota's
// share stretches the budget to hold it and leaves no room for anything else.
function cacheBudget(
  { quota, share }: QuotaEstimate,
  { categories }: { categories: Record<CacheCategory, CacheUsageEntry> },
): number | null {
  if (quota === null) return null;
  const budget = Math.min(Math.floor(quota * share), MAX_BUDGET_BYTES);
  return Math.max(budget, categories.playlist.bytes);
}

export async function getCacheUsage(): Promise<CacheUsageSummary> {
  const [metadata, estimate] = await Promise.all([readMetadata(), cachedStorageEstimate()]);
  return {
    ...metadata,
    budgetBytes: cacheBudget(estimate, metadata),
    originUsageBytes: estimate.usage,
    quotaBytes: estimate.quota,
  };
}

async function collectCandidates(): Promise<CacheCandidate[]> {
  const db = await openDb();
  if (!db) return [];
  await ensureMetadata();
  try {
    const tx = db.transaction(META_STORE, 'readonly');
    const records = await requestResult(tx.objectStore(META_STORE).getAll()) as unknown[];
    return records.filter(isCacheEntryMeta).map((record) => ({
      store: record.store,
      key: record.key,
      category: record.cacheCategory,
      byteSize: record.byteSize,
      expiresAt: record.expiresAt,
      lastAccessedAt: record.lastAccessedAt,
    }));
  } catch (err) {
    log.warn(
      'Cache candidate scan failed',
      'event=persistence.cache.eviction.scan.failed',
      'operation=scan',
      err,
    );
    return [];
  }
}

async function deleteCandidates(candidates: CacheCandidate[]): Promise<number> {
  if (!candidates.length) return 0;
  const db = await openDb();
  if (!db) return 0;
  const metadata = await readMetadata();
  const removedByCategory = emptyUsage();
  let removedBytes = 0;
  for (const candidate of candidates) {
    removedByCategory[candidate.category].bytes += candidate.byteSize;
    removedByCategory[candidate.category].entries++;
    removedBytes += candidate.byteSize;
  }
  try {
    const tx = db.transaction([...CACHE_STORES, META_STORE], 'readwrite');
    for (const candidate of candidates) {
      tx.objectStore(candidate.store).delete(candidate.key);
      if (candidate.store === PLAYLIST_STORE && typeof candidate.key === 'string') {
        const [lower, upper] = playlistChunkRange(candidate.key);
        tx.objectStore(candidate.store).delete(IDBKeyRange.bound(lower, upper));
      } else if (candidate.store === CATALOG_STORE && wholeCatalogKey(candidate.key)) {
        tx.objectStore(candidate.store).delete(catalogChunkRange(candidate.key, IDBKeyRange));
      }
      tx.objectStore(META_STORE).delete(entryMetaId(candidate.store, candidate.key));
      accessTouches.delete(entryMetaId(candidate.store, candidate.key));
    }
    const now = Date.now();
    const metaStore = tx.objectStore(META_STORE);
    for (const category of CACHE_CATEGORIES) {
      const removed = removedByCategory[category];
      const current = metadata.categories[category];
      metaStore.put({
        category,
        bytes: Math.max(0, current.bytes - removed.bytes),
        entries: Math.max(0, current.entries - removed.entries),
        updatedAt: now,
      } satisfies CacheMeta);
    }
    metaStore.put({
      category: 'total',
      bytes: Math.max(0, metadata.total.bytes - removedBytes),
      entries: Math.max(0, metadata.total.entries - candidates.length),
      updatedAt: now,
    } satisfies CacheMeta);
    await transactionDone(tx);
    return removedBytes;
  } catch (err) {
    log.warn(
      'Cache eviction failed',
      'event=persistence.cache.eviction.failed',
      'operation=evict',
      err,
    );
    return 0;
  }
}

async function removeExpiredRecord(store: CacheStore, key: IDBValidKey): Promise<void> {
  await enqueueMutation(async () => {
    const current = await readRawWithoutTouch(store, key);
    if (!current || current.expiresAt === null || current.expiresAt > Date.now()) return;
    await deleteCandidates([{
      store,
      key,
      category: categoryForStore(store),
      byteSize: current.byteSize,
      expiresAt: current.expiresAt,
      lastAccessedAt: current.lastAccessedAt,
    }]);
  });
}

async function pruneBytes(
  targetBytes: number,
  order: readonly CacheCategory[] = EVICTION_ORDER,
): Promise<number> {
  if (targetBytes <= 0) return 0;
  const now = Date.now();
  const candidates = (await collectCandidates()).filter((item) => order.includes(item.category));
  const selected: CacheCandidate[] = [];
  const selectedKeys = new Set<string>();
  let bytes = 0;
  const addUntilTarget = (items: CacheCandidate[]) => {
    for (const item of items) {
      if (bytes >= targetBytes) break;
      const id = `${item.store}|${String(item.key)}`;
      if (selectedKeys.has(id)) continue;
      selectedKeys.add(id);
      selected.push(item);
      bytes += item.byteSize;
    }
  };

  addUntilTarget(candidates
    .filter((item) => item.expiresAt !== null && item.expiresAt <= now)
    .sort((a, b) => (a.expiresAt ?? 0) - (b.expiresAt ?? 0)));
  for (const category of order) {
    addUntilTarget(candidates
      .filter((item) => item.category === category)
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt));
  }
  return deleteCandidates(selected);
}

// A fixed margin would empty a budget of a few MiB at the first overrun.
function cleanupMargin(budgetBytes: number): number {
  return Math.min(CLEANUP_MARGIN_BYTES, Math.floor(budgetBytes * 0.1));
}

async function ensureCapacity(deltaBytes: number): Promise<void> {
  if (deltaBytes <= 0) return;
  const metadata = await readMetadata();
  const estimate = await cachedStorageEstimate();
  const budgetBytes = cacheBudget(estimate, metadata);
  // Without a quota, the engine's quota error is the only guard.
  if (budgetBytes === null || estimate.quota === null) return;
  // A record the budget can't hold even alone would only flush the rest.
  const cacheOver = deltaBytes <= budgetBytes
    ? metadata.total.bytes + deltaBytes - budgetBytes
    : 0;
  const originOver = estimate.usage !== null
    ? estimate.usage + deltaBytes - Math.floor(estimate.quota * 0.8)
    : 0;
  const required = Math.max(cacheOver, originOver);
  if (required > 0) {
    log.info(
      'Cache budget exceeded; pruning',
      'event=persistence.cache.budget.exceeded',
      'operation=evict',
      `requiredBytes=${required}`,
      `incomingBytes=${deltaBytes}`,
    );
    await pruneBytes(
      required + Math.max(cleanupMargin(budgetBytes), Math.floor(deltaBytes * 0.1)),
      BUDGET_EVICTION_ORDER,
    );
  }
}

function isQuotaError(err: unknown): boolean {
  return err instanceof DOMException && (
    err.name === 'QuotaExceededError'
    || err.name === 'NS_ERROR_DOM_QUOTA_REACHED'
  );
}

async function commitRecord(
  store: CacheStore,
  record: StoredRecord,
  previous: CacheEntryMeta | null,
  slot: HeldSlot | null = null,
): Promise<boolean> {
  const db = await openDb();
  if (!db) throw new Error('IndexedDB unavailable');
  const metadata = await readMetadata();
  const category = categoryForStore(store);
  const deltaBytes = record.byteSize - (previous?.byteSize ?? 0);
  const deltaEntries = previous ? 0 : 1;
  const categoryUsage = metadata.categories[category];
  const now = Date.now();
  const key = record[cacheKeyPath(store)] as IDBValidKey;
  const meta: CacheMeta[] = [{
    category,
    bytes: Math.max(0, categoryUsage.bytes + deltaBytes),
    entries: Math.max(0, categoryUsage.entries + deltaEntries),
    updatedAt: now,
  }, {
    category: 'total',
    bytes: Math.max(0, metadata.total.bytes + deltaBytes),
    entries: Math.max(0, metadata.total.entries + deltaEntries),
    updatedAt: now,
  }];
  const chunked = isChunkedWrite(store, record, slot);
  if (slot) {
    const held = slot.record;
    const result = await held.write({
      field: slot.field,
      ...(chunked ? { chunkKeyPath: cacheKeyPath(store) } : {}),
      writes: [
        { store, value: withHeldValue(record, slot.field, null) },
        { store: META_STORE, value: { ...entryMeta(store, key, record) } },
        ...meta.map(value => ({ store: META_STORE, value: { ...value } })),
      ],
    });
    if (result === 'written') return true;
    if (result === 'quota_exceeded') throw new DOMException('Cache quota exceeded', 'QuotaExceededError');
    if (result === 'failed') throw new Error('Worker cache write failed');
    if (held.detached) throw new Error('Worker lost the value to cache');
    return false;
  }
  const tx = db.transaction([store, META_STORE], 'readwrite');
  if (chunked) {
    for (const write of chunkedPlaylistWrites(store, record, cacheKeyPath(store))) {
      if (write.deleteRange) {
        tx.objectStore(store).delete(IDBKeyRange.bound(write.deleteRange[0], write.deleteRange[1]));
      }
      if (write.value) tx.objectStore(store).put(write.value);
    }
  } else if (store === CATALOG_STORE) {
    putCatalogRecord(tx.objectStore(store), record, IDBKeyRange);
  } else {
    tx.objectStore(store).put(record);
  }
  const entry = entryMeta(store, key, record);
  tx.objectStore(META_STORE).put(store === CATALOG_STORE ? catalogChunkMeta(entry, record) : entry);
  for (const value of meta) tx.objectStore(META_STORE).put(value);
  await transactionDone(tx, (error) => {
    if (store === CATALOG_STORE) {
      log.warn(
        'Catalog cache write aborted',
        'event=xtream.cache.write.aborted',
        'operation=write',
        'category=catalog',
        error,
      );
    }
  });
  return true;
}

// A playlist write that carries its channels stores them as chunk records.
function isChunkedWrite(store: CacheStore, record: StoredRecord, slot: HeldSlot | null): boolean {
  if (store !== PLAYLIST_STORE) return false;
  if (slot) return slot.field === 'data.channels';
  const data = record.data as { channels?: unknown } | undefined;
  return Array.isArray(data?.channels);
}

// The page then pays the clone the worker was holding the value to spare it.
function logHeldFallback(store: CacheStore, stage: 'measure' | 'write', outcome: 'page' | 'skipped'): void {
  log.warn(
    'Worker no longer holds the value to cache',
    'event=persistence.cache.held.fallback',
    `stage=${stage}`,
    `category=${categoryForStore(store)}`,
    `outcome=${outcome}`,
  );
}

// A restarted worker lost the value, so the page writes its own copy,
// measured afresh since the page may have changed it after the worker did.
// The slot is cleared then, so a quota retry skips the worker.
async function commitWithFallback(
  store: CacheStore,
  key: IDBValidKey,
  record: StoredRecord,
  target: { held: HeldSlot | null },
): Promise<void> {
  if (await commitRecord(store, record, await readEntryMeta(store, key), target.held)) return;
  logHeldFallback(store, 'write', 'page');
  if (target.held) usePageValue(record, target.held);
  target.held = null;
  const measured = record.byteSize;
  record.byteSize = 0;
  record.byteSize = serializedBytes(record);
  await ensureCapacity(record.byteSize - measured);
  await commitRecord(store, record, await readEntryMeta(store, key));
}

async function putRawNow(
  store: CacheStore,
  raw: Record<string, unknown>,
  allowQuotaRetry = true,
  slot: HeldSlot | null = null,
): Promise<boolean> {
  const key = raw[cacheKeyPath(store)] as IDBValidKey | undefined;
  if (key === undefined || key === null) return false;
  const db = await openDb();
  if (!db) {
    if (store === CATALOG_STORE) {
      log.warn(
        'Catalog cache is unavailable',
        'event=xtream.cache.unavailable',
        'operation=write',
      );
    }
    return false;
  }
  await ensureMetadata();
  let held = slot;
  const bytes = held ? await heldBytes(held.record) : null;
  if (held && bytes === null) {
    logHeldFallback(store, 'measure', held.record.detached ? 'skipped' : 'page');
    if (held.record.detached) return false;
    usePageValue(raw, held);
    held = null;
  }
  const previous = await readEntryMeta(store, key);
  const record = normalizeRecord(
    store,
    raw,
    Date.now(),
    held && bytes !== null ? { field: held.field, bytes } : null,
  );
  await ensureCapacity(Math.max(0, record.byteSize - (previous?.byteSize ?? 0)));
  const target = { held };
  try {
    await commitWithFallback(store, key, record, target);
    return true;
  } catch (err) {
    if (allowQuotaRetry && isQuotaError(err)) {
      log.warn(
        'Cache quota exceeded; pruning before retry',
        'event=persistence.cache.quota.exceeded',
        'operation=write',
        `category=${categoryForStore(store)}`,
        `recordBytes=${record.byteSize}`,
      );
      await pruneBytes(record.byteSize + CLEANUP_MARGIN_BYTES);
      try {
        await commitWithFallback(store, key, record, target);
        return true;
      } catch (retryErr) {
        if (store === CATALOG_STORE) {
          log.warn(
            'Catalog cache write failed',
            'event=xtream.cache.write.failed',
            'operation=write',
            'category=catalog',
            'reason=quota_retry_failed',
            retryErr,
          );
        } else {
          log.error(
            'Cache write failed after quota cleanup',
            'event=persistence.cache.write.failed',
            'operation=write',
            `category=${categoryForStore(store)}`,
            'reason=quota_retry_failed',
            retryErr,
          );
        }
        return false;
      }
    }
    if (store === CATALOG_STORE) {
      log.warn(
        'Catalog cache write failed',
        'event=xtream.cache.write.failed',
        'operation=write',
        'category=catalog',
        err,
      );
    } else {
      log.warn(
        'Cache write failed',
        'event=persistence.cache.write.failed',
        'operation=write',
        `category=${categoryForStore(store)}`,
        err,
      );
    }
    return false;
  }
}

function putRaw(
  store: CacheStore,
  raw: Record<string, unknown>,
  allowQuotaRetry = true,
  held: HeldSlot | null = null,
): Promise<boolean> {
  return enqueueMutation(() => putRawNow(store, raw, allowQuotaRetry, held));
}

async function readRawWithoutTouch(
  store: CacheStore,
  key: IDBValidKey,
): Promise<StoredRecord | null> {
  const db = await openDb();
  if (!db) return null;
  const tx = db.transaction(store, 'readonly');
  const raw = await requestResult(tx.objectStore(store).get(key)) as
    Record<string, unknown> | undefined;
  if (!raw) return null;
  return isNormalizedRecord(store, raw) ? raw : normalizeRecord(store, raw);
}

async function readStoreEntries(store: CacheStore): Promise<CacheEntryMeta[]> {
  const db = await openDb();
  if (!db) throw new Error('IndexedDB unavailable');
  await ensureMetadata();
  const tx = db.transaction(META_STORE, 'readonly');
  const records = await requestResult(tx.objectStore(META_STORE).getAll()) as unknown[];
  return records.filter((record): record is CacheEntryMeta =>
    isCacheEntryMeta(record) && record.store === store);
}

function usageOf(entries: CacheEntryMeta[]): { bytes: number; entries: number } {
  return entries.reduce((usage, entry) => ({
    bytes: usage.bytes + entry.byteSize,
    entries: usage.entries + 1,
  }), { bytes: 0, entries: 0 });
}

const SEARCH_SOURCE_STORES: readonly CacheStore[] = [PLAYLIST_STORE, EPG_STORE, CATALOG_STORE];
// Bumped when a source store is cleared, so an index write that was reserved
// before the clear but lands after it is removed on settle.
const sourceClearGenerations: Record<string, number> = {};

function indexSourceStore(key: string): string {
  return key.slice(0, Math.max(0, key.indexOf('|')));
}

async function clearStoreNow(store: CacheStore): Promise<void> {
  const db = await openDb();
  if (!db) throw new Error('IndexedDB unavailable');
  await ensureMetadata();
  const metadata = await readMetadata();
  const category = categoryForStore(store);
  const storeEntries = await readStoreEntries(store);
  const indexed = SEARCH_SOURCE_STORES.indexOf(store) >= 0;
  // A source's search indexes are keyed to its records, so they go with it.
  const indexEntries = indexed
    ? (await readStoreEntries(SEARCH_INDEX_STORE)).filter(entry =>
      typeof entry.key === 'string' && indexSourceStore(entry.key) === store)
    : [];
  const storeUsage = usageOf(storeEntries);
  const indexUsage = usageOf(indexEntries);
  const categoryUsage = metadata.categories[category];
  const searchUsage = metadata.categories.search;
  if (indexed) sourceClearGenerations[store] = (sourceClearGenerations[store] ?? 0) + 1;
  const tx = db.transaction(
    indexed ? [store, SEARCH_INDEX_STORE, META_STORE] : [store, META_STORE],
    'readwrite',
  );
  tx.objectStore(store).clear();
  if (indexed) {
    tx.objectStore(SEARCH_INDEX_STORE).delete(IDBKeyRange.bound(`${store}|`, `${store}|\uffff`));
  }
  for (const entry of [...storeEntries, ...indexEntries]) {
    tx.objectStore(META_STORE).delete(entry.category);
    accessTouches.delete(entry.category);
  }
  const now = Date.now();
  tx.objectStore(META_STORE).put({
    category,
    bytes: Math.max(0, categoryUsage.bytes - storeUsage.bytes),
    entries: Math.max(0, categoryUsage.entries - storeUsage.entries),
    updatedAt: now,
  } satisfies CacheMeta);
  if (indexEntries.length) {
    tx.objectStore(META_STORE).put({
      category: 'search',
      bytes: Math.max(0, searchUsage.bytes - indexUsage.bytes),
      entries: Math.max(0, searchUsage.entries - indexUsage.entries),
      updatedAt: now,
    } satisfies CacheMeta);
  }
  tx.objectStore(META_STORE).put({
    category: 'total',
    bytes: Math.max(0, metadata.total.bytes - storeUsage.bytes - indexUsage.bytes),
    entries: Math.max(0, metadata.total.entries - storeUsage.entries - indexUsage.entries),
    updatedAt: now,
  } satisfies CacheMeta);
  await transactionDone(tx);
}

function clearStore(store: CacheStore): Promise<void> {
  return enqueueMutation(() => clearStoreNow(store));
}

function playlistSourceSignature(): string {
  let source = '[]';
  try {
    source = localStorage.getItem(CONFIG.STORAGE_PREFIX + 'playlists') ?? '[]';
  } catch {
    // An unavailable localStorage produces a stable empty-source signature.
  }
  let hash = 2166136261;
  for (let i = 0; i < source.length; i++) {
    hash ^= source.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

export async function getCachedEpg(url: string): Promise<CachedEpgEntry | null> {
  const raw = await readRaw(EPG_STORE, url);
  if (!raw) return null;
  if (!isPackedEpg(raw.data)) {
    // Another format, or none: a miss, dropped with the metadata already read.
    void enqueueMutation(() => deleteCandidates([{
      store: EPG_STORE,
      key: url,
      category: 'epg',
      byteSize: raw.byteSize,
      expiresAt: raw.expiresAt,
      lastAccessedAt: raw.lastAccessedAt,
    }]));
    return null;
  }
  return {
    url,
    timestamp: cacheRecordTimestamp(raw),
    data: await unpackEpgSliced(raw.data, yieldToEventLoop, CONFIG.EPG.CACHE_DECODE_SLICE_MS),
    filter: unpackEpgFilter(raw.filter),
  };
}

export async function setCachedEpg(
  url: string,
  data: ParsedEpg,
  filter?: CachedEpgFilter | null,
  timestamp = Date.now(),
  refreshIntervalMs: number | null = CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS,
): Promise<boolean> {
  const held = heldRecord(data);
  try {
    return await putRaw(EPG_STORE, {
      url,
      timestamp,
      // The worker packs its own copy; a page fallback packs this one.
      data: held ? data : packEpg(data),
      filter: filter ? packEpgFilter(filter) : filter,
      expiresAt: refreshIntervalMs === null ? null : timestamp + refreshIntervalMs,
    }, true, held && { record: held, field: 'data', pageValue: () => packEpg(data) });
  } finally {
    held?.release();
  }
}

export async function clearCachedEpg(): Promise<void> {
  try {
    await clearStore(EPG_STORE);
  } catch (err) {
    log.warn(
      'EPG cache clear failed',
      'event=persistence.cache.clear.failed',
      'operation=clear',
      'category=epg',
      err,
    );
    throw err;
  }
}

// A failed read can race a successful refresh. Recheck under the mutation queue
// before removing both the list and the metadata that advertises it to Search.
export async function discardBrokenCatalog(key: string, failedTimestamp?: number): Promise<void> {
  await enqueueMutation(async () => {
    await ensureMetadata();
    const db = await openDb();
    if (!db) return;
    const entry = await readEntryMeta(CATALOG_STORE, key);
    if (failedTimestamp !== undefined && (!entry?.chunkCount || entry.timestamp !== failedTimestamp)) return;
    const store = db.transaction(CATALOG_STORE, 'readonly').objectStore(CATALOG_STORE);
    const [flat, parts] = await Promise.all([
      requestResult<Record<string, unknown> | undefined>(store.get(key)),
      requestResult(store.getAll(catalogChunkRange(key, IDBKeyRange))),
    ]);
    if (joinCatalogRecord(key, flat, parts)) return;
    if (!entry) {
      const tx = db.transaction(CATALOG_STORE, 'readwrite');
      tx.objectStore(CATALOG_STORE).delete(key);
      tx.objectStore(CATALOG_STORE).delete(catalogChunkRange(key, IDBKeyRange));
      await transactionDone(tx);
      return;
    }
    await deleteCandidates([{
      store: CATALOG_STORE, key, category: 'catalog', byteSize: entry.byteSize,
      expiresAt: entry.expiresAt, lastAccessedAt: entry.lastAccessedAt,
    }]);
  });
}

// An older app evicts a list by its string key and entry alone, leaving the
// chunks a newer app wrote. Only intact accounting proves the entry is gone:
// without its index, a rebuild is due and adopts the chunks instead.
function orphanedCatalogChunks(
  hasFlat: boolean,
  chunks: unknown[],
  hasEntry: boolean,
  index: unknown,
): number | null {
  if (hasFlat || hasEntry
    || (index as { version?: unknown } | undefined)?.version !== ENTRY_META_VERSION) return null;
  const head = chunks[0] as Record<string, unknown> | undefined;
  return head && Array.isArray(head.key) && head.key[1] === -1 && typeof head.timestamp === 'number'
    ? head.timestamp : null;
}

// A failed check keeps the list readable, as a read without one would.
async function orphanedCatalogRead(key: string, hasFlat: boolean, chunks: unknown[]): Promise<number | null> {
  if (hasFlat) return null;
  try {
    const db = await openDb();
    if (!db) return null;
    const metadata = db.transaction(META_STORE, 'readonly').objectStore(META_STORE);
    const [entries, legacy, index] = await Promise.all([
      requestResult(metadata.count(entryMetaId(CATALOG_STORE, key))),
      requestResult(metadata.count(entryMetaId(CATALOG_STORE, [key, -1]))),
      requestResult<unknown>(metadata.get(ENTRY_META_INDEX_KEY)),
    ]);
    return orphanedCatalogChunks(false, chunks, entries + legacy > 0, index);
  } catch (error) {
    log.warn(
      'Catalog metadata read failed',
      'event=xtream.cache.read.failed',
      'operation=read',
      'category=catalog',
      'reason=metadata',
      error,
    );
    return null;
  }
}

// Rechecked in the deleting transaction, so a refresh that has since written
// the list and its entry keeps them. Only keys and one head are read there.
function discardOrphanedCatalogChunks(key: string, timestamp: number): Promise<void> {
  return enqueueMutation(async () => {
    try {
      const db = await openDb();
      if (!db) return;
      const tx = db.transaction([CATALOG_STORE, META_STORE], 'readwrite');
      const records = tx.objectStore(CATALOG_STORE);
      const metadata = tx.objectStore(META_STORE);
      const flat = records.count(key);
      const head = records.getAll(catalogChunkRange(key, IDBKeyRange), 1);
      const entry = metadata.count(entryMetaId(CATALOG_STORE, key));
      const legacy = metadata.count(entryMetaId(CATALOG_STORE, [key, -1]));
      const index = metadata.get(ENTRY_META_INDEX_KEY);
      // Requests settle in order, so the others are done when the last one is.
      index.onsuccess = () => {
        if (orphanedCatalogChunks(
          flat.result > 0, head.result, entry.result + legacy.result > 0, index.result,
        ) === timestamp) {
          records.delete(catalogChunkRange(key, IDBKeyRange));
        }
      };
      await transactionDone(tx);
    } catch (error) {
      log.warn(
        'Cache eviction failed',
        'event=persistence.cache.eviction.failed',
        'operation=evict',
        'category=catalog',
        error,
      );
    }
  });
}

async function readCatalogMetadata(key: string, checkChunks = false): Promise<CacheEntryMeta | null> {
  try {
    await ensureMetadata();
    if (!checkChunks) return await readEntryMeta(CATALOG_STORE, key);
    const db = await openDb();
    if (!db) return null;
    // One snapshot, so a refresh cannot commit between the entry and its count.
    const tx = db.transaction([META_STORE, CATALOG_STORE], 'readonly');
    const [raw, count] = await Promise.all([
      requestResult<unknown>(tx.objectStore(META_STORE).get(entryMetaId(CATALOG_STORE, key))),
      requestResult(tx.objectStore(CATALOG_STORE).count(catalogChunkRange(key, IDBKeyRange))),
    ]);
    const meta = entryMetaOf(raw);
    if (meta?.chunkCount !== undefined && count !== meta.chunkCount + 1) {
      // The cleanup rechecks under the write queue; this read answers now.
      void discardBrokenCatalog(key, meta.timestamp).catch((error: unknown) => {
        log.warn(
          'Cache eviction failed',
          'event=persistence.cache.eviction.failed',
          'operation=evict',
          'category=catalog',
          error,
        );
      });
      return null;
    }
    return meta;
  } catch (error) {
    log.warn(
      'Catalog metadata read failed',
      'event=xtream.cache.read.failed',
      'operation=read',
      'category=catalog',
      'reason=metadata',
      error,
    );
    return null;
  }
}

export async function getCachedCatalog<T = unknown>(
  key: string,
): Promise<CachedCatalogEntry<T> | null> {
  const raw = await readRaw(CATALOG_STORE, key);
  if (!raw) return null;
  const timestamp = cacheRecordTimestamp(raw);
  const metadata = await readCatalogMetadata(key);
  const state = (metadata?.timestamp === timestamp ? catalogListState(metadata.state) : undefined)
    ?? catalogListState(raw.state);
  rememberRecord(raw.data, { store: CATALOG_STORE, key, timestamp });
  return {
    key,
    timestamp,
    data: raw.data as T,
    ...(state ? { state } : {}),
  };
}

export async function getCachedCatalogMetadata(key: string): Promise<CachedCatalogMetadata | null> {
  const metadata = await readCatalogMetadata(key, true);
  if (!metadata) return null;
  if (metadata.timestamp === undefined) {
    const cached = await getCachedCatalog(key);
    return cached ? { timestamp: cached.timestamp, ...(cached.state ? { state: cached.state } : {}) } : null;
  }
  // The worker reads the record by reference, so this read is its use.
  void touchEntry(CATALOG_STORE, key, metadata.timestamp, null);
  const state = catalogListState(metadata.state);
  return { timestamp: metadata.timestamp, ...(state ? { state } : {}) };
}

function catalogListState(value: unknown): CatalogListState | undefined {
  const state = value as Partial<CatalogListState> | null | undefined;
  if (typeof state?.complete !== 'boolean'
    || typeof state.refreshAfter !== 'number' || !Number.isFinite(state.refreshAfter)) return undefined;
  return {
    complete: state.complete,
    refreshAfter: state.refreshAfter,
    ...(typeof state.freshSince === 'number' && Number.isFinite(state.freshSince)
      ? { freshSince: state.freshSince } : {}),
  };
}

// `refused`: the worker's held list a refused write leaves, before it is let go.
export async function setCachedCatalog(
  key: string,
  data: unknown,
  ttlMs: number | null = CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
  state?: CatalogListState,
  refused?: (held: HeldRecord, timestamp: number) => Promise<void>,
): Promise<number | null> {
  if (isSpentStandIn(data)) return null;
  const timestamp = Date.now();
  const held = heldRecord(data);
  let stored = false;
  try {
    stored = await putRaw(CATALOG_STORE, {
      key,
      timestamp,
      data,
      ...(state ? { state } : {}),
      expiresAt: ttlMs === null ? null : timestamp + ttlMs,
    }, true, held && { record: held, field: 'data' });
    if (!stored && held && refused) await refused(held, timestamp);
  } finally {
    held?.release();
  }
  if (!stored) return null;
  rememberRecord(data, { store: CATALOG_STORE, key, timestamp });
  return timestamp;
}

export function setCachedCatalogState(
  key: string,
  sourceTimestamp: number,
  state: CatalogListState,
  ttlMs: number | null = CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
): Promise<boolean> {
  const generation = catalogGeneration;
  return enqueueMutation(async () => {
    await ensureMetadata();
    if (generation !== catalogGeneration) return false;
    const db = await openDb();
    if (!db) return false;
    try {
      const now = Date.now();
      const tx = db.transaction(META_STORE, 'readwrite');
      const metadata = tx.objectStore(META_STORE);
      const request = metadata.get(entryMetaId(CATALOG_STORE, key));
      let accepted = false;
      request.onsuccess = () => {
        const source: unknown = request.result;
        if (generation !== catalogGeneration || !isCacheEntryMeta(source)
          || (source.timestamp ?? source.chunkTimestamp) !== sourceTimestamp) return;
        metadata.put({
          ...source,
          state,
          expiresAt: ttlMs === null ? null : now + ttlMs,
          lastAccessedAt: now,
        } satisfies CacheEntryMeta);
        accepted = true;
      };
      await transactionDone(tx);
      return accepted;
    } catch (error) {
      log.warn(
        'Catalog cache write failed',
        'event=xtream.cache.write.failed',
        'operation=write',
        'category=catalog',
        error,
      );
      return false;
    }
  });
}

let catalogGeneration = 0;

// Bumped on every clear so an in-flight background refresh can tell its
// response predates the clear and must not repopulate the store.
export function catalogCacheGeneration(): number {
  return catalogGeneration;
}

export function clearCachedCatalog(): Promise<void> {
  catalogGeneration++;
  return clearStore(CATALOG_STORE);
}

export async function getCachedStreamMime(routeKey: string): Promise<string | null> {
  if (!routeKey) return null;
  try {
    const raw = await readRaw(STREAM_MIME_STORE, routeKey);
    if (!raw) return null;
    if (raw.expiresAt !== null && raw.expiresAt <= Date.now()) {
      await removeExpiredRecord(STREAM_MIME_STORE, routeKey);
      return null;
    }
    const data = raw.data as Partial<StreamMimeEntry> | undefined;
    return data && typeof data.mime === 'string' ? data.mime : null;
  } catch (err) {
    log.warn(
      'Stream MIME cache read failed',
      'event=persistence.cache.read.failed',
      'operation=read',
      'category=catalog',
      err,
    );
    return null;
  }
}

export async function setCachedStreamMime(routeKey: string, mime: string): Promise<void> {
  if (!routeKey || !mime) return;
  const timestamp = Date.now();
  await putRaw(STREAM_MIME_STORE, {
    key: routeKey,
    timestamp,
    data: { mime, updatedAt: timestamp } satisfies StreamMimeEntry,
    expiresAt: timestamp + CONFIG.PLAYER.STREAM_MIME_CACHE_TTL,
  });
}

export function clearCachedStreamMimes(): Promise<void> {
  return clearStore(STREAM_MIME_STORE);
}

export async function getCachedSubtitle(key: string): Promise<string | null> {
  const raw = await readRaw(SUBTITLE_STORE, key);
  if (raw && raw.expiresAt !== null && raw.expiresAt <= Date.now()) {
    await removeExpiredRecord(SUBTITLE_STORE, key);
    return null;
  }
  return raw && typeof raw.text === 'string' ? raw.text : null;
}

export async function setCachedSubtitle(key: string, text: string): Promise<void> {
  const timestamp = Date.now();
  await putRaw(SUBTITLE_STORE, {
    key,
    timestamp,
    text,
    expiresAt: timestamp + SUBTITLE_TTL_MS,
  });
}

export async function getCachedLlmResult(key: string): Promise<unknown> {
  const raw = await readRaw(LLM_STORE, key);
  if (raw && raw.expiresAt !== null && raw.expiresAt <= Date.now()) {
    await removeExpiredRecord(LLM_STORE, key);
    return undefined;
  }
  return raw ? raw.value : undefined;
}

export async function setCachedLlmResult(key: string, value: unknown): Promise<void> {
  const timestamp = Date.now();
  await putRaw(LLM_STORE, {
    key,
    timestamp,
    value,
    expiresAt: timestamp + LLM_TTL_MS,
  });
}

export async function getCachedChannelHealth<T>(): Promise<Record<string, T>> {
  try {
    await mutationChain;
    const db = await openDb();
    if (!db) return {};
    const tx = db.transaction(CHANNEL_HEALTH_STORE, 'readonly');
    const raw = await requestResult(
      tx.objectStore(CHANNEL_HEALTH_STORE).getAll(),
    ) as Record<string, unknown>[];
    const records: Record<string, T> = {};
    for (const item of raw) {
      const key = item.key;
      if (typeof key === 'string' && item.data !== undefined) records[key] = item.data as T;
    }
    return records;
  } catch (err) {
    log.warn(
      'Channel health cache read failed',
      'event=persistence.cache.read.failed',
      'operation=read',
      'category=health',
      err,
    );
    return {};
  }
}

export async function setCachedChannelHealth<T>(records: Record<string, T>): Promise<void> {
  await Promise.all(Object.keys(records).map(key => putRaw(CHANNEL_HEALTH_STORE, {
    key,
    data: records[key],
    timestamp: Date.now(),
    expiresAt: null,
  })));
}

export async function clearCachedChannelHealth(): Promise<void> {
  await clearStore(CHANNEL_HEALTH_STORE);
}

export interface CachedPlaylist {
  epgSources: EpgSource[];
  timestamp: number;
  sourceIds?: string[];
  channelCount: number;
  /**
   * Reads the channels a chunk at a time, each in its own task, handing each
   * to `onChunk`; one returning false stops the read. Null when it stopped,
   * or a chunk is missing or from another write.
   */
  readChannels(onChunk?: (chunk: Channel[]) => boolean | void): Promise<Channel[] | null>;
}

export async function openCachedPlaylist(
  refreshIntervalMs: number | null = CONFIG.DEFAULT_PLAYLIST_REFRESH_INTERVAL_MS,
): Promise<CachedPlaylist | null> {
  const generation = playlistGeneration;
  const raw = await readRaw(PLAYLIST_STORE, PLAYLIST_CACHE_KEY);
  if (!raw) return null;
  const payload = raw.data as CachedPlaylistPayload | undefined;
  const timestamp = cacheRecordTimestamp(raw);
  if (
    payload?.sourceSignature !== playlistSourceSignature()
    || (refreshIntervalMs !== null && Date.now() - timestamp >= refreshIntervalMs)
  ) {
    return null;
  }
  const ref: CacheRecordRef = { store: PLAYLIST_STORE, key: PLAYLIST_CACHE_KEY, timestamp };
  const info = playlistChunkInfo(payload);
  if (!info?.channelCount) return null;
  const head = {
    epgSources: payload.epgSources ?? [],
    timestamp,
    sourceIds: payload.sourceIds,
  };
  return {
    ...head,
    channelCount: info.channelCount,
    readChannels: async (onChunk) => {
      const channels: Channel[] = [];
      let next = readPlaylistChunk(0, raw.timestamp);
      for (let index = 0; index < info.chunkCount; index++) {
        const chunk = await next;
        // The next read runs while this chunk is handed over.
        if (index + 1 < info.chunkCount) next = readPlaylistChunk(index + 1, raw.timestamp);
        if (!chunk) {
          logChunkMissing(generation === playlistGeneration ? 'chunk_missing' : 'cleared', index, info.chunkCount);
          return null;
        }
        for (const channel of chunk) channels.push(channel);
        if (onChunk?.(chunk) === false) return null;
      }
      if (channels.length !== info.channelCount) {
        logChunkMissing('chunk_missing', info.chunkCount, info.chunkCount);
        return null;
      }
      rememberRecord(channels, ref);
      return channels;
    },
  };
}

async function readPlaylistChunk(index: number, timestamp: unknown): Promise<Channel[] | null> {
  const db = await openDb();
  if (!db) return null;
  try {
    const tx = db.transaction(PLAYLIST_STORE, 'readonly');
    const chunk = await requestResult(
      tx.objectStore(PLAYLIST_STORE).get(playlistChunkKey(PLAYLIST_CACHE_KEY, index)),
    );
    return playlistChunkChannels(chunk, timestamp) as Channel[] | null;
  } catch {
    return null;
  }
}

// `cleared`: the cache was cleared while it was read.
function logChunkMissing(reason: 'chunk_missing' | 'cleared', index: number, chunks: number): void {
  log.warn(
    'Cached playlist chunk is missing',
    'event=playlist.cache.read.failed',
    `reason=${reason}`,
    `chunk=${String(index)}`,
    `chunks=${String(chunks)}`,
  );
}

export async function getCachedPlaylist(
  refreshIntervalMs: number | null = CONFIG.DEFAULT_PLAYLIST_REFRESH_INTERVAL_MS,
): Promise<{
  channels: Channel[];
  epgSources: EpgSource[];
  timestamp: number;
  sourceIds?: string[];
} | null> {
  const cached = await openCachedPlaylist(refreshIntervalMs);
  const channels = cached && await cached.readChannels();
  if (!cached || !channels) return null;
  return {
    channels,
    epgSources: cached.epgSources,
    timestamp: cached.timestamp,
    sourceIds: cached.sourceIds,
  };
}

export async function setCachedPlaylist(
  channels: Channel[],
  epgSources: EpgSource[] = [],
  timestamp = Date.now(),
  refreshIntervalMs: number | null = CONFIG.DEFAULT_PLAYLIST_REFRESH_INTERVAL_MS,
): Promise<boolean> {
  return setCachedPlaylistWithSignature(
    channels,
    epgSources,
    timestamp,
    playlistSourceSignature(),
    refreshIntervalMs,
  );
}

function setCachedPlaylistWithSignature(
  channels: Channel[],
  epgSources: EpgSource[],
  timestamp: number,
  sourceSignature: string,
  refreshIntervalMs: number | null,
  sourceIds?: string[],
): Promise<boolean> {
  const held = heldRecord(channels);
  if (!channels.length) {
    held?.release();
    return Promise.resolve(false);
  }
  return putRaw(PLAYLIST_STORE, {
    key: PLAYLIST_CACHE_KEY,
    timestamp,
    data: {
      sourceSignature,
      channels,
      epgSources,
      timestamp,
      ...(sourceIds ? { sourceIds } : {}),
    } satisfies CachedPlaylistPayload,
    expiresAt: refreshIntervalMs === null ? null : timestamp + refreshIntervalMs,
  }, true, held && { record: held, field: 'data.channels' }).then(async (stored) => {
    held?.release();
    if (stored) {
      rememberRecord(channels, { store: PLAYLIST_STORE, key: PLAYLIST_CACHE_KEY, timestamp });
      // Off the save's path, and once a launch: only an upgrade leaves any.
      if (!stalePlaylistsChecked) {
        stalePlaylistsChecked = true;
        void evictStalePlaylists();
      }
    }
    return stored;
  }, (error: unknown) => {
    held?.release();
    throw error;
  });
}

let stalePlaylistsChecked = false;

// Playlists cached under an older PLAYLIST_CACHE_KEY, and their chunks, are
// never read again once a current one is written; only quota pressure would
// otherwise remove them.
function evictStalePlaylists(): Promise<void> {
  return enqueueMutation(async () => {
    const db = await openDb();
    if (!db) return;
    try {
      const tx = db.transaction(PLAYLIST_STORE, 'readonly');
      const keys = await requestResult(tx.objectStore(PLAYLIST_STORE).getAllKeys());
      const heads = new Set<string>();
      for (const key of keys) {
        if (typeof key !== 'string') continue;
        const head = isPlaylistChunkKey(key) ? key.slice(0, key.indexOf('#')) : key;
        if (head !== PLAYLIST_CACHE_KEY) heads.add(head);
      }
      if (!heads.size) return;
      const tracked = (await collectCandidates())
        .filter(item => item.store === PLAYLIST_STORE && heads.has(String(item.key)));
      await deleteCandidates(tracked);
      const untracked: string[] = [];
      heads.forEach((key) => {
        if (!tracked.some(item => item.key === key)) untracked.push(key);
      });
      if (!untracked.length) return;
      const write = db.transaction(PLAYLIST_STORE, 'readwrite');
      const store = write.objectStore(PLAYLIST_STORE);
      for (const key of untracked) {
        const [lower, upper] = playlistChunkRange(key);
        store.delete(key);
        store.delete(IDBKeyRange.bound(lower, upper));
      }
      await transactionDone(write);
    } catch (err) {
      log.warn('Stale playlist cache eviction failed', 'event=persistence.cache.eviction.failed',
        'operation=evict', 'category=playlist', err);
    }
  });
}

export async function clearCachedPlaylist(): Promise<void> {
  discardScheduledPlaylist('cache_clear');
  playlistGeneration++;
  try {
    await clearStore(PLAYLIST_STORE);
  } catch (err) {
    log.warn(
      'Playlist cache clear failed',
      'event=persistence.cache.clear.failed',
      'operation=clear',
      'category=playlist',
      err,
    );
    throw err;
  }
  try {
    localStorage.removeItem(CONFIG.STORAGE_PREFIX + 'cached_playlist');
  } catch {
    // IndexedDB remains authoritative when Web Storage is unavailable.
  }
}

export async function clearAllCachedData(): Promise<void> {
  discardScheduledPlaylist('cache_clear');
  stalePlaylistsChecked = false;
  playlistGeneration++;
  catalogGeneration++;
  clearGeneration++;
  return enqueueMutation(async () => {
    try {
      localStorage.removeItem(CONFIG.STORAGE_PREFIX + 'cached_playlist');
    } catch {
      // Continue clearing IndexedDB when Web Storage is unavailable.
    }
    const db = await openDb();
    if (!db) throw new Error('IndexedDB unavailable');
    try {
      const tx = db.transaction([...CACHE_STORES, META_STORE], 'readwrite');
      for (const store of CACHE_STORES) tx.objectStore(store).clear();
      tx.objectStore(META_STORE).clear();
      await transactionDone(tx);
      metadataPromise = null;
      accessTouches.clear();
      storageEstimateCache = null;
      prefixedQuotaSilent = false;
      log.info(
        'Cache clear completed',
        'event=persistence.cache.clear.completed',
        'operation=clear',
        'scope=all',
      );
    } catch (err) {
      log.warn(
        'Cache clear failed',
        'event=persistence.cache.clear.failed',
        'operation=clear',
        'scope=all',
        err,
      );
      throw err;
    }
  });
}

export interface SearchIndexReservation {
  generation: number;
  sourceGeneration: number;
  fields: CacheFields;
  /** Older or expired index records removed to make way. */
  evicted: number;
}

// A search index is the lowest-priority cache entry: it replaces older indexes
// of its source and expired indexes, never evicts anything else, and is not
// stored when it would take more than its share of the room left.
export function reserveSearchIndex(
  candidate: SearchIndexCandidate,
): Promise<SearchIndexReservation | null> {
  const generation = clearGeneration;
  return enqueueMutation(async () => {
    if (generation !== clearGeneration || !candidate.prefix
        || candidate.key.indexOf(candidate.prefix) !== 0) {
      return null;
    }
    const db = await openDb();
    if (!db) return null;
    await ensureMetadata();
    const store = indexSourceStore(candidate.prefix);
    const sourceGeneration = sourceClearGenerations[store] ?? 0;
    if (SEARCH_SOURCE_STORES.indexOf(store as CacheStore) >= 0) {
      // An index built from a record that was cleared or replaced meanwhile
      // would be orphaned on arrival.
      const source = await readEntryMeta(
        store as CacheStore,
        candidate.prefix.slice(store.length + 1, -1),
      );
      const version = candidate.key.slice(candidate.prefix.length).split('|')[0];
      if (!source || (source.timestamp !== undefined && String(source.timestamp) !== version)) {
        log.info(
          'Search index not stored',
          'event=search.index.persist.skipped',
          'reason=source_changed',
          `bytes=${String(candidate.bytes)}`,
        );
        return null;
      }
    }
    const now = Date.now();
    const replaced = (await collectCandidates()).filter(item =>
      item.store === SEARCH_INDEX_STORE && (
        (typeof item.key === 'string' && item.key.indexOf(candidate.prefix) === 0)
        || (item.expiresAt !== null && item.expiresAt <= now)
      ));
    await deleteCandidates(replaced);
    try {
      // Also drops an index written without accounting, e.g. across a clear.
      const tx = db.transaction(SEARCH_INDEX_STORE, 'readwrite');
      tx.objectStore(SEARCH_INDEX_STORE)
        .delete(IDBKeyRange.bound(candidate.prefix, `${candidate.prefix}\uffff`));
      await transactionDone(tx);
    } catch (err) {
      log.warn(
        'Search index cleanup failed',
        'event=search.index.persist.skipped',
        'reason=cleanup_failed',
        `evicted=${String(replaced.length)}`,
        err,
      );
      return null;
    }
    const metadata = await readMetadata();
    const estimate = await cachedStorageEstimate();
    const budgetBytes = cacheBudget(estimate, metadata);
    // Without a quota, only the engine's quota error limits the index.
    let room = budgetBytes === null ? Infinity : budgetBytes - metadata.total.bytes;
    if (estimate.quota !== null && estimate.usage !== null) {
      room = Math.min(room, Math.floor(estimate.quota * 0.8) - estimate.usage);
    }
    if (candidate.bytes <= 0 || candidate.bytes > room * CONFIG.SEARCH.INDEX_BUDGET_SHARE) {
      log.info(
        'Search index not stored',
        'event=search.index.persist.skipped',
        'reason=budget',
        `bytes=${String(candidate.bytes)}`,
        `roomBytes=${String(Math.max(0, room))}`,
        `evicted=${String(replaced.length)}`,
      );
      return null;
    }
    const fields: CacheFields = {
      cacheCategory: 'search',
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
      expiresAt: now + ttlFor('search'),
      byteSize: candidate.bytes,
    };
    const usage = metadata.categories.search;
    try {
      const tx = db.transaction(META_STORE, 'readwrite');
      const metaStore = tx.objectStore(META_STORE);
      metaStore.put(entryMeta(SEARCH_INDEX_STORE, candidate.key, { ...fields }));
      metaStore.put({
        category: 'search',
        bytes: usage.bytes + candidate.bytes,
        entries: usage.entries + 1,
        updatedAt: now,
      } satisfies CacheMeta);
      metaStore.put({
        category: 'total',
        bytes: metadata.total.bytes + candidate.bytes,
        entries: metadata.total.entries + 1,
        updatedAt: now,
      } satisfies CacheMeta);
      await transactionDone(tx);
    } catch (err) {
      log.warn(
        'Search index reservation failed',
        'event=search.index.persist.skipped',
        'reason=reservation_failed',
        `evicted=${String(replaced.length)}`,
        err,
      );
      return null;
    }
    return { generation, sourceGeneration, fields, evicted: replaced.length };
  });
}

// Settles a reservation once the app worker's write finished: a failed write
// gives the room back, and a write that raced a cache clear is removed.
export function settleSearchIndex(
  key: string,
  reservation: SearchIndexReservation,
  written: boolean,
): Promise<void> {
  return enqueueMutation(async () => {
    const cleared = reservation.generation !== clearGeneration
      || reservation.sourceGeneration !== (sourceClearGenerations[indexSourceStore(key)] ?? 0);
    if (written && !cleared) return;
    const db = await openDb();
    if (!db) return;
    const meta = cleared ? null : await readEntryMeta(SEARCH_INDEX_STORE, key);
    if (meta) {
      await deleteCandidates([{
        store: SEARCH_INDEX_STORE,
        key,
        category: 'search',
        byteSize: meta.byteSize,
        expiresAt: meta.expiresAt,
        lastAccessedAt: meta.lastAccessedAt,
      }]);
      return;
    }
    try {
      const tx = db.transaction(SEARCH_INDEX_STORE, 'readwrite');
      tx.objectStore(SEARCH_INDEX_STORE).delete(key);
      await transactionDone(tx);
    } catch {
      // A later reservation for the same source drops it.
    }
  });
}
