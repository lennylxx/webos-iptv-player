import { isPackedEpgRecord } from './epg-cache-codec';
import { PACKED_EPG_FORMAT } from './idb-schema';

type Stored = Record<string, unknown>;
const PAGE_VERSION = 1;

export function epgRange(key: string, range: typeof IDBKeyRange): IDBKeyRange {
  return range.bound([key, 0], [key, Infinity]);
}

// The head, its blocks and the deletion of a previous generation belong
// to one transaction. A failed replacement leaves the old guide readable.
export function putEpg(store: IDBObjectStore, record: Stored, range: typeof IDBKeyRange): IDBRequest {
  const key = record.url;
  if (typeof key !== 'string') return store.put(record);
  store.delete(epgRange(key, range));
  if (!isPackedEpgRecord(record) || record.data.programmes[0]?.[0] !== 'z') return store.put(record);
  const { programmes } = record.data;
  const ends: number[] = [];
  let size = 0;
  for (let i = 0; i < programmes.length; i++) {
    if (size && size + programmes[i].length > 256 * 1024) {
      ends.push(i);
      size = 0;
    }
    size += programmes[i].length;
  }
  ends.push(programmes.length);
  const head = store.put({
    ...record, data: { ...record.data, programmes: [] }, epgParts: ends.length, pageVersion: PAGE_VERSION,
  });
  // Keep a single structured clone in flight. The active transaction hides
  // the new header and the old generation survives an aborted replacement.
  let next = 0;
  const writeNext = () => {
    if (next === ends.length) return;
    const part = next++;
    const blocks = programmes.slice(part ? ends[part - 1] : 0, ends[part]);
    const request = store.put({ url: [key, part], timestamp: record.timestamp, format: PACKED_EPG_FORMAT,
      pageVersion: PAGE_VERSION, blocks });
    request.onsuccess = writeNext;
  };
  writeNext();
  return head;
}

// The transaction must complete before finish() reads the cursor's results.
export function readEpg(store: IDBObjectStore, key: string, range: typeof IDBKeyRange, progress?: () => void) {
  const head = store.get(key);
  const programmes: string[] = [];
  let count = 0;
  let bad = false;
  head.addEventListener('success', () => {
    const record = head.result as Stored | undefined;
    if (!record || !record.epgParts) return;
    progress?.();
    const cursor = store.openCursor(epgRange(key, range));
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (!row) return;
      const part = row.value as Stored;
      if (!Array.isArray(row.primaryKey) || row.primaryKey[1] !== count
        || part.pageVersion !== PAGE_VERSION || part.timestamp !== record.timestamp || part.format !== PACKED_EPG_FORMAT
        || !Array.isArray(part.blocks) || !part.blocks.length) {
        bad = true;
        return;
      }
      for (const text of part.blocks) {
        if (typeof text !== 'string' || text[0] !== 'z') {
          bad = true;
          return;
        }
        programmes.push(text);
      }
      count++;
      progress?.();
      row.continue();
    };
  });
  return {
    head,
    finish(): Stored | null {
      const record = head.result as Stored | undefined;
      if (!record || !isPackedEpgRecord(record)) return null;
      if (record.epgParts === undefined) return record;
      if (bad || !count || record.pageVersion !== PAGE_VERSION || record.epgParts !== count) return null;
      const { epgParts, pageVersion, ...rest } = record;
      return { ...rest, data: { ...record.data, programmes } };
    },
  };
}
