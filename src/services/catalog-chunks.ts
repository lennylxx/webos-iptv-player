import { CACHE_FORMAT } from './idb-schema';
import { JSON_NULL_BYTES, serializedBytes } from '../utils/serialized-bytes';
import { catalogBlockBytes, packCatalogBlock, unpackCatalogColumns } from './catalog-columns';

export const CATALOG_CHUNK_SIZE = 4000;

type RecordValue = Record<string, unknown>;

export function wholeCatalogKey(key: unknown): key is string {
  return typeof key === 'string' && (key.endsWith('|vod_all') || key.endsWith('|series_all'));
}

// Compound keys cannot collide with any of the catalog's string keys.
export function catalogChunkRange(key: string, ranges: typeof IDBKeyRange): IDBKeyRange {
  return ranges.bound([key, -1], [key, Infinity]);
}

export function catalogChunkMeta<T extends object>(meta: T, record: RecordValue) {
  if (!wholeCatalogKey(record.key)) return meta;
  const count = typeof record.chunkCount === 'number' ? record.chunkCount
    : Array.isArray(record.data) ? Math.ceil(record.data.length / CATALOG_CHUNK_SIZE) : 0;
  if (count < 2) return meta;
  return { ...meta, chunkCount: count };
}

// Measure one block at a time; don't retain a second copy of the whole list
// while its source waits for a slot in the write queue.
export function catalogListBytes(data: unknown[], movie: boolean): number {
  if (data.length <= CATALOG_CHUNK_SIZE) return serializedBytes(data);
  let bytes = 0;
  for (let i = 0; i < data.length; i += CATALOG_CHUNK_SIZE) {
    bytes += catalogBlockBytes(data.slice(i, i + CATALOG_CHUNK_SIZE), movie);
  }
  return bytes;
}

function sourceRecord(key: string, head: RecordValue, data: unknown[] | null): RecordValue {
  const record: RecordValue = { ...head, key, data };
  delete record.writeId;
  delete record.chunkSize;
  delete record.chunkCount;
  delete record.itemCount;
  return record;
}

// Rebuild the same logical charge as a write, excluding the physical chunk keys and write IDs.
export function storedCatalogChunkBytes(record: RecordValue): number {
  if (Array.isArray(record.key) && record.key[1] === -1) {
    const head = sourceRecord(String(record.key[0]), record, null);
    head.byteSize = 0;
    return serializedBytes(head) - JSON_NULL_BYTES;
  }
  return serializedBytes('columns' in record
    ? { columns: record.columns, count: record.count }
    : { items: record.items });
}

// The caller owns the transaction and must abort it if queuing a write throws.
export function putCatalogRecord(
  store: IDBObjectStore,
  record: RecordValue,
  ranges: typeof IDBKeyRange,
): IDBRequest<IDBValidKey> {
  const { key, data, timestamp } = record;
  if (!wholeCatalogKey(key)) return store.put(record);
  store.delete(catalogChunkRange(key, ranges));
  if (!Array.isArray(data) || data.length <= CATALOG_CHUNK_SIZE) return store.put(record);
  store.delete(key);
  // Two replacements can share a timestamp, even across the page and worker.
  const writeId = crypto.getRandomValues(new Uint32Array(4)).join('-');
  let chunkCount = 0;
  for (let i = 0; i < data.length; i += CATALOG_CHUNK_SIZE) {
    store.put({
      key: [key, chunkCount++], format: CACHE_FORMAT.catalog, timestamp, writeId,
      ...packCatalogBlock(data.slice(i, i + CATALOG_CHUNK_SIZE), key.endsWith('|vod_all')),
    });
  }
  return store.put({
    ...record, key: [key, -1], data: null, writeId, chunkCount, itemCount: data.length, chunkSize: CATALOG_CHUNK_SIZE,
  });
}

interface CatalogHeader extends RecordValue {
  timestamp: number;
  writeId: string;
  itemCount: number;
  chunkSize: number;
  chunkCount: number;
}

export function catalogHeader(key: string, value: unknown): CatalogHeader | null {
  const head = value as CatalogHeader | undefined;
  return head && head.format === CACHE_FORMAT.catalog && Array.isArray(head.key)
    && head.key[0] === key && head.key[1] === -1 && Number.isFinite(head.timestamp)
    && typeof head.writeId === 'string' && head.writeId.length > 0
    && Number.isSafeInteger(head.chunkSize) && head.chunkSize > 0
    && Number.isSafeInteger(head.itemCount) && head.itemCount > head.chunkSize
    && head.chunkCount === Math.ceil(head.itemCount / head.chunkSize) ? head : null;
}

export function catalogItems(key: string, head: CatalogHeader, index: number, value: unknown): unknown[] | null {
  const chunk = value as RecordValue | undefined;
  if (!chunk || chunk.format !== CACHE_FORMAT.catalog || chunk.writeId !== head.writeId
    || !Array.isArray(chunk.key) || chunk.key[0] !== key || chunk.key[1] !== index
    || chunk.timestamp !== head.timestamp) return null;
  const count = Math.min(head.chunkSize, head.itemCount - index * head.chunkSize);
  if ('columns' in chunk) {
    if ('items' in chunk || chunk.count !== count || count > CATALOG_CHUNK_SIZE) return null;
    const items = unpackCatalogColumns(chunk.columns, count, key.endsWith('|vod_all'));
    if (!items) return null;
    // Page windows reuse this clone through the block LRU. Decode only once.
    delete chunk.columns;
    chunk.items = items;
  }
  return Array.isArray(chunk.items) && chunk.items.length === count ? chunk.items : null;
}

export function joinCatalogRecord(key: string, flat: RecordValue | undefined, chunks: unknown[]): RecordValue | null {
  if (flat) return flat.format === CACHE_FORMAT.catalog && Array.isArray(flat.data) && !chunks.length ? flat : null;
  const head = catalogHeader(key, chunks[0]);
  if (!head || chunks.length !== head.chunkCount + 1) return null;
  const parts: unknown[][] = [];
  for (let i = 1; i < chunks.length; i++) {
    const items = catalogItems(key, head, i - 1, chunks[i]);
    if (!items) return null;
    parts.push(items);
  }
  const data = new Array<unknown>(head.itemCount);
  let offset = 0;
  for (const part of parts) {
    for (const item of part) data[offset++] = item;
  }
  return sourceRecord(key, head, data);
}
