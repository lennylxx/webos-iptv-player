import { epgRange, putEpg, readEpg } from './epg-chunks';
import { CONFIG } from '../config';
import { PageBlockCache } from './paged-data-source';
import {
  catalogChunkMeta, catalogChunkRange, catalogListBytes, joinCatalogRecord, putCatalogRecord,
  categoryKey, chunkableCatalogKey, chunkCatalog, movieCatalogKey, storedCatalogChunkBytes, wholeCatalogKey,
} from './catalog-chunks';
import { catalogGenres } from '../utils/catalog-genres';
import { catchupStringSharer } from '../utils/catchup-strings';
import { channelRows, LIVE_BLOCK_SIZE, packChannels, plainChannel } from './live-channel-block';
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
  CACHE_FORMAT,
  cacheEntryMetaId,
  cacheRecordTimestamp,
  indexBelongsTo,
  PLAYLIST_CACHE_KEY,
} from './idb-schema';
import { JSON_NULL_BYTES, serializedBytes } from '../utils/serialized-bytes';
import { cachedChannelMatches, sameCachedValue } from './cache-equality';
import { yieldToEventLoop } from '../utils/yield';
import {
  type EpgFilterLists,
  isPackedEpgRecord,
  packEpg,
  packEpgFilter,
  packedEpgMatches,
  type PackedEpgFilter,
  unpackEpgFilter,
  unpackEpgSliced,
} from './epg-cache-codec';
import {
  chunkedPlaylistWrites,
  isPlaylistChunkKey,
  playlistChannelsBytes,
  playlistChunkChannels,
  playlistChunkInfo,
  playlistChunkKey,
  playlistChunkRange,
} from './playlist-chunks';

const log = createLogger('CacheStorage');
const CACHE_CATEGORIES = ['playlist', 'epg', 'catalog', 'subtitle', 'health', 'search', 'ai'] as const;
const MAX_BUDGET_BYTES = 1024 * 1024 * 1024;
export const STANDARD_QUOTA_SHARE = 0.7;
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
  /** A refresh after `timestamp` found the record unchanged and kept it. */
  refreshedAt?: number;
  format?: number;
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
  /** The record's version: when its content was written. */
  timestamp: number;
  /** When a refresh last confirmed the content; `timestamp` when none has. */
  refreshedAt?: number;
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
  // Older v6 writers only recorded archive IDs, even on catalog direct routes.
  liveIds?: boolean;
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
type CacheWrite = Record<string, unknown> & { timestamp: number; expiresAt: number | null };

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

