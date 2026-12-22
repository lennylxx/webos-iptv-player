import { joinPlaylistRecord, playlistChunkKey, playlistChunkRange, splitPlaylistRecord } from '../../src/services/playlist-chunks';
import { JSON_NULL_BYTES, serializedBytes } from '../../src/utils/serialized-bytes';
import type { Channel } from '../../src/types';

type Head = {
  key: string;
  timestamp: number;
  updatedAt?: number;
  data: { sourceSignature: string; chunkCount: number; channelCount: number };
};

function read<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function readPlaylist(store: IDBObjectStore, key: string) {
  const [head, chunks] = await Promise.all([
    read<Head | undefined>(store.get(key)),
    read<{ key: string }[]>(store.getAll(IDBKeyRange.bound(...playlistChunkRange(key)))),
  ]);
  if (!head || chunks.some((chunk, i) => chunk.key !== playlistChunkKey(key, i))) return null;
  const data = joinPlaylistRecord(head, chunks)?.data;
  if (!data || typeof data !== 'object' || !('channels' in data) || !Array.isArray(data.channels)) return null;
  const channels: Channel[] = data.channels;
  return channels.length ? { head, channels } : null;
}

type RecordToWrite = { key: string; data: { channels: Channel[]; chunkCount?: number; channelCount?: number } };

export function writePlaylist(store: IDBObjectStore, record: RecordToWrite) {
  const { chunkCount, channelCount, ...data } = record.data;
  const { head, chunks } = splitPlaylistRecord({ ...record, data }, 'key');
  // Charge the stored blocks, not the expanded channel objects.
  head.byteSize = serializedBytes({ ...record, byteSize: 0, data: { ...data, channels: null } }) - JSON_NULL_BYTES
    + chunks.reduce((total, chunk) => total + serializedBytes(chunk.channels), 0);
  store.delete(IDBKeyRange.bound(...playlistChunkRange(record.key)));
  store.put(head);
  for (const chunk of chunks) store.put(chunk);
}
