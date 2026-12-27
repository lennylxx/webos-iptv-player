import type { PlaylistEntry, SeriesItem, VodItem } from '../types';
import { CONFIG } from '../config';
import { getLocale } from '../i18n';
import { catalogGenres, splitGenres } from '../utils/catalog-genres';
import { sortCatalogItems, type CatalogSortPreference } from '../utils/catalog-sort';
import { foldSearchText } from '../utils/channel-search';
import { mergeMembership } from '../utils/catalog-items';
import { createLogger } from '../utils/logger';
import { CATEGORY_PAGE_THRESHOLD, categoryWriteVersion } from './catalog-chunks';
import { CATALOG_PAGE_SIZE, openMovieCategory, openSeriesCategory, type CategoryOpen } from './catalog-pages';
import { CategoryWindow } from './category-window';
import { cacheRecordRef } from './idb-cache';
import { catalogParentalRequest, ParentalControlService } from './parental-control';
import { loadSeries, loadVodStreams, refreshPagedCategory } from './xtream-catalog';

const log = createLogger('Catalog');

export type CategoryItem = VodItem | SeriesItem;
export interface CategoryFilter {
  query: string;
  genre: string;
  show: 'all' | 'unwatched' | 'watched' | 'hidden';
}

export interface CategoryOptions {
  memberships?: ReadonlyMap<string, string[]>;
  sort: CatalogSortPreference;
  hidden: ReadonlySet<string>;
  watched: ReadonlySet<string>;
  filter?: CategoryFilter; // Present while the grid owns the category, even with no filters applied.
}

export function hasCategoryFilter(filter?: CategoryFilter): boolean {
  return !!filter && !!(filter.query.trim() || filter.genre || filter.show !== 'all');
}

function idOf(item: CategoryItem): string {
  return 'streamId' in item ? item.streamId : item.seriesId;
}

type Loader<T> = (account: PlaylistEntry, id: string, signal: AbortSignal) => Promise<T[]>;
type Opener<T> = (account: string, id: string, signal: AbortSignal) => Promise<CategoryOpen<T>>;

// Bound rail-only full reads separately from foreground grid requests.
let activeRails = 0;
const waitingRails: Array<() => void> = [];

// The rail and grid share a single category. Only its ready range is
// synchronous; neither consumer needs to distinguish pages from arrays.
export class CategorySource<T extends CategoryItem> {
  private readonly lifetime = new AbortController();
  private window?: CategoryWindow<T>;
  private full?: T[];
  private summary?: { total: number; hasHidden: boolean };
  private canSummarize = false;
  private sorted: T[] = [];
  private visible: T[] = [];
  private filtered: T[] = [];
  private genreList?: string[];
  private folded?: Map<T, string>;
  private pending: 'range' | 'list' | null = null;
  onChange?: (change: 'range' | 'list' | 'failed') => void;

  constructor(
    private readonly account: PlaylistEntry,
    readonly id: string,
    private readonly kind: 'vod' | 'series',
    private readonly load: Loader<T>,
    private readonly open: Opener<T>,
    private options: CategoryOptions,
  ) {}

  get loading(): boolean { return this.pending === 'list'; }
  get count(): number { return this.loading ? 0 : this.window?.count ?? this.filtered.length; }
  get total(): number { return this.window?.count ?? this.summary?.total ?? this.visible.length; }
  get hasHidden(): boolean { return this.summary?.hasHidden ?? (!!this.full && this.full.length > this.visible.length); }
  get rail(): T[] { return this.visible.slice(0, CONFIG.XTREAM.RAIL_ITEMS); }

  get genres(): string[] {
    if (this.window) return this.window.genres;
    if (!this.genreList) {
      const rows = this.options.filter?.show === 'hidden'
        ? this.sorted.filter(item => this.options.hidden.has(idOf(item))) : this.visible;
      this.genreList = catalogGenres(rows).sort((a, b) => a.localeCompare(b, getLocale()));
    }
    return this.genreList;
  }

  itemAt(index: number): T | undefined {
    return this.window ? this.window.atIndex(index) : this.filtered[index];
  }

  indexOf(matches: (item: T) => boolean): number {
    return this.window ? this.window.indexOf(matches) : this.filtered.findIndex(matches);
  }

  find(id: string): T | undefined {
    const matches = (item: T) => idOf(item) === id;
    if (this.window) return this.window.atIndex(this.window.indexOf(matches));
    return (this.full ?? this.visible).find(matches);
  }

  private canPage(): boolean {
    return this.options.sort.by === 'default' && !hasCategoryFilter(this.options.filter)
      && !this.options.hidden.size && !ParentalControlService.concealing;
  }

