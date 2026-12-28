// Shared with the app worker, so it must stay free of DOM and storage access.
export const DB_NAME = 'iptv';
export const DB_VERSION = 8;

// Change only the affected cache format. DB_VERSION is for IndexedDB schema changes.
export const CACHE_FORMAT = {
  playlist: 6,
  catalog: 3, // Older lists discarded secondary memberships during deduplication.
  epg: 3, // Paged records carry their own version. Keep earlier complete guides.
  search: 7, // Both paged guide text and the new folding of ł and ı used version 6.
} as const;

export const EPG_STORE = 'epg-cache';
export const CATALOG_STORE = 'catalog-cache';
export const PLAYLIST_STORE = 'playlist-cache';
export const SEARCH_INDEX_STORE = 'search-index-cache';
export const CACHE_META_STORE = 'cache-meta';
// v6 packs common channels after the first block. A write evicts older keys.
export const PLAYLIST_CACHE_KEY = `combined-v${CACHE_FORMAT.playlist}`;
// v3 can store program times relative to a block's base second.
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