let metadataPromise: Promise<boolean> | null = null;
let mutationChain: Promise<void> = Promise.resolve();
const accessTouches = new Map<string, { timestamp: number; accessedAt: number }>();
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
  ).then((outcome) => {
    if (outcome) {
      for (const listener of playlistWriteListeners) listener();
      log.info(
        'Playlist cache write completed',
        'event=playlist.cache.write.completed',
        `outcome=${outcome}`,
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
  // A worker-held copy pins the parser until the write finishes. Only
  // defer the page's own large clone past worker idle termination.
  const delay = heldRecord(channels) ? 0 : CONFIG.PLAYLIST_CACHE_WRITE_DELAY_MS;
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
    `delayMs=${String(delay)}`,
  );
  if (typeof requestAnimationFrame === 'function') {
    playlistFrame = requestAnimationFrame(() => {
      playlistFrame = requestAnimationFrame(() => {
        playlistFrame = null;
        playlistTimer = setTimeout(persistScheduledPlaylist, delay);
      });
    });
  } else {
    playlistTimer = setTimeout(persistScheduledPlaylist, delay);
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
): CacheEntryMeta {
  const state = store === CATALOG_STORE ? catalogListState(record.state) : undefined;
  const meta: CacheEntryMeta = {
    category: entryMetaId(store, key),
    cacheCategory: categoryForStore(store),
    store,
    key,
    byteSize: record.byteSize,
    expiresAt: record.expiresAt,
    lastAccessedAt: record.lastAccessedAt,
    timestamp: cacheRecordTimestamp(record),
    ...(store === CATALOG_STORE ? { format: CACHE_FORMAT.catalog } : {}),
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

function isStoredRecord(store: CacheStore, raw: Record<string, unknown>): raw is StoredRecord {
  return (store !== CATALOG_STORE || raw.format === CACHE_FORMAT.catalog)
    && raw.cacheCategory === categoryForStore(store)
    && typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp)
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

function recordBytes(store: CacheStore, record: StoredRecord): number {
  if (store === PLAYLIST_STORE) {
    const payload = record.data as CachedPlaylistPayload;
    if (Array.isArray(payload.channels)) {
      return serializedBytes(withHeldValue(record, 'data.channels', null)) - JSON_NULL_BYTES
        + playlistChannelsBytes(payload.channels);
    }
  }
  if (store === CATALOG_STORE && typeof record.key === 'string' && chunkCatalog(record.key, record.data)) {
    return serializedBytes({ ...record, data: null }) - JSON_NULL_BYTES
      + catalogListBytes(record.data, movieCatalogKey(record.key));
  }
  return serializedBytes(record);
}

function recordForWrite(
  store: CacheStore,
  raw: CacheWrite,
  held: { field: string; bytes: number } | null = null,
): StoredRecord {
  const normalized: StoredRecord = {
    ...raw,
    cacheCategory: categoryForStore(store),
    createdAt: raw.timestamp,
    updatedAt: raw.timestamp,
    lastAccessedAt: raw.timestamp,
    byteSize: 0,
  };
  if (store === CATALOG_STORE && categoryKey(raw.key) && chunkCatalog(raw.key, raw.data)) {
    normalized.genres = catalogGenres(raw.data);
  }
  // The worker already measured a held value; walking it here would stall.
  normalized.byteSize = held
    ? serializedBytes(withHeldValue(normalized, held.field, null)) - JSON_NULL_BYTES + held.bytes
    : recordBytes(store, normalized);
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
    if (SEARCH_SOURCE_STORES.includes(store) && !await ensureMetadata()) return null;
    if (store === EPG_STORE && typeof key === 'string') {
      const tx = db.transaction(store, 'readonly');
      const guide = readEpg(tx.objectStore(store), key, IDBKeyRange);
      await transactionDone(tx);
      raw = guide.finish();
      if (!raw && guide.head.result) discardInvalidRecord(store, key);
    } else if (store === CATALOG_STORE && categoryKey(key)) {
      const records = db.transaction(CATALOG_STORE, 'readonly').objectStore(CATALOG_STORE);
      const flat = await requestResult<Record<string, unknown> | undefined>(records.get(key));
      if (flat) {
        raw = joinCatalogRecord(key, flat, []);
      } else {
        // A cold miss or a small flat hit never needs a range scan.
        if (!(await readEntryMeta(store, key))?.chunkCount) return null;
        const chunks = db.transaction(CATALOG_STORE, 'readonly').objectStore(CATALOG_STORE);
        raw = joinCatalogRecord(key, undefined, await requestResult(chunks.getAll(catalogChunkRange(key, IDBKeyRange))));
      }
      if (!raw) {
        await discardBrokenCatalog(key);
        throw new Error('Invalid category cache record');
      }
    } else if (store === CATALOG_STORE && wholeCatalogKey(key)) {
      const records = db.transaction(CATALOG_STORE, 'readonly').objectStore(CATALOG_STORE);
      const [record, chunks] = await Promise.all([
        requestResult<Record<string, unknown> | undefined>(records.get(key)),
        requestResult(records.getAll(catalogChunkRange(key, IDBKeyRange))),
      ]);
      raw = joinCatalogRecord(key, record, chunks);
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
    if (!isStoredRecord(store, raw)) {
      discardInvalidRecord(store, key);
      return null;
    }
    if (!SEARCH_SOURCE_STORES.includes(store) && raw.expiresAt !== null && raw.expiresAt <= Date.now()) {
      await removeUnusableRecord(store, key);
      return null;
    }
    touchEntry(store, key, cacheRecordTimestamp(raw));
    return raw;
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

function touchEntry(
  store: CacheStore,
  key: IDBValidKey,
  timestamp: number,
): void {
  const id = entryMetaId(store, key);
  const now = Date.now();
  const lastTouch = accessTouches.get(id);
  if (lastTouch?.timestamp === timestamp && now - lastTouch.accessedAt < ACCESS_TOUCH_INTERVAL_MS) return;
  accessTouches.set(id, { timestamp, accessedAt: now });
}

function lastUse(entry: CacheEntryMeta): number {
  const touch = accessTouches.get(entry.category);
  return touch && touch.timestamp === entry.timestamp
    ? Math.max(entry.lastAccessedAt, touch.accessedAt) : entry.lastAccessedAt;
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

function restoreRenewal(entry: CacheEntryMeta, old: CacheEntryMeta | null): void {
  if (!old || old.store !== entry.store || old.key !== entry.key || old.timestamp !== entry.timestamp
    || !Number.isFinite(old.lastAccessedAt) || (old.expiresAt !== null && !Number.isFinite(old.expiresAt))) return;
  if (entry.store === CATALOG_STORE) {
    const state = catalogListState(old.state);
    if (!state) return;
    entry.state = state;
  } else {
    if (!Number.isFinite(old.refreshedAt)) return;
    entry.refreshedAt = old.refreshedAt;
  }
  entry.expiresAt = old.expiresAt;
  entry.lastAccessedAt = Math.max(entry.lastAccessedAt, old.lastAccessedAt);
}

async function rebuildMetadata(db: IDBDatabase): Promise<void> {
  const categories = emptyUsage();
  const entries: CacheEntryMeta[] = [];
  // A list's chunks count toward its head entry, not as entries of their own.
  const chunkBytes = new Map<string, number>();
  // Search indexes are disposable and too large to re-measure here, so a
  // rebuild drops them instead.
  const scanned = CACHE_STORES.filter(store => store !== SEARCH_INDEX_STORE);
  await Promise.all(scanned.map(async storeName => {
    const tx = db.transaction(storeName, SEARCH_SOURCE_STORES.includes(storeName) ? 'readwrite' : 'readonly');
    const category = categoryForStore(storeName);
    const req = tx.objectStore(storeName).openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const key = cursor.primaryKey;
      if (storeName === EPG_STORE && Array.isArray(key)) {
        const id = entryMetaId(storeName, key[0]);
        if (Array.isArray(cursor.value.blocks)) {
          chunkBytes.set(id, (chunkBytes.get(id) ?? 0) + serializedBytes(cursor.value.blocks));
        } else cursor.delete();
        cursor.continue();
        return;
      }
      // Without a format table, check each source rather than clearing valid restored data.
      if ((storeName === CATALOG_STORE && cursor.value.format !== CACHE_FORMAT.catalog)
        || (storeName === EPG_STORE && !isPackedEpgRecord(cursor.value))
        || (storeName === PLAYLIST_STORE && key !== PLAYLIST_CACHE_KEY
          && !(typeof key === 'string' && key.startsWith(`${PLAYLIST_CACHE_KEY}#`)))) {
        cursor.delete();
      } else if ((storeName === PLAYLIST_STORE && isPlaylistChunkKey(key))
        || (storeName === CATALOG_STORE && Array.isArray(key) && key[1] !== -1)) {
        const head = Array.isArray(key) ? String(key[0]) : String(key).split('#')[0];
        const id = entryMetaId(storeName, head);
        const bytes = storeName === CATALOG_STORE
          ? storedCatalogChunkBytes(cursor.value) : serializedBytes(cursor.value.channels);
        chunkBytes.set(id, (chunkBytes.get(id) ?? 0) + bytes);
      } else if (isStoredRecord(storeName, cursor.value)) {
        const logicalKey = storeName === CATALOG_STORE && Array.isArray(key) ? String(key[0]) : key;
        const entry = entryMeta(storeName, logicalKey, cursor.value);
        entry.byteSize = storeName === CATALOG_STORE && Array.isArray(key)
          ? storedCatalogChunkBytes(cursor.value) : serializedBytes({ ...cursor.value, byteSize: 0 });
        if (storeName === PLAYLIST_STORE && playlistChunkInfo(cursor.value.data)) {
          const { chunkCount, channelCount, ...data } = cursor.value.data as CachedPlaylistPayload;
          entry.byteSize = serializedBytes({ ...cursor.value, data: { ...data, channels: null }, byteSize: 0 })
            - JSON_NULL_BYTES;
        }
        categories[category].bytes += entry.byteSize;
        categories[category].entries++;
        entries.push(entry);
      }
      cursor.continue();
    };
    await transactionDone(tx);
  }));
  for (const entry of entries) {
    const bytes = chunkBytes.get(entry.category) ?? 0;
    entry.byteSize += bytes;
    categories[entry.cacheCategory].bytes += bytes;
  }

  const now = Date.now();
  const total = CACHE_CATEGORIES.reduce((sum, category) => ({
    bytes: sum.bytes + categories[category].bytes,
    entries: sum.entries + categories[category].entries,
  }), { bytes: 0, entries: 0 });
  // A pristine cache needs no cleanup. Publish its format marker with the
  // first real record rather than committing a transaction full of zeroes.
  if (!entries.length && !chunkBytes.size) {
    const empty = db.transaction([META_STORE, SEARCH_INDEX_STORE], 'readonly');
    const counts = await Promise.all([META_STORE, SEARCH_INDEX_STORE].map(name =>
      requestResult(empty.objectStore(name).count())));
    if (counts.every(count => count === 0)) return;
  }
  const metaTx = db.transaction([META_STORE, SEARCH_INDEX_STORE], 'readwrite');
  metaTx.objectStore(SEARCH_INDEX_STORE).clear();
  const metaStore = metaTx.objectStore(META_STORE);
  // Unchanged sources renew only the entry, not the body.
  const prior = new Map<string, IDBRequest<unknown>>();
  for (const entry of entries) {
    if (SEARCH_SOURCE_STORES.includes(entry.store)) {
      prior.set(entry.category, metaStore.get(entry.category));
    }
  }
  const cleared = metaStore.delete(IDBKeyRange.bound(ENTRY_META_PREFIX, `${ENTRY_META_PREFIX}\uffff`));
  cleared.onsuccess = () => {
    for (const entry of entries) {
      restoreRenewal(entry, entryMetaOf(prior.get(entry.category)?.result));
      metaStore.put(entry);
    }
  };
  for (const category of CACHE_CATEGORIES) {
    metaStore.put({ category, ...categories[category], updatedAt: now } satisfies CacheMeta);
  }
  metaStore.put({ category: 'total', ...total, updatedAt: now } satisfies CacheMeta);
  metaStore.put({
    category: ENTRY_META_INDEX_KEY,
    version: ENTRY_META_VERSION,
    formats: CACHE_FORMAT,
    updatedAt: now,
  });
  await transactionDone(metaTx);
}

export async function ensureMetadata(): Promise<boolean> {
  if (metadataPromise) return metadataPromise;
  metadataPromise = (async () => {
    const db = await openDb();
    if (!db) {
      metadataPromise = null;
      return false;
    }
    try {
      const tx = db.transaction(META_STORE, 'readonly');
      const store = tx.objectStore(META_STORE);
      const [total, entryIndex] = await Promise.all([
        requestResult(store.get('total')),
        requestResult(store.get(ENTRY_META_INDEX_KEY)),
      ]);
      const index = entryIndex as { version?: number; formats?: CacheFormats } | undefined;
      const rebuild = !total || index?.version !== ENTRY_META_VERSION;
      if ((!rebuild || index?.formats) && outdatedStores(index?.formats).length) {
        await clearStores(db, null);
      }
      if (rebuild) await rebuildMetadata(db);
      return true;
    } catch (err) {
      metadataPromise = null;
      log.warn(
        'Cache accounting rebuild failed',
        'event=persistence.cache.accounting.rebuild.failed',
        'operation=rebuild',
        err,
      );
      return false;
    }
  })();
  return metadataPromise;
}

async function readMetadata(): Promise<{
  categories: Record<CacheCategory, CacheUsageEntry>;
  total: CacheUsageEntry;
}> {
  const categories = emptyUsage();
  const total = { bytes: 0, entries: 0 };
  if (!await ensureMetadata()) return { categories, total };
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
  if (raw.store === CATALOG_STORE && raw.format !== CACHE_FORMAT.catalog) return null;
  return raw;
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
  if (!await ensureMetadata()) return [];
  try {
    const tx = db.transaction(META_STORE, 'readonly');
    const records = await requestResult(tx.objectStore(META_STORE).getAll()) as unknown[];
    return records.filter(isCacheEntryMeta).map((record) => ({
      store: record.store,
      key: record.key,
      category: record.cacheCategory,
      byteSize: record.byteSize,
      expiresAt: record.expiresAt,
      lastAccessedAt: lastUse(record),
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

function deleteRecord(store: IDBObjectStore, key: IDBValidKey): void {
  store.delete(key);
  if (store.name === EPG_STORE && typeof key === 'string') {
    store.delete(epgRange(key, IDBKeyRange));
  } else if (store.name === PLAYLIST_STORE && typeof key === 'string') {
    const [lower, upper] = playlistChunkRange(key);
    store.delete(IDBKeyRange.bound(lower, upper));
  } else if (store.name === CATALOG_STORE && chunkableCatalogKey(key)) {
    store.delete(catalogChunkRange(key, IDBKeyRange));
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
      deleteRecord(tx.objectStore(candidate.store), candidate.key);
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

async function removeEntry(
  db: IDBDatabase, store: CacheStore, key: IDBValidKey, entry: CacheEntryMeta | null,
): Promise<void> {
  if (!entry) {
    const tx = db.transaction(store, 'readwrite');
    deleteRecord(tx.objectStore(store), key);
    await transactionDone(tx);
    return;
  }
  await deleteCandidates([{
    store, key, category: categoryForStore(store), byteSize: entry.byteSize,
    expiresAt: entry.expiresAt, lastAccessedAt: entry.lastAccessedAt,
  }]);
}

interface DamagedGuide { timestamp: number; data: unknown }

function discardInvalidRecord(store: CacheStore, key: IDBValidKey, damaged?: DamagedGuide): void {
  void removeUnusableRecord(store, key, damaged).catch((error: unknown) => {
    log.warn('Cache eviction failed', 'event=persistence.cache.eviction.failed',
      'operation=evict', `category=${categoryForStore(store)}`, error);
  });
}

async function removeUnusableRecord(store: CacheStore, key: IDBValidKey, damaged?: DamagedGuide): Promise<void> {
  await enqueueMutation(async () => {
    const db = await openDb();
    if (!db || !await ensureMetadata()) return;
    // A refresh queued before cleanup may already have replaced this record.
    const records = db.transaction(store, 'readonly').objectStore(store);
    if (store === EPG_STORE && typeof key === 'string') {
      const guide = readEpg(records, key, IDBKeyRange);
      await transactionDone(records.transaction);
      const current = guide.finish();
      if (current && isStoredRecord(store, current) && (!damaged
        || cacheRecordTimestamp(current) !== damaged.timestamp || !sameCachedValue(current.data, damaged.data))) return;
      if (guide.head.result) await removeEntry(db, store, key, await readEntryMeta(store, key));
      return;
    }
    const [flat, head] = await Promise.all([
      requestResult<Record<string, unknown> | undefined>(records.get(key)),
      store === CATALOG_STORE && chunkableCatalogKey(key)
        ? requestResult<Record<string, unknown> | undefined>(records.get([key, -1])) : undefined,
    ]);
    const current = flat ?? head;
    if (!current) return;
    if (isStoredRecord(store, current) && (store !== EPG_STORE || isPackedEpgRecord(current))
      && (SEARCH_SOURCE_STORES.includes(store) || current.expiresAt === null || current.expiresAt > Date.now())) return;
    await removeEntry(db, store, key, await readEntryMeta(store, key));
  });
}

async function pruneBytes(
  targetBytes: number,
  order: readonly CacheCategory[] = EVICTION_ORDER,
  keepGuide?: IDBValidKey,
): Promise<number> {
  if (targetBytes <= 0) return 0;
  const now = Date.now();
  const candidates = (await collectCandidates()).filter(item => order.includes(item.category)
    && !(item.store === EPG_STORE && item.key === keepGuide));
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

async function ensureCapacity(deltaBytes: number, keepGuide?: IDBValidKey): Promise<void> {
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
      BUDGET_EVICTION_ORDER, keepGuide,
    );
  }
}

function isQuotaError(err: unknown): boolean {
  return err instanceof DOMException && (
    err.name === 'QuotaExceededError'
    || err.name === 'NS_ERROR_DOM_QUOTA_REACHED'
  );
}

// A second record that lands in the same transaction, after the first's,
// unless a newer one is cached by then.
interface CompanionWrite {
  record: StoredRecord;
  settle: (outcome: 'written' | 'newer') => void;
  dropped?: boolean;
}

async function commitRecord(
  store: CacheStore,
  record: StoredRecord,
  previous: CacheEntryMeta | null,
  slot: HeldSlot | null = null,
  extra: CompanionWrite | null = null,
  withIndex = true,
): Promise<boolean> {
  const db = await openDb();
  if (!db) throw new Error('IndexedDB unavailable');
  const companionKey = extra?.record[cacheKeyPath(store)] as IDBValidKey | undefined;
  // Read again per attempt: a prune or a newer write may have changed it.
  const companionPrevious = extra && !extra.dropped ? await readEntryMeta(store, companionKey!) : null;
  if (extra && !extra.dropped
    && (companionPrevious?.timestamp ?? -Infinity) > cacheRecordTimestamp(extra.record)) {
    extra.dropped = true;
    extra.settle('newer');
  }
  const companion = extra && !extra.dropped ? extra : null;
  const metadata = await readMetadata();
  const category = categoryForStore(store);
  const deltaBytes = record.byteSize - (previous?.byteSize ?? 0)
    + (companion ? companion.record.byteSize - (companionPrevious?.byteSize ?? 0) : 0);
  const deltaEntries = (previous ? 0 : 1) + (companion && !companionPrevious ? 1 : 0);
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
  const marker = !metadata.total.entries
    ? [{ category: ENTRY_META_INDEX_KEY, version: ENTRY_META_VERSION, formats: CACHE_FORMAT, updatedAt: now }]
    : [];
  const chunked = isChunkedWrite(store, record, slot);
  if (slot) {
    const held = slot.record;
    let maxBytes = 0;
    if (withIndex && (store === PLAYLIST_STORE || store === EPG_STORE
      || (store === CATALOG_STORE && wholeCatalogKey(key)))) {
      const estimate = await cachedStorageEstimate();
      const budget = cacheBudget(estimate, metadata);
      let room = budget === null ? Infinity : budget - Math.max(0, metadata.total.bytes + deltaBytes);
      if (estimate.quota !== null && estimate.usage !== null) {
        room = Math.min(room, Math.floor(estimate.quota * 0.8) - estimate.usage - Math.max(0, deltaBytes));
      }
      maxBytes = Math.floor(room * CONFIG.SEARCH.INDEX_BUDGET_SHARE);
    }
    const result = await held.write({
      field: slot.field,
      ...(maxBytes > 0 ? { search: { maxBytes, now, expiresAt: now + SEARCH_INDEX_TTL_MS } } : {}),
      ...(chunked ? { chunkKeyPath: cacheKeyPath(store) } : {}),
      writes: [
        { store, value: withHeldValue(record, slot.field, null) },
        { store: META_STORE, value: { ...entryMeta(store, key, record) } },
        ...[...meta, ...marker].map(value => ({ store: META_STORE, value: { ...value } })),
        ...(companion ? [
          { store, value: companion.record },
          { store: META_STORE, value: { ...entryMeta(store, companionKey!, companion.record) } },
        ] : []),
      ],
    });
    if (result === 'written') {
      companion?.settle('written');
      return true;
    }
    if (result === 'quota_exceeded') throw new DOMException('Cache quota exceeded', 'QuotaExceededError');
    if (result === 'failed') throw new Error('Worker cache write failed');
    if (held.detached) throw new Error('Worker lost the value to cache');
    return false;
  }
  const tx = db.transaction([store, META_STORE], 'readwrite');
  try {
    const records = tx.objectStore(store);
    const accounting = tx.objectStore(META_STORE);
    if (chunked) {
      for (const write of chunkedPlaylistWrites(store, record, cacheKeyPath(store))) {
        if (write.deleteRange) records.delete(IDBKeyRange.bound(write.deleteRange[0], write.deleteRange[1]));
        if (write.value) records.put(write.value);
      }
    } else if (store === CATALOG_STORE) {
      putCatalogRecord(records, record, IDBKeyRange, wholeCatalogKey(key) || !!previous?.chunkCount);
    } else if (store === EPG_STORE) {
      putEpg(records, record, IDBKeyRange);
    } else {
      records.put(record);
    }
    const entry = entryMeta(store, key, record);
    accounting.put(store === CATALOG_STORE ? catalogChunkMeta(entry, record) : entry);
    for (const value of meta) accounting.put(value);
    for (const value of marker) accounting.put(value);
    if (companion) {
      if (store === CATALOG_STORE) putCatalogRecord(records, companion.record, IDBKeyRange);
      else records.put(companion.record);
      accounting.put(entryMeta(store, companionKey!, companion.record));
    }
  } catch (error) {
    // A synchronous clone failure leaves earlier requests queued.
    tx.abort();
    throw error;
  }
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
  companion?.settle('written');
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
  companion: CompanionWrite | null = null,
  withIndex = true,
): Promise<void> {
  if (await commitRecord(store, record, await readEntryMeta(store, key), target.held, companion, withIndex)) return;
  logHeldFallback(store, 'write', 'page');
  if (target.held) usePageValue(record, target.held);
  target.held = null;
  const measured = record.byteSize;
  record.byteSize = 0;
  record.byteSize = recordBytes(store, record);
  await ensureCapacity(record.byteSize - measured);
  await commitRecord(store, record, await readEntryMeta(store, key), null, companion);
}

// `extra.companion`: a record for the same transaction, settled once written
// or found older than the cached one. `extra.keepNewer`: a newer cached
// record stays, and the write is refused.
interface PutExtra {
  companion?: { raw: CacheWrite; settle: (outcome: 'written' | 'newer') => void };
  keepNewer?: boolean;
}

async function putRawNow(
  store: CacheStore,
  raw: CacheWrite,
  slot: HeldSlot | null = null,
  extra: PutExtra = {},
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
  if (!await ensureMetadata()) return false;
  let held = slot;
  const bytes = held ? await heldBytes(held.record) : null;
  if (held && bytes === null) {
    logHeldFallback(store, 'measure', held.record.detached ? 'skipped' : 'page');
    if (held.record.detached) return false;
    usePageValue(raw, held);
    held = null;
  }
  const previous = await readEntryMeta(store, key);
  if (extra.keepNewer && (previous?.timestamp ?? -Infinity) > raw.timestamp) return false;
  const record = recordForWrite(
    store,
    raw,
    held && bytes !== null ? { field: held.field, bytes } : null,
  );
  const companion: CompanionWrite | null = extra.companion
    ? { record: recordForWrite(store, extra.companion.raw), settle: extra.companion.settle }
    : null;
  // Room for the small companion as if new; each commit counts its copy afresh.
  const keepGuide = store === EPG_STORE ? key : undefined;
  await ensureCapacity(Math.max(0, record.byteSize - (previous?.byteSize ?? 0))
    + (companion?.record.byteSize ?? 0), keepGuide);
  const target = { held };
  try {
    await commitWithFallback(store, key, record, target, companion);
    return true;
  } catch (err) {
    if (isQuotaError(err)) {
      log.warn(
        'Cache quota exceeded; pruning before retry',
        'event=persistence.cache.quota.exceeded',
        'operation=write',
        `category=${categoryForStore(store)}`,
        `recordBytes=${record.byteSize}`,
      );
      await pruneBytes(record.byteSize + (companion?.record.byteSize ?? 0) + CLEANUP_MARGIN_BYTES,
        EVICTION_ORDER, keepGuide);
      try {
        await commitWithFallback(store, key, record, target, companion, false);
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
  raw: CacheWrite,
  held: HeldSlot | null = null,
  extra: PutExtra = {},
): Promise<boolean> {
  return enqueueMutation(() => putRawNow(store, raw, held, extra));
}

const SEARCH_SOURCE_STORES: readonly CacheStore[] = [PLAYLIST_STORE, EPG_STORE, CATALOG_STORE];
const VERSIONED_STORES = [PLAYLIST_STORE, EPG_STORE, CATALOG_STORE, SEARCH_INDEX_STORE] as const;
type CacheFormats = Record<keyof typeof CACHE_FORMAT, number>;

function outdatedStores(formats: CacheFormats | undefined): CacheStore[] {
  // All four layouts have changed since the last release without a format table.
  if (!formats) return [...VERSIONED_STORES];
  return VERSIONED_STORES.filter(store => {
    const category = categoryForStore(store) as keyof CacheFormats;
    return formats[category] !== CACHE_FORMAT[category];
  });
}

// Bumped when a source store is cleared, so an index write that was reserved
// before the clear but lands after it is removed on settle.
const sourceClearGenerations: Record<string, number> = {};

function indexSourceStore(key: string): string {
  return key.slice(0, Math.max(0, key.indexOf('|')));
}

// Recheck the format table in the transaction that clears the stores, so
// a second opener cannot invalidate records already written by the first.
async function clearStores(db: IDBDatabase, requested: CacheStore | null): Promise<void> {
  const scope = requested ? [requested] : [...VERSIONED_STORES];
  if (requested && SEARCH_SOURCE_STORES.includes(requested)) scope.push(SEARCH_INDEX_STORE);
  const tx = db.transaction([...scope, META_STORE], 'readwrite');
  const metadata = tx.objectStore(META_STORE);
  const read = metadata.getAll();
  read.onsuccess = () => {
    const records = read.result;
    const index = records.find(record => record.category === ENTRY_META_INDEX_KEY);
    const stores = requested ? [requested] : outdatedStores(index?.formats);
    if (!stores.length) return;
    const now = Date.now();
    for (const store of stores) {
      tx.objectStore(store).clear();
      if (!SEARCH_SOURCE_STORES.includes(store)) continue;
      sourceClearGenerations[store] = (sourceClearGenerations[store] ?? 0) + 1;
      if (!stores.includes(SEARCH_INDEX_STORE)) {
        tx.objectStore(SEARCH_INDEX_STORE).delete(IDBKeyRange.bound(`${store}|`, `${store}|\uffff`));
      }
    }
    const removed = { ...emptyUsage(), total: { bytes: 0, entries: 0 } };
    for (const entry of records) {
      if (!isCacheEntryMeta(entry)) continue;
      if (!stores.includes(entry.store) && !(entry.store === SEARCH_INDEX_STORE
        && typeof entry.key === 'string' && stores.some(store => indexSourceStore(String(entry.key)) === store))) continue;
      metadata.delete(entry.category);
      accessTouches.delete(entry.category);
      const usage = removed[categoryForStore(entry.store)];
      usage.entries++;
      usage.bytes += entry.byteSize;
      removed.total.entries++;
      removed.total.bytes += entry.byteSize;
    }
    for (const record of records as CacheMeta[]) {
      const delta = removed[record.category];
      if (!delta?.entries) continue;
      metadata.put({
        category: record.category,
        bytes: Math.max(0, record.bytes - delta.bytes),
        entries: Math.max(0, record.entries - delta.entries),
        updatedAt: now,
      } satisfies CacheMeta);
    }
    if (!requested) metadata.put({ ...index, category: ENTRY_META_INDEX_KEY, formats: CACHE_FORMAT, updatedAt: now });
  };
  await transactionDone(tx);
}

function clearStore(store: CacheStore): Promise<void> {
  const enqueue = store === CATALOG_STORE ? enqueueCatalogClear : enqueueMutation;
  return enqueue(async () => {
    const db = await openDb();
    if (!db) throw new Error('IndexedDB unavailable');
    if (!await ensureMetadata()) throw new Error('Cache metadata unavailable');
    await clearStores(db, store);
  });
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

// The refresh time a record's metadata holds for that version of it.
function refreshedAtOf(entry: CacheEntryMeta | null, version: number): number {
  const at = entry?.timestamp === version ? entry.refreshedAt : undefined;
  return typeof at === 'number' && Number.isFinite(at) ? at : version;
}

async function readRefreshedAt(store: CacheStore, key: IDBValidKey, version: number): Promise<number> {
  try {
    return refreshedAtOf(await readEntryMeta(store, key), version);
  } catch {
    return version;
  }
}

/**
 * Records that a refresh at `refreshedAt` found the record `version` of `key`
 * unchanged, in its metadata only: the record, its version, and so any
 * Search index built from it stay. `reads` are made against the record's
 * store in the same transaction and `verify` checks their results, so a
 * record replaced or removed meanwhile is not renewed.
 */
async function renewEntry(
  store: CacheStore,
  key: IDBValidKey,
  version: number,
  refreshedAt: number,
  refreshIntervalMs: number | null,
  reads: (records: IDBObjectStore) => IDBRequest[],
  verify: (results: unknown[]) => boolean,
): Promise<CacheEntryMeta | null> {
  const db = await openDb();
  if (!db) return null;
  const tx = db.transaction([store, META_STORE], 'readwrite');
  const metadata = tx.objectStore(META_STORE);
  const requests = reads(tx.objectStore(store));
  // Requests complete in order, so the reads have their results by now.
  const request = metadata.get(entryMetaId(store, key));
  const renewed: { entry: CacheEntryMeta | null } = { entry: null };
  request.onsuccess = () => {
    const entry = entryMetaOf(request.result);
    if (!entry || entry.timestamp !== version) return;
    if (!verify(requests.map(read => read.result as unknown))) return;
    const next: CacheEntryMeta = {
      ...entry,
      refreshedAt,
      lastAccessedAt: Math.max(entry.lastAccessedAt, refreshedAt),
      expiresAt: refreshIntervalMs === null ? null : refreshedAt + refreshIntervalMs,
    };
    metadata.put(next);
    renewed.entry = next;
  };
  await transactionDone(tx);
  return renewed.entry;
}

export async function getCachedEpg(url: string): Promise<CachedEpgEntry | null> {
  const raw = await readRaw(EPG_STORE, url);
  if (!raw) return null;
  if (!isPackedEpgRecord(raw)) {
    discardInvalidRecord(EPG_STORE, url);
    return null;
  }
  const timestamp = cacheRecordTimestamp(raw);
  let data: ParsedEpg;
  try {
    data = await unpackEpgSliced(raw.data, yieldToEventLoop, CONFIG.EPG.CACHE_DECODE_SLICE_MS);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError)) throw error;
    discardInvalidRecord(EPG_STORE, url, { timestamp, data: raw.data });
    return null;
  }
  return {
    url,
    timestamp,
    refreshedAt: await readRefreshedAt(EPG_STORE, url, timestamp),
    data,
    filter: unpackEpgFilter(raw.filter),
  };
}

function samePackedFilter(
  stored: PackedEpgFilter | null | undefined,
  next: PackedEpgFilter | null | undefined,
): boolean {
  // Absent and null both mean a guide parsed without a filter.
  if (stored == null || next == null) return stored == null && next == null;
  return sameCachedValue(stored, next);
}

// Whether writing `data` and `filter` would store exactly what the cached
// guide `version` for `url` holds, compared a block at a time.
async function epgUnchanged(
  url: string,
  version: number,
  data: ParsedEpg,
  filter: PackedEpgFilter | null | undefined,
): Promise<boolean> {
  try {
    // Another version is there now, so the body is not read.
    const entry = await readEntryMeta(EPG_STORE, url);
    if (entry?.timestamp !== version) return false;
    const held = heldRecord(data);
    if (held?.matchEpg) {
      const header = await held.matchEpg(url, filter).catch(() => undefined);
      if (header !== undefined) return !!header && header.timestamp === version && isStoredRecord(EPG_STORE, header);
      // A restarted worker lost its copy. The page can still compare its own.
      if (held.detached) return false;
    }
    const db = await openDb();
    if (!db) return false;
    const raw = await requestResult<Record<string, unknown> | undefined>(
      db.transaction(EPG_STORE, 'readonly').objectStore(EPG_STORE).get(url),
    );
    if (!raw || !isStoredRecord(EPG_STORE, raw) || !isPackedEpgRecord(raw)
      || raw.timestamp !== version || !samePackedFilter(raw.filter, filter)) return false;
    // The read is this task's own copy, so each compared block is let go.
    return await packedEpgMatches(data, raw.data, yieldToEventLoop, CONFIG.EPG.CACHE_DECODE_SLICE_MS, undefined, true);
  } catch {
    return false;
  }
}

function renewCachedEpg(
  url: string,
  version: number,
  refreshedAt: number,
  refreshIntervalMs: number | null,
): Promise<CacheEntryMeta | null> {
  return renewEntry(EPG_STORE, url, version, refreshedAt, refreshIntervalMs,
    records => [records.count(url)], ([count]) => count === 1)
    .catch(() => null);
}

export interface EpgCacheWriteOptions {
  /** A refresh after `timestamp` that a write under that earlier version keeps. */
  refreshedAt?: number;
  /**
   * The cached version the caller found holding the same guide in memory.
   * The record is then compared, and kept when it holds exactly this write.
   */
  unchangedFrom?: number;
}

/**
 * Stores a guide, or only renews the metadata of the cached version named
 * `unchangedFrom` when it holds exactly this guide and filter. Resolves to
 * the version stored, `timestamp` or the kept one, or null when nothing was.
 */
export async function setCachedEpg(
  url: string,
  data: ParsedEpg,
  filter?: CachedEpgFilter | null,
  timestamp = Date.now(),
  refreshIntervalMs: number | null = CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS,
  { refreshedAt = timestamp, unchangedFrom }: EpgCacheWriteOptions = {},
): Promise<number | null> {
  const held = heldRecord(data);
  const packedFilter = filter ? packEpgFilter(filter) : filter;
  try {
    return await enqueueMutation(async () => {
      const version = unchangedFrom !== undefined
        && await epgUnchanged(url, unchangedFrom, data, packedFilter) ? unchangedFrom : null;
      const kept = version === null
        ? null : await renewCachedEpg(url, version, refreshedAt, refreshIntervalMs);
      if (version !== null && kept) {
        log.info(
          'EPG cache kept; the refresh found it unchanged',
          'event=persistence.cache.renewed',
          'category=epg',
          `bytes=${String(kept.byteSize)}`,
        );
        return version;
      }
      const stored = await putRawNow(EPG_STORE, {
        url,
        timestamp,
        // The worker packs its own copy; a page fallback packs this one.
        data: held ? data : packEpg(data),
        filter: packedFilter,
        expiresAt: refreshIntervalMs === null ? null : timestamp + refreshIntervalMs,
      }, held && { record: held, field: 'data', pageValue: () => packEpg(data) });
      if (!stored) return null;
      if (refreshedAt !== timestamp) await renewCachedEpg(url, timestamp, refreshedAt, refreshIntervalMs);
      return timestamp;
    });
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
export async function discardBrokenCatalog(
  key: string,
  failedTimestamp?: number,
  recheckRange?: (db: IDBDatabase) => Promise<boolean>,
): Promise<void> {
  await enqueueMutation(async () => {
    if (!await ensureMetadata()) return;
    const db = await openDb();
    if (!db) return;
    const entry = await readEntryMeta(CATALOG_STORE, key);
    if (failedTimestamp !== undefined && (!entry?.chunkCount || entry.timestamp !== failedTimestamp)) return;
    if (recheckRange) {
      // A failed page read must not materialize a whole catalog to confirm the failure.
      if (!await recheckRange(db)) return;
    } else {
      const store = db.transaction(CATALOG_STORE, 'readonly').objectStore(CATALOG_STORE);
      const [flat, parts] = await Promise.all([
        requestResult<Record<string, unknown> | undefined>(store.get(key)),
        requestResult(store.getAll(catalogChunkRange(key, IDBKeyRange))),
      ]);
      if (joinCatalogRecord(key, flat, parts)) return;
    }
    await removeEntry(db, CATALOG_STORE, key, entry);
  });
}

export function reportCatalogEvictionFailure(error: unknown): void {
  log.warn(
    'Cache eviction failed',
    'event=persistence.cache.eviction.failed',
    'operation=evict',
    'category=catalog',
    error,
  );
}

async function readCatalogMetadata(key: string, checkChunks = false): Promise<CacheEntryMeta | null> {
  try {
    if (!await ensureMetadata()) return null;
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
      void discardBrokenCatalog(key, meta.timestamp).catch(reportCatalogEvictionFailure);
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

export function touchCatalog(key: string, timestamp: number): void {
  touchEntry(CATALOG_STORE, key, timestamp);
}

export async function getCachedCatalogMetadata(key: string): Promise<CachedCatalogMetadata | null> {
  const metadata = await readCatalogMetadata(key, true);
  if (metadata?.timestamp === undefined) return null;
  // The worker reads the record by reference, so this read is its use.
  touchCatalog(key, metadata.timestamp);
  const state = catalogListState(metadata.state);
  return { timestamp: metadata.timestamp, ...(state ? { state } : {}) };
}

export function catalogListState(value: unknown): CatalogListState | undefined {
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

/** A list fetched at `timestamp`, written in the same transaction as another. */
export interface CatalogCompanion {
  key: string;
  data: unknown;
  timestamp: number;
  /** Set once it needs no write of its own: written, or older than the one cached. */
  settled?: 'written' | 'newer';
}

// `refused`: the worker's held list a refused write leaves, before it is let go.
// `options.timestamp`: when the list was fetched; a newer cached list stays.
export async function setCachedCatalog(
  key: string,
  data: unknown,
  ttlMs: number | null = CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
  state?: CatalogListState,
  refused?: (held: HeldRecord, timestamp: number) => Promise<void>,
  options?: { timestamp?: number; companion?: CatalogCompanion },
): Promise<number | null> {
  if (isSpentStandIn(data)) return null;
  const timestamp = options?.timestamp ?? Date.now();
  const held = heldRecord(data);
  const expiresAt = (at: number): number | null => (ttlMs === null ? null : at + ttlMs);
  const companion = options?.companion;
  let stored = false;
  try {
    stored = await putRaw(CATALOG_STORE, {
      key,
      format: CACHE_FORMAT.catalog,
      timestamp,
      data,
      ...(state ? { state } : {}),
      expiresAt: expiresAt(timestamp),
    }, held && { record: held, field: 'data' }, {
      ...(options?.timestamp !== undefined ? { keepNewer: true } : {}),
      ...(companion ? {
        companion: {
          raw: {
            key: companion.key,
            format: CACHE_FORMAT.catalog,
            timestamp: companion.timestamp,
            data: companion.data,
            expiresAt: expiresAt(companion.timestamp),
          },
          settle: (outcome) => {
            companion.settled = outcome;
            if (outcome === 'written') {
              rememberRecord(companion.data, { store: CATALOG_STORE, key: companion.key, timestamp: companion.timestamp });
            }
          },
        },
      } : {}),
    });
    if (!stored && held && refused) await refused(held, timestamp);
  } finally {
    held?.release();
  }
  if (!stored) return null;
  rememberRecord(data, { store: CATALOG_STORE, key, timestamp });
  return timestamp;
}

/** Another list's freshness, renewed in the same transaction while it is still at `timestamp`. */
export interface CatalogRenewal {
  key: string;
  timestamp: number;
  state: CatalogListState;
  renewed?: boolean;
}

export function setCachedCatalogState(
  key: string,
  sourceTimestamp: number,
  state: CatalogListState,
  ttlMs: number | null = CONFIG.XTREAM.DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
  also: CatalogRenewal[] = [],
): Promise<boolean> {
  const generation = catalogGeneration;
  return enqueueMutation(async () => {
    if (!await ensureMetadata() || generation !== catalogGeneration) return false;
    const db = await openDb();
    if (!db) return false;
    try {
      const now = Date.now();
      const tx = db.transaction(META_STORE, 'readwrite');
      const metadata = tx.objectStore(META_STORE);
      const renew = (renewal: CatalogRenewal, accept: () => void): void => {
        const request = metadata.get(entryMetaId(CATALOG_STORE, renewal.key));
        request.onsuccess = () => {
          const source: unknown = request.result;
          if (generation !== catalogGeneration || !isCacheEntryMeta(source)
            || source.format !== CACHE_FORMAT.catalog || source.timestamp !== renewal.timestamp) return;
          metadata.put({
            ...source,
            state: renewal.state,
            expiresAt: ttlMs === null ? null : now + ttlMs,
            lastAccessedAt: now,
          } satisfies CacheEntryMeta);
          accept();
        };
      };
      let accepted = false;
      const renewed: Array<() => void> = [];
      renew({ key, timestamp: sourceTimestamp, state }, () => { accepted = true; });
      for (const renewal of also) renew(renewal, () => renewed.push(() => { renewal.renewed = true; }));
      await transactionDone(tx);
      for (const mark of renewed) mark();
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
let pendingCatalogClears = 0;
export const catalogBlocks = new PageBlockCache<unknown>(
  CONFIG.XTREAM.PAGE_CACHE_MAX_BLOCKS, CONFIG.XTREAM.PAGE_CACHE_MAX_BYTES,
);

// Bumped on every clear so an in-flight background refresh can tell its
// response predates the clear and must not repopulate the store.
export function catalogCacheGeneration(): number {
  return catalogGeneration;
}

export function isCatalogClearing(): boolean {
  return pendingCatalogClears > 0;
}

async function enqueueCatalogClear(operation: () => Promise<void>): Promise<void> {
  catalogGeneration++;
  pendingCatalogClears++;
  catalogBlocks.clear();
  try {
    await enqueueMutation(operation);
  } finally {
    pendingCatalogClears--;
  }
}

export function clearCachedCatalog(): Promise<void> {
  return clearStore(CATALOG_STORE);
}

export async function getCachedStreamMime(routeKey: string): Promise<string | null> {
  if (!routeKey) return null;
  try {
    const raw = await readRaw(STREAM_MIME_STORE, routeKey);
    if (!raw) return null;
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
  xtreamSourceId?: string,
): Promise<CachedPlaylist | null> {
  const generation = playlistGeneration;
  const raw = await readRaw(PLAYLIST_STORE, PLAYLIST_CACHE_KEY);
  if (!raw) return null;
  const payload = raw.data as CachedPlaylistPayload | undefined;
  const version = cacheRecordTimestamp(raw);
  if (payload?.sourceSignature !== playlistSourceSignature()) return null;
  if (xtreamSourceId && !payload.liveIds && (!payload.sourceIds || payload.sourceIds.includes(xtreamSourceId))) {
    return null;
  }
  // Its age runs from the last refresh that found it unchanged.
  const timestamp = await readRefreshedAt(PLAYLIST_STORE, PLAYLIST_CACHE_KEY, version);
  if (refreshIntervalMs !== null && Date.now() - timestamp >= refreshIntervalMs) return null;
  const ref: CacheRecordRef = { store: PLAYLIST_STORE, key: PLAYLIST_CACHE_KEY, timestamp: version };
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
      const singleSources = new Map<string, readonly string[]>();
      const shareCatchup = catchupStringSharer();
      let next = readPlaylistChunk(0, raw.timestamp);
      for (let index = 0; index < info.chunkCount; index++) {
        const chunk = await next;
        // The next read runs while this chunk is handed over.
        if (index + 1 < info.chunkCount) next = readPlaylistChunk(index + 1, raw.timestamp);
        if (!chunk) {
          logChunkMissing(generation === playlistGeneration ? 'chunk_missing' : 'cleared', index, info.chunkCount);
          return null;
        }
        for (const channel of chunk) {
          shareCatchup(channel);
          const ids = channel.playlistIds;
          if (ids.length === 1) {
            const shared = singleSources.get(ids[0]);
            if (shared) channel.playlistIds = shared;
            else singleSources.set(ids[0], ids);
          }
        }
        if (index && payload.sourceIds?.length === 1) {
          const source = payload.sourceIds[0];
          for (let from = 0; from < chunk.length; from += LIVE_BLOCK_SIZE) {
            const block = packChannels(chunk.slice(from, from + LIVE_BLOCK_SIZE), source);
            if (!block) continue;
            const rows = channelRows(block, singleSources.get(source)!);
            for (let i = 0; i < rows.length; i++) chunk[from + i] = rows[i];
          }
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
    return playlistChunkChannels(chunk, timestamp);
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
  ).then(outcome => outcome !== null);
}

type PlaylistWriteOutcome = 'written' | 'renewed';

function playlistHeadMatches(stored: CachedPlaylistPayload, next: CachedPlaylistPayload): boolean {
  return stored.sourceSignature === next.sourceSignature
    && stored.liveIds === next.liveIds
    && sameCachedValue(stored.sourceIds, next.sourceIds)
    && sameCachedValue(stored.epgSources, next.epgSources);
}

// The version of the cached playlist when writing `next` would store the same
// sources, guides, and channels in the same order. The chunks are read and
// compared one at a time, so no second copy of the list is ever whole.
async function unchangedPlaylistVersion(next: CachedPlaylistPayload & { channels: Channel[] }): Promise<number | null> {
  try {
    const db = await openDb();
    if (!db) return null;
    const tx = db.transaction([PLAYLIST_STORE, META_STORE], 'readonly');
    const records = tx.objectStore(PLAYLIST_STORE);
    const [raw, chunkRecords, meta] = await Promise.all([
      requestResult<Record<string, unknown> | undefined>(records.get(PLAYLIST_CACHE_KEY)),
      requestResult(records.count(IDBKeyRange.bound(...playlistChunkRange(PLAYLIST_CACHE_KEY)))),
      requestResult<unknown>(tx.objectStore(META_STORE).get(entryMetaId(PLAYLIST_STORE, PLAYLIST_CACHE_KEY))),
    ]);
    const entry = entryMetaOf(meta);
    if (!raw || !isStoredRecord(PLAYLIST_STORE, raw) || entry?.timestamp !== raw.timestamp) return null;
    const head = raw.data as CachedPlaylistPayload | undefined;
    const info = playlistChunkInfo(head);
    const { channels } = next;
    if (!head || !info || info.chunkCount !== chunkRecords || info.channelCount !== channels.length
      || !playlistHeadMatches(head, next)) return null;
    let offset = 0;
    for (let index = 0; index < info.chunkCount; index++) {
      const chunk = await readPlaylistChunk(index, raw.timestamp);
      if (!chunk || offset + chunk.length > channels.length) return null;
      for (let i = 0; i < chunk.length; i++) {
        if (!cachedChannelMatches(chunk[i], plainChannel(channels[offset + i]))) return null;
      }
      offset += chunk.length;
    }
    return offset === channels.length ? cacheRecordTimestamp(raw) : null;
  } catch {
    return null;
  }
}

function renewCachedPlaylist(
  version: number,
  sourceSignature: string,
  refreshedAt: number,
  refreshIntervalMs: number | null,
): Promise<CacheEntryMeta | null> {
  return renewEntry(PLAYLIST_STORE, PLAYLIST_CACHE_KEY, version, refreshedAt, refreshIntervalMs, records => [
    records.get(PLAYLIST_CACHE_KEY),
    records.count(IDBKeyRange.bound(...playlistChunkRange(PLAYLIST_CACHE_KEY))),
  ], ([head, chunks]) => {
    const record = head as Record<string, unknown> | undefined;
    const data = record?.data as CachedPlaylistPayload | undefined;
    return record?.timestamp === version && data?.sourceSignature === sourceSignature
      && playlistChunkInfo(data)?.chunkCount === chunks;
  }).catch(() => null);
}

// A refresh that found the cached playlist unchanged only renews its
// metadata: the chunks, their version, and its Search index stay.
function setCachedPlaylistWithSignature(
  channels: Channel[],
  epgSources: EpgSource[],
  timestamp: number,
  sourceSignature: string,
  refreshIntervalMs: number | null,
  sourceIds?: string[],
): Promise<PlaylistWriteOutcome | null> {
  const held = heldRecord(channels);
  if (!channels.length) {
    held?.release();
    return Promise.resolve(null);
  }
  const generation = playlistGeneration;
  const payload = {
    sourceSignature,
    liveIds: true,
    channels,
    epgSources,
    timestamp,
    ...(sourceIds ? { sourceIds } : {}),
  } satisfies CachedPlaylistPayload;
  return enqueueMutation(async (): Promise<PlaylistWriteOutcome | null> => {
    const version = await unchangedPlaylistVersion(payload);
    // A clear queued behind this one would remove what it renews.
    if (version !== null && generation === playlistGeneration
      && await renewCachedPlaylist(version, sourceSignature, timestamp, refreshIntervalMs)) {
      rememberRecord(channels, { store: PLAYLIST_STORE, key: PLAYLIST_CACHE_KEY, timestamp: version });
      return 'renewed';
    }
    const stored = await putRawNow(PLAYLIST_STORE, {
      key: PLAYLIST_CACHE_KEY,
      timestamp,
      data: payload,
      expiresAt: refreshIntervalMs === null ? null : timestamp + refreshIntervalMs,
    }, held && { record: held, field: 'data.channels' });
    if (!stored) return null;
    rememberRecord(channels, { store: PLAYLIST_STORE, key: PLAYLIST_CACHE_KEY, timestamp });
    return 'written';
  }).then((outcome) => {
    held?.release();
    // Off the save's path, and once a launch: only an upgrade leaves any.
    if (outcome && !stalePlaylistsChecked) {
      stalePlaylistsChecked = true;
      void evictStalePlaylists();
    }
    return outcome;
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
  clearGeneration++;
  return enqueueCatalogClear(async () => {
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
    if (!await ensureMetadata()) return null;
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
        indexBelongsTo(item.key, candidate.prefix)
        || (item.expiresAt !== null && item.expiresAt <= now)
      ));
    await deleteCandidates(replaced);
    try {
      // Also drops an index written without accounting, e.g. across a clear.
      const tx = db.transaction(SEARCH_INDEX_STORE, 'readwrite');
      const indexes = tx.objectStore(SEARCH_INDEX_STORE);
      const keys = indexes.getAllKeys(IDBKeyRange.bound(candidate.prefix, `${candidate.prefix}\uffff`));
      keys.onsuccess = () => {
        for (const key of keys.result) if (indexBelongsTo(key, candidate.prefix)) indexes.delete(key);
      };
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
      expiresAt: now + SEARCH_INDEX_TTL_MS,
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
