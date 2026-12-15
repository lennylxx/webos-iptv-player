// IndexedDB clones a whole value during put. Bound that temporary copy without
// splitting a catalog replacement across transactions.
export const CATALOG_CHUNK_SIZE = 4000;

type RecordValue = Record<string, unknown>;

export function wholeCatalogKey(key: unknown): key is string {
  return typeof key === 'string' && (key.endsWith('|vod_all') || key.endsWith('|series_all'));
}

// Compound keys cannot collide with any of the catalog's string keys.
export function catalogChunkRange(key: string, ranges: typeof IDBKeyRange): IDBKeyRange {
  return ranges.bound([key, -1], [key, Infinity]);
}

// Older readers fall back to the string key when the metadata has no timestamp.
export function catalogChunkMeta<T extends { timestamp?: number }>(meta: T, record: RecordValue) {
  if (!wholeCatalogKey(record.key)) return meta;
  const count = typeof record.chunkCount === 'number' ? record.chunkCount
    : Array.isArray(record.data) ? Math.ceil(record.data.length / CATALOG_CHUNK_SIZE) : 0;
  if (count < 2) return meta;
  const { timestamp, ...rest } = meta;
  return { ...rest, chunkTimestamp: timestamp, chunkCount: count };
}

export function putCatalogRecord(
  store: IDBObjectStore,
  record: RecordValue,
  ranges: typeof IDBKeyRange,
): IDBRequest<IDBValidKey> {
  const { key, data, timestamp } = record;
  if (!wholeCatalogKey(key)) return store.put(record);
  try {
    store.delete(catalogChunkRange(key, ranges));
    if (!Array.isArray(data) || data.length <= CATALOG_CHUNK_SIZE) return store.put(record);
    store.delete(key);
    let chunkCount = 0;
    for (let i = 0; i < data.length; i += CATALOG_CHUNK_SIZE) {
      store.put({ key: [key, chunkCount++], timestamp, items: data.slice(i, i + CATALOG_CHUNK_SIZE) });
    }
    return store.put({ ...record, key: [key, -1], data: null, chunkCount, itemCount: data.length });
  } catch (error) {
    // A synchronous clone error does not abort the deletes and puts already queued.
    store.transaction.abort();
    throw error;
  }
}

export function joinCatalogRecord(key: string, flat: RecordValue | undefined, chunks: unknown[]): RecordValue | null {
  if (flat && flat.chunkCount === undefined) return Array.isArray(flat.data) ? flat : null;
  const head = flat ?? chunks[0] as RecordValue | undefined;
  const first = flat ? 0 : 1;
  if (!head || (!flat && (!Array.isArray(head.key) || head.key[0] !== key || head.key[1] !== -1))
    || chunks.length - first !== head.chunkCount || chunks.length <= first) return null;
  const parts: unknown[][] = [];
  let count = 0;
  for (let i = first; i < chunks.length; i++) {
    const chunk = chunks[i] as RecordValue | null;
    if (!chunk || !Array.isArray(chunk.key) || chunk.key[0] !== key || chunk.key[1] !== i - first
      || chunk.timestamp !== head.timestamp || !Array.isArray(chunk.items)) return null;
    parts.push(chunk.items);
    count += chunk.items.length;
  }
  if (count !== head.itemCount) return null;
  const data = new Array<unknown>(count);
  let offset = 0;
  for (const part of parts) {
    for (const item of part) data[offset++] = item;
  }
  const record: RecordValue = { ...head, key, data };
  delete record.chunkCount;
  delete record.itemCount;
  return record;
}
