import { CATALOG_PAGE_SIZE, type CategoryPages } from './catalog-pages';
import { PageNavigator } from './page-navigator';
import { createLogger } from '../utils/logger';

const log = createLogger('Catalog');

// The rail keeps the first page. The grid can straddle two more, with a
// neighbor ready for a held key; the physical blocks share the app's LRU.
export class CategoryWindow<T> {
  private readonly navigator = new PageNavigator();
  private readonly pages = new Map<number, T[]>();
  private pending?: { page: number; finish: (rows?: T[]) => void };
  private closed = false;

  constructor(
    private readonly source: CategoryPages<T>,
    readonly first: T[],
    private readonly normalize: (item: T) => T,
  ) {}

  get count(): number { return this.source.count; }
  get version(): string { return this.source.version; }
  get genres(): string[] { return this.source.genres; }

  atIndex(index: number): T | undefined {
    if (index < this.first.length) return this.first[index];
    const page = Math.floor(index / CATALOG_PAGE_SIZE);
    return this.pages.get(page)?.[index % CATALOG_PAGE_SIZE];
  }

  indexOf(matches: (item: T) => boolean): number {
    const first = this.first.findIndex(matches);
    if (first >= 0) return first;
    for (const [page, rows] of this.pages) {
      const index = rows.findIndex(matches);
      if (index >= 0) return page * CATALOG_PAGE_SIZE + index;
    }
    return -1;
  }

  // All tiles in a render must be available synchronously. A distant
  // scrollbar jump waits for its own range, never for intervening pages.
  cover(start: number, end: number, ready: () => void, invalid: () => void): boolean {
    if (this.closed || start >= end) return false;
    const first = Math.floor(start / CATALOG_PAGE_SIZE);
    const last = Math.floor((end - 1) / CATALOG_PAGE_SIZE);
    let need: number | null = null;
    for (let i = first; i <= last; i++) {
      if (i && !this.pages.has(i)) { need = i; break; }
    }
    const waiting = need !== null;
    if (need === null) {
      const next = (last + 1) * CATALOG_PAGE_SIZE;
      const margin = Math.ceil(CATALOG_PAGE_SIZE / 4);
      if (next < this.count && next - end < margin && !this.pages.has(last + 1)) need = last + 1;
      else if (first > 1 && start - first * CATALOG_PAGE_SIZE < margin && !this.pages.has(first - 1)) need = first - 1;
    }
    if (need === null) {
      if (this.pending) this.navigator.cancel();
      this.pending = undefined;
      return true;
    }
    const page = need;
    const finish = (rows?: T[]): void => {
      this.pending = undefined;
      if (!rows) {
        if (waiting) invalid();
        return;
      }
      this.pages.set(page, rows.map(this.normalize));
      for (const key of this.pages.keys()) {
        if (key < first - 1 || key > last + 1) this.pages.delete(key);
      }
      if (waiting) ready();
    };
    // A speculative read can become visible while it is in flight.
    if (this.pending?.page === page) {
      this.pending.finish = finish;
      return !waiting;
    }
    const request = this.pending = { page, finish };
    void this.navigator.read(this.source, page * CATALOG_PAGE_SIZE, CATALOG_PAGE_SIZE).then(result => {
      if (this.pending === request) request.finish(result.status === 'ok' ? result.rows : undefined);
    }, (error: unknown) => {
      if (this.pending !== request) return;
      log.warn('Category page read failed', error);
      request.finish();
    });
    return !waiting;
  }

  reset(): void {
    this.navigator.cancel();
    this.pending = undefined;
    this.pages.clear();
  }

  close(): void {
    this.closed = true;
    this.reset();
    this.source.close();
  }
}
