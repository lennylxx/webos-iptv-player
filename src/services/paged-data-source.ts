import { serializedBytes } from '../utils/serialized-bytes';

export type PageResult<T> = { status: 'ok'; rows: T[] } | { status: 'stale' | 'cacheMiss' | 'cancelled' };

export interface PagedDataSource<T> {
  readonly status: 'ready';
  readonly version: string;
  readonly count: number;
  readRange(start: number, count: number, signal?: AbortSignal): Promise<PageResult<T>>;
  close(): void;
}

export type OpenPageResult<T> = PagedDataSource<T> | { status: 'unpaged' | 'cacheMiss' | 'cancelled' };

export interface BlockRead<T> {
  result: Promise<T>;
  release?: () => void;
}

export class PageBlockCache<T> {
  private readonly blocks = new Map<string, { version: string; value: T; bytes: number }>();
  private readonly pending = new Map<string, { result: Promise<T>; readers: number }>();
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
    }
    pending.readers++;
    return {
      result: pending.result,
      release: () => {
        if (--pending.readers === 0 && this.pending.get(key) === pending) this.pending.delete(key);
      },
    };
  }

  // Only the caller can confirm the snapshot is still current and the read was not cancelled.
  remember(version: string, index: number, value: T): void {
    const key = `${version}:${index}`;
    const cached = this.blocks.get(key);
    if (cached) {
      this.blocks.delete(key);
      this.blocks.set(key, cached);
      return;
    }
    const bytes = serializedBytes(value);
    if (bytes > this.maxBytes) return;
    this.blocks.set(key, { version, value, bytes });
    this.bytes += bytes;
    while (this.blocks.size > this.maxBlocks || this.bytes > this.maxBytes) {
      const oldest = this.blocks.entries().next();
      if (oldest.done) break;
      this.blocks.delete(oldest.value[0]);
      this.bytes -= oldest.value[1].bytes;
    }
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
  snapshot: { version: string; count: number },
  limit: number,
  read: (start: number, count: number, cancelled: () => boolean) => Promise<PageResult<T>>,
  release: () => void,
): PagedDataSource<T> {
  let closed = false;
  return {
    status: 'ready',
    version: snapshot.version,
    count: snapshot.count,
    async readRange(start, count, signal) {
      if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(count) || count < 0 || count > limit) {
        throw new RangeError('Invalid page range');
      }
      const cancelled = () => closed || !!signal?.aborted;
      if (cancelled()) return { status: 'cancelled' };
      // Even an empty range must check whether the snapshot is still current.
      const length = Math.min(count, Math.max(0, snapshot.count - start));
      try {
        const result = await read(start, length, cancelled);
        return cancelled() ? { status: 'cancelled' } : result;
      } catch (error) {
        if (cancelled()) return { status: 'cancelled' };
        throw error;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      release();
    },
  };
}