  // The mapper escapes into the window. Never capture the full download in it.
  private readonly normalize = (item: T): T => {
    const normalized = item.categoryId ? item : { ...item, categoryId: this.id };
    const ids = this.options.memberships?.get(idOf(item));
    if (!ids && normalized.categoryId === this.id) return normalized;
    return mergeMembership(normalized, { categoryId: this.id, categoryIds: ids });
  };

  private async openWindow(signal: AbortSignal, rows?: T[], excluded?: string): Promise<CategoryWindow<T> | null> {
    if (typeof indexedDB === 'undefined' || !this.canPage()) return null;
    const ref = rows && cacheRecordRef(rows);
    if (rows && (!ref || rows.length <= CATEGORY_PAGE_THRESHOLD)) return null;
    let source;
    try {
      source = await this.open(this.account.id, this.id, signal);
      if (source.status !== 'ready') return null;
      if (source.version === excluded || signal.aborted) return null;
      if (ref && (ref.timestamp !== source.timestamp || rows?.length !== source.count)) return null;
      const page = rows && categoryWriteVersion(rows) === source.version
        ? { status: 'ok' as const, rows: rows.slice(0, CATALOG_PAGE_SIZE) }
        : await source.readRange(0, CATALOG_PAGE_SIZE, signal);
      if (page.status !== 'ok' || signal.aborted || !this.canPage()) return null;
      if (!rows && !this.full) refreshPagedCategory(this.account, this.kind, this.id, source);
      source.genres.sort((a, b) => a.localeCompare(b, getLocale()));
      const window = new CategoryWindow(source, page.rows.map(this.normalize), this.normalize);
      source = undefined;
      return window;
    } catch (error) {
      if (!signal.aborted) log.warn('Category page unavailable; using full list', error);
      return null;
    } finally {
      if (source?.status === 'ready') source.close();
    }
  }

  private useWindow(window: CategoryWindow<T>): void {
    this.window?.close();
    this.window = window;
    this.summary = undefined;
    this.full = undefined;
    this.folded = undefined;
    this.genreList = undefined;
    this.sorted = this.visible = this.filtered = window.first;
  }

  initialize(signal: AbortSignal): Promise<void> {
    if (typeof indexedDB !== 'undefined' && !this.options.filter && !this.canPage()) return this.readRail(signal);
    return this.read(signal);
  }

  private async readRail(signal: AbortSignal): Promise<void> {
    if (activeRails >= CONFIG.XTREAM.CATALOG_LOAD_CONCURRENCY) {
      await new Promise<void>(resolve => waitingRails.push(resolve));
    } else activeRails++;
    try {
      if (!signal.aborted && !this.lifetime.signal.aborted) await this.read(signal);
    } finally {
      const next = waitingRails.shift();
      if (next) next();
      else activeRails--;
    }
  }

  private async read(signal: AbortSignal, excluded?: string): Promise<void> {
    let window = typeof indexedDB !== 'undefined' && this.canPage()
      ? await this.openWindow(signal, undefined, excluded) : null;
    let rows: T[] | undefined;
    if (!window && !signal.aborted) {
      rows = await this.load(this.account, this.id, signal);
      if (!signal.aborted && rows.length > CATEGORY_PAGE_THRESHOLD) window = await this.openWindow(signal, rows, excluded);
    }
    if (signal.aborted || this.lifetime.signal.aborted) {
      window?.close();
      return;
    }
    if (window) return this.useWindow(window);
    this.window?.close();
    this.window = undefined;
    this.summary = undefined;
    this.folded = undefined;
    this.genreList = undefined;
    this.canSummarize = rows!.length >= CONFIG.XTREAM.PLAYBACK_TRIM_ITEMS && !!cacheRecordRef(rows!);
    const normalized = rows!.map(this.normalize);
    this.full = !ParentalControlService.concealing ? normalized : normalized.filter(item =>
      !ParentalControlService.isConcealed(catalogParentalRequest(this.kind, {
        accountId: this.account.id, categoryId: item.categoryId, categoryIds: item.categoryIds,
        name: item.name, id: idOf(item),
      })));
    this.rebuild(true);
  }

