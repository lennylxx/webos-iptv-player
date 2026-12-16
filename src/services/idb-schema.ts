// Shared with the app worker, so it must stay free of DOM and storage access.
export const DB_NAME = 'iptv';
export const DB_VERSION = 8;

// Change only the affected cache format. DB_VERSION is for IndexedDB schema changes.
export const CACHE_FORMAT = {
  playlist: 5,
  catalog: 2,
  epg: 2,
  search: 4,
} as const;

export const EPG_STORE = 'epg-cache';
export const CATALOG_STORE = 'catalog-cache';
export const PLAYLIST_STORE = 'playlist-cache';
export const SEARCH_INDEX_STORE = 'search-index-cache';
export const CACHE_META_STORE = 'cache-meta';
// Bump when parsed channels change shape or meaning, so old caches are never
// served: v5 re-reads M3U catch-up attributes. A write evicts older keys.
export const PLAYLIST_CACHE_KEY = `combined-v${CACHE_FORMAT.playlist}`;
// Bumping it invalidates cached guides; v2 adds program catch-up ids.
export const PACKED_EPG_FORMAT = `epg-packed-v${CACHE_FORMAT.epg}` as const;

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function cacheRecordTimestamp(raw: Record<string, unknown>): number {
  return finiteNumber(raw.timestamp, raw.updatedAt as number);
}

export function cacheEntryMetaId(store: string, key: unknown): string {
  return `entry:${store}:${String(key)}`;
}

// The source key itself can contain separators. Only the final two
// components are the timestamp and index format.
export function indexBelongsTo(key: unknown, prefix: string): key is string {
  return typeof key === 'string' && key.startsWith(prefix)
    && key.indexOf('|', prefix.length) === key.lastIndexOf('|');
}
