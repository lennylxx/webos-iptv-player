import { serializedBytes } from '../utils/serialized-bytes';

export type PageResult<T> = { status: 'ok'; rows: T[] } | { status: 'stale' | 'cacheMiss' | 'cancelled' };

export interface PagedDataSource<T> {
  readonly status: 'ready';
  readonly version: string;
  readonly count: number;
  readonly blockSize: number;
  readRange(start: number, count: number, signal?: AbortSignal): Promise<PageResult<T>>;
  holdPending(start: number, count: number): (() => void) | undefined;
  prefetch(index: number, signal?: AbortSignal): Promise<void>;
  close(): void;
}

export type OpenPageResult<T> = PagedDataSource<T> | { status: 'unpaged' | 'cacheMiss' | 'cancelled' };

export interface BlockRead<T> {
  result: Promise<T>;
  release?: () => void;
}

interface PendingBlock<T> {
  result: Promise<T>;
  readers: number;
}

export class PageBlockCache<T> {
  private readonly blocks = new Map<string, { version: string; value: T; bytes: number; prefetched: boolean }>();
  private readonly pending = new Map<string, PendingBlock<T>>();
  private readonly snapshots = new Map<string, { count: number }>();
  private bytes = 0;

  constructor(private readonly maxBlocks: number, private readonly maxBytes: number) {}

  // Sharing a version delays close-time cleanup, never normal LRU eviction.
  retain(version: string): () => void {
    const owners = this.snapshots.get(version) ?? { count: 0 };
    owners.count++;
    this.snapshots.set(version, owners);
    return () => {
      if (this.snapshots.get(version) !== owners || --owners.count > 0) return;
      this.snapshots.delete(version);
      this.evict(version);
    };
  }

  acquire(version: string, index: number, load: () => Promise<T>): BlockRead<T> {
    const key = `${version}:${index}`;
    // A cache hit can leave the LRU while its window is still being validated.
    let pending = this.pending.get(key);
    if (!pending) {
      const cached = this.blocks.get(key);
      pending = { result: cached ? Promise.resolve(cached.value) : load(), readers: 0 };
      this.pending.set(key, pending);
      // Existing readers still see the error, but queued readers must retry.
      if (!cached) void pending.result.catch(() => {
        if (this.pending.get(key) === pending) this.pending.delete(key);
      });
    }
    return { result: pending.result, release: this.pin(key, pending) };
  }

  // Bridge the gap between the previous window releasing its blocks and
  // the queued reader acquiring them in its own transaction. Never start I/O.
  holdPending(version: string, first: number, last: number): (() => void) | undefined {
    const releases: Array<() => void> = [];
    for (let i = first; i <= last; i++) {
      const key = `${version}:${i}`;
      const pending = this.pending.get(key);
      if (pending) releases.push(this.pin(key, pending));
    }
    if (!releases.length) return undefined;
    return () => {
      for (const release of releases) release();
      releases.length = 0;
    };
  }

  private pin(key: string, pending: PendingBlock<T>): () => void {
    pending.readers++;
    return () => {
      if (--pending.readers === 0 && this.pending.get(key) === pending) this.pending.delete(key);
    };
  }

  // Only the caller can confirm the snapshot is still current and the read was not cancelled.
  remember(version: string, index: number, value: T, prefetched = false): void {
    const key = `${version}:${index}`;
    const cached = this.blocks.get(key);
    if (cached) {
      if (prefetched) return;
      cached.prefetched = false;
      this.blocks.delete(key);
      this.blocks.set(key, cached);
      return;
    }
    const bytes = serializedBytes(value);
    if (bytes > this.maxBytes || this.maxBlocks < 1) return;
    if (prefetched) {
      // Check admission before evicting anything: keep the most recent demand block.
      let currentBytes = 0;
      for (const block of this.blocks.values()) {
        if (!block.prefetched) currentBytes = block.bytes;
      }
      if (currentBytes && (this.maxBlocks === 1 || currentBytes + bytes > this.maxBytes)) return;
    }
    while (this.blocks.size >= this.maxBlocks || this.bytes + bytes > this.maxBytes) {
      let victim = this.blocks.entries().next().value;
      for (const entry of this.blocks) {
        if (!entry[1].prefetched) continue;
        victim = entry;
        break;
      }
      if (!victim) return;
      this.blocks.delete(victim[0]);
      this.bytes -= victim[1].bytes;
    }
    this.blocks.set(key, { version, value, bytes, prefetched });
    this.bytes += bytes;
  }

  evict(version: string): void {
    for (const [key, block] of this.blocks) {
      if (block.version !== version) continue;
      this.blocks.delete(key);
      this.bytes -= block.bytes;
    }
  }

  clear(): void {
    this.blocks.clear();
    this.pending.clear();
    this.snapshots.clear();
    this.bytes = 0;
  }
}

export function createPagedDataSource<T>(
  snapshot: { version: string; count: number; chunkSize: number },
  limit: number,
  read: (start: number, count: number, cancelled: () => boolean, prefetch: boolean) => Promise<PageResult<T>>,
  cache?: PageBlockCache<unknown>,
): PagedDataSource<T> {
  let closed = false;
  const release = cache?.retain(snapshot.version);
  const holds = new Set<() => void>();
  const validRange = (start: number, count: number) =>
    Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(count) && count >= 0 && count <= limit;
  async function range(start: number, count: number, signal: AbortSignal | undefined, prefetch: boolean): Promise<PageResult<T>> {
    if (!validRange(start, count)) throw new RangeError('Invalid page range');
    const cancelled = () => closed || !!signal?.aborted;
    if (cancelled()) return { status: 'cancelled' };
    // Even an empty range must check whether the snapshot is still current.
    const length = Math.min(count, Math.max(0, snapshot.count - start));
    try {
      const result = await read(start, length, cancelled, prefetch);
      return cancelled() ? { status: 'cancelled' } : result;
    } catch (error) {
      if (cancelled()) return { status: 'cancelled' };
      throw error;
    }
  }
  return {
    status: 'ready',
    version: snapshot.version,
    count: snapshot.count,
    blockSize: snapshot.chunkSize,
    readRange(start, count, signal) {
      return range(start, count, signal, false);
    },
    holdPending(start, count) {
      if (!cache || closed || !validRange(start, count) || !count || start >= snapshot.count) return undefined;
      const end = Math.min(start + count, snapshot.count);
      const drop = cache.holdPending(snapshot.version, Math.floor(start / snapshot.chunkSize),
        Math.floor((end - 1) / snapshot.chunkSize));
      if (!drop) return undefined;
      holds.add(drop);
      return () => {
        if (holds.delete(drop)) drop();
      };
    },
    async prefetch(index, signal) {
      await range(index, 1, signal, true);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const drop of holds) drop();
      holds.clear();
      release?.();
    },
  };
}
