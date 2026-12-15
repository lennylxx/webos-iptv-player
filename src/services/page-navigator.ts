import { createLogger } from '../utils/logger';
import type { PagedDataSource, PageResult } from './paged-data-source';

const log = createLogger('PageNavigator');

// An IndexedDB read already in progress can be shared. Let it drain before
// starting the latest queued request instead of aborting its transaction.
class Lane {
  private running = false;
  private next: (() => Promise<void>) | null = null;

  async run(task: () => Promise<void>): Promise<void> {
    this.next = task;
    if (this.running) return;
    this.running = true;
    try {
      while (this.next) {
        const start = this.next;
        this.next = null;
        await start();
      }
    } finally {
      this.running = false;
    }
  }

  dropQueued(): void {
    this.next = null;
  }
}

// One navigator per viewport. Other consumers can still read the same
// snapshot independently through readRange.
export class PageNavigator {
  private readonly foreground = new Lane();
  private readonly background = new Lane();
  private previous: { version: string; start: number } | null = null;
  private stop: (() => void) | null = null;

  cancel(): void {
    this.previous = null;
    this.stop?.();
  }

  read<T>(source: PagedDataSource<T>, start: number, count: number, signal?: AbortSignal): Promise<PageResult<T>> {
    if (signal?.aborted) return Promise.resolve({ status: 'cancelled' });
    const backwards = this.previous?.version === source.version && start < this.previous.start;
    let release = source.holdPending(start, count);
    const intent = { version: source.version, start };
    this.previous = intent;
    // Aborting the previous reader can synchronously start another jump.
    this.stop?.();
    if (this.previous !== intent || signal?.aborted) {
      release?.();
      return Promise.resolve({ status: 'cancelled' });
    }
    const controller = new AbortController();
    return new Promise((resolve, reject) => {
      const relinquish = () => {
        release?.();
        release = undefined;
      };
      const finish = () => {
        signal?.removeEventListener('abort', cancel);
        if (this.stop === cancel) this.stop = null;
      };
      const cancel = () => {
        // The legacy signal dispatches a snapshot of its listeners, even removed ones.
        if (this.stop !== cancel) return;
        this.foreground.dropQueued();
        this.background.dropQueued();
        relinquish();
        finish();
        controller.abort();
        resolve({ status: 'cancelled' });
      };
      this.stop = cancel;
      signal?.addEventListener('abort', cancel);
      void this.foreground.run(async () => {
        let page: PageResult<T>;
        try {
          page = await source.readRange(start, count, controller.signal);
        } catch (error) {
          finish();
          reject(error);
          return;
        } finally {
          relinquish();
        }
        if (controller.signal.aborted) return;
        resolve(page);
        if (page.status !== 'ok' || !page.rows.length) return finish();

        // Only warm a new physical block when the next logical page needs it.
        const end = start + page.rows.length;
        const target = backwards
          ? Math.floor(start / source.blockSize) * source.blockSize - 1
          : Math.ceil(end / source.blockSize) * source.blockSize;
        if (target < 0 || target >= source.count || target < start - count || target >= end + count) return finish();
        void this.background.run(async () => {
          try {
            await source.prefetch(target, controller.signal);
          } catch (error) {
            if (!controller.signal.aborted) log.warn('Page prefetch failed', error);
          } finally {
            finish();
          }
        });
      });
    });
  }
}