  configure(options: CategoryOptions, demand: 'now' | 'whenVisible' = 'now'): 'deferred' | void {
    const old = this.options;
    const couldPage = this.canPage();
    this.options = options;
    if (this.pending) return;
    const resort = old.sort !== options.sort;
    const hide = old.hidden !== options.hidden;
    if (this.summary || this.window) {
      if (this.summary ? !options.filter && !resort && !hide : this.canPage()) return;
      if (!options.filter && demand === 'whenVisible') return 'deferred';
      void this.reload('list');
      return;
    }
    if (!couldPage && this.canPage() && this.full && this.full.length > CATEGORY_PAGE_THRESHOLD) {
      void this.reload('list');
      return;
    }
    if (resort || hide || old.filter?.show !== options.filter?.show) this.genreList = undefined;
    if (resort || hide || old.filter !== options.filter || old.watched !== options.watched) {
      this.rebuild(resort, hide);
    }
  }

  private rebuild(resort: boolean, hide = false): void {
    if (!this.full) return;
    const { sort, hidden, watched, filter } = this.options;
    if (resort) this.sorted = sort.by === 'default' ? this.full
      : sortCatalogItems(this.full, sort.by, getLocale(), sort.direction);
    if (resort || hide) this.visible = !hidden.size ? this.sorted : this.sorted.filter(item => !hidden.has(idOf(item)));
    if (!filter?.query.trim()) this.folded = undefined;
    if (!filter && this.canSummarize && this.full.length > CATEGORY_PAGE_THRESHOLD && !this.canPage()) {
      this.keepRail();
      return;
    }
    if (!filter || !hasCategoryFilter(filter)) {
      this.filtered = this.visible;
      return;
    }
    const query = foldSearchText(filter.query.trim());
    const genre = filter.genre && this.genres.includes(filter.genre) ? filter.genre : '';
    const base = filter.show === 'hidden' ? this.sorted : this.visible;
    this.filtered = base.filter(item => {
      const id = idOf(item);
      if (filter.show === 'hidden' && !hidden.has(id)) return false;
      if (filter.show === 'watched' && !watched.has(id)) return false;
      if (filter.show === 'unwatched' && watched.has(id)) return false;
      if (genre && !splitGenres(item.genre).includes(genre)) return false;
      if (!query) return true;
      const names = this.folded ??= new Map<T, string>();
      if (!names.has(item)) names.set(item, foldSearchText(item.name));
      return names.get(item)!.includes(query);
    });
  }

  private async reload(reason: 'range' | 'list'): Promise<void> {
    if (this.pending || this.lifetime.signal.aborted) return;
    this.pending = reason;
    const previous = this.window;
    previous?.reset();
    let failed = false;
    try {
      if (this.full) {
        // Leaving a filter must not redownload a usable list if it was evicted.
        const window = await this.openWindow(this.lifetime.signal);
        if (window) this.useWindow(window);
        else this.rebuild(true);
      } else {
        await this.read(this.lifetime.signal, reason === 'range' ? previous?.version : undefined);
      }
    } catch (error) {
      if (this.lifetime.signal.aborted) return;
      log.error('Category reload failed', error);
      failed = true;
      this.window?.close();
      this.window = undefined;
      this.summary = undefined;
      this.sorted = this.visible = this.filtered = [];
    } finally {
      this.pending = null;
    }
    if (!this.lifetime.signal.aborted) this.onChange?.(failed ? 'failed' : 'list');
  }

  ensureRange(start: number, end: number): boolean {
    if (this.pending) return false;
    if (!this.window) return true;
    return this.window.cover(start, end, () => this.onChange?.('range'), () => { void this.reload('range'); });
  }

  suspendForPlayback(): void {
    this.window?.reset();
    this.folded = undefined;
    // Only trim reloadable rails. A filtered grid needs its exact ordering on Back.
    if (!this.full || !this.canSummarize || this.options.filter || this.pending) return;
    this.keepRail();
  }

  private keepRail(): void {
    this.summary = { total: this.total, hasHidden: this.hasHidden };
    this.visible = this.rail;
    this.sorted = this.filtered = [];
    this.full = this.genreList = undefined;
  }

  leaveGrid(): void {
    this.window?.reset();
    if (this.options.filter) this.configure({ ...this.options, filter: undefined });
  }

  close(): void {
    this.onChange = undefined;
    this.lifetime.abort();
    this.window?.close();
    this.window = undefined;
    this.summary = this.genreList = undefined;
    this.full = this.folded = undefined;
    this.sorted = this.visible = this.filtered = [];
  }
}

export function movieCategory(account: PlaylistEntry, id: string, options: CategoryOptions): CategorySource<VodItem> {
  return new CategorySource(account, id, 'vod', loadVodStreams, openMovieCategory, options);
}

export function seriesCategory(account: PlaylistEntry, id: string, options: CategoryOptions): CategorySource<SeriesItem> {
  return new CategorySource(account, id, 'series', loadSeries, openSeriesCategory, options);
}
