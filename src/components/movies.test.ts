// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Action, PlaylistEntry, ResumeEntry, VodItem, WatchlistEntry, WatchlistKind } from '../types';
import type { CatalogSortPreference } from '../utils/catalog-sort';

const { catalogMock, storageMock, watchlistState, toastMock } = vi.hoisted(() => {
  const watchlistState = {
    entries: [] as WatchlistEntry[],
    marks: {} as Record<string, { watched?: boolean; hidden?: boolean }>,
  };
  return {
    catalogMock: { loadVodCategories: vi.fn(), loadVodStreams: vi.fn(), loadVodInfo: vi.fn(), refreshPagedCategory: vi.fn() },
    watchlistState,
    storageMock: {
      getLlmConfig: vi.fn(() => ({ baseUrl: 'http://host/v1', model: 'm1' })),
      getCatalogSort: vi.fn((): CatalogSortPreference => ({ by: 'default', direction: 'asc' })),
      setCatalogSort: vi.fn((_kind: 'vod' | 'series', _sort: CatalogSortPreference) => true),
      getResumeList: vi.fn(() => [] as unknown[]),
      catalogMarkIds: vi.fn((_accountId: string, kind: string, flag: 'watched' | 'hidden') =>
        new Set(Object.keys(watchlistState.marks)
          .filter(key => key.split('|')[0] === kind && watchlistState.marks[key][flag])
          .map(key => key.split('|')[1]))),
      setCatalogMark: vi.fn((_accountId: string, kind: string, itemId: string,
        flags: { watched?: boolean; hidden?: boolean }) => {
        watchlistState.marks[`${kind}|${itemId}`] = { ...watchlistState.marks[`${kind}|${itemId}`], ...flags };
      }),
      isWatched: vi.fn(() => false),
      getResume: vi.fn((): ResumeEntry | null => null),
      clearResume: vi.fn(),
      getWatchlist: vi.fn(() => watchlistState.entries),
      removeWatchlist: vi.fn((_accountId: string, _kind: WatchlistKind, itemId: string) => {
        watchlistState.entries = watchlistState.entries.filter(entry => entry.itemId !== itemId);
      }),
      isWatchlisted: vi.fn((_accountId: string, _kind: WatchlistKind, itemId: string) =>
        watchlistState.entries.some((entry) => entry.itemId === itemId)),
      toggleWatchlist: vi.fn((entry: WatchlistEntry) => {
        const index = watchlistState.entries.findIndex((item) => item.itemId === entry.itemId);
        if (index >= 0) {
          watchlistState.entries.splice(index, 1);
          return 'removed' as const;
        }
        watchlistState.entries.unshift(entry);
        return 'added' as const;
      }),
    },
    toastMock: { showToast: vi.fn() },
  };
});
const { llmMock } = vi.hoisted(() => ({
  llmMock: { isReady: vi.fn(() => false), translateVod: vi.fn() },
}));
vi.mock('../services/llm/llm-service', () => ({ LlmService: { isReady: llmMock.isReady } }));
// Each item of a batch answered as the tests set the one-item answer.
vi.mock('../services/vod-translation', () => ({
  translateVods: (items: unknown[], target: string, signal: AbortSignal) => Promise.all(items.map(item =>
    Promise.resolve(llmMock.translateVod(item, target, signal)).then((text: unknown) => ({ text }), (error: unknown) => ({ error })))),
}));
vi.mock('../services/xtream-catalog', () => catalogMock);
vi.mock('../services/storage-service', () => ({ StorageService: storageMock }));
vi.mock('./toast', () => ({ showToast: toastMock.showToast }));

import { Movies } from './movies';
import { CONFIG } from '../config';
import { Focus, Tier } from '../navigation/focus-scope';
import { FocusRing } from '../navigation/focus-ring';
import { setInputMode } from '../navigation/input-mode';
import { VirtualGrid } from '../utils/virtual-grid';
import { ParentalControlService } from '../services/parental-control';
import * as pages from '../services/catalog-pages';
import { createPagedDataSource } from '../services/paged-data-source';
import { CATALOG_CHUNK_SIZE, CATEGORY_PAGE_THRESHOLD } from '../services/catalog-chunks';
import { ProgramTranslation, resetProgramTranslationForTests, TRANSLATION_DWELL_MS } from './program-translation';
import { LlmError } from '../services/llm/client';
import { scopeId } from '../test/scope-id';

const account: PlaylistEntry = {
  id: 'x1', name: 'X', url: 'http://host:8080', source: 'xtream', xtream: { username: 'u', password: 'p' },
};
const vod = (id: string, name: string, categoryId = '1'): VodItem => ({
  accountId: 'x1', streamId: id, name, poster: '', rating: '', categoryId, containerExtension: 'mp4',
});

let container: HTMLElement;
// The grid's width beside its 296px category sidebar, and the columns that fit.
const GRID_WIDTH = 1920 - 40 - 296 - 32 - 60;
const GRID_COLUMNS = Math.floor(GRID_WIDTH / 244);
function eventLines(spy: { mock: { calls: unknown[][] } }, code: string): string[] {
  return spy.mock.calls.map((args) => args.join(' ')).filter((l) => l.includes(`event=${code} `));
}

// A key as the app routes it: the view acts, then the focus scope reconciles.
function pressKey(view: { handleAction(action: Action): void }, action: Action): void {
  document.documentElement.classList.add('keyboard-nav');
  view.handleAction(action);
  Focus.input();
  Focus.flush();
}

// Lays browse out as on the TV: the rails scroller is one screen tall, and
// each rail sits one stride below the last, moved by `scroll`. A tall screen
// shows every rail at once.
const RAIL_TOP = 500;
const RAIL_STRIDE = 485;
const layout = { on: false, height: 1080, scroll: 0 };
const nativeRect = Element.prototype.getBoundingClientRect;
function box(top: number, height: number): DOMRect {
  return { top, bottom: top + height, left: 0, right: 1920, width: 1920, height, x: 0, y: top, toJSON: () => ({}) };
}
Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
  if (layout.on && this.classList.contains('catalog-rails')) return box(0, layout.height);
  if (layout.on && this.classList.contains('catalog-rail') && this.parentElement) {
    const rails = Array.from(this.parentElement.children).filter(el => el.classList.contains('catalog-rail'));
    return box(RAIL_TOP + rails.indexOf(this) * RAIL_STRIDE - layout.scroll, RAIL_STRIDE);
  }
  return nativeRect.call(this);
};
function tallScreen(): void {
  Object.assign(layout, { on: true, height: 100000, scroll: 0 });
}

beforeEach(() => {
  Object.assign(layout, { on: false, height: 1080, scroll: 0 });
  document.documentElement.classList.remove('keyboard-nav');
  Focus.uninstall();
  Element.prototype.scrollIntoView = vi.fn();
  vi.clearAllMocks();
  // clearAllMocks clears calls but not implementations; re-establish the default
  // return so a prior test's mockReturnValue override doesn't leak (order-safety).
  storageMock.getResumeList.mockReturnValue([]);
  storageMock.getResume.mockReturnValue(null);
  storageMock.getCatalogSort.mockReturnValue({ by: 'default', direction: 'asc' });
  storageMock.setCatalogSort.mockReturnValue(true);
  watchlistState.entries = [];
  watchlistState.marks = {};
  container = document.createElement('div');
  document.body.appendChild(container);
});

// A leftover container keeps its views in the document, and every later key
// would walk their nodes too.
afterEach(() => {
  container.remove();
});

async function openWith(cats = [{ id: '1', name: 'Cat A' }], streams = [vod('10', 'Movie One')]) {
  catalogMock.loadVodCategories.mockResolvedValue(cats);
  catalogMock.loadVodStreams.mockResolvedValue(streams);
  const handlers = { onRevealTabBar: vi.fn(), onBack: vi.fn(), onPlayVod: vi.fn() };
  const view = new Movies(container, handlers);
  Focus.setBase(() => view.focusScope);
  await view.open(account);
  return { view, handlers };
}

const microtasks = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

// The way to a category without a rail: All Categories, then its sidebar row.
async function openFromSidebar(view: Movies, id: string): Promise<void> {
  container.querySelector<HTMLElement>('[data-all-categories]')!
    .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  view.handleAction('select');
  await microtasks();
  container.querySelector<HTMLElement>(`[data-sidebar-key="side:c:${id}"]`)!
    .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  view.handleAction('select');
  await microtasks();
}

describe('Movies browse + grid', () => {
  it('shows a tile\'s poster alone, with the initial only for a title without one', async () => {
    await openWith(undefined, [{ ...vod('10', 'Movie One'), poster: 'http://host/p.jpg' }, vod('11', 'Bare')]);
    const posterTile = container.querySelector('.catalog-tile[data-item-id="10"] .catalog-poster-wrap')!;
    expect(posterTile.querySelector('img.catalog-poster')?.getAttribute('src')).toBe('http://host/p.jpg');
    expect(posterTile.querySelector('.catalog-poster-empty')).toBeNull();
    expect(container.querySelector('.catalog-tile[data-item-id="11"] .catalog-poster-empty')?.textContent).toBe('B');
  });

  describe('collection management', () => {
    function savedTitles(count: number): void {
      watchlistState.entries = Array.from({ length: count }, (_, i) => ({
        accountId: 'x1', kind: 'vod', itemId: `m${i}`, name: `Title ${i}`,
        poster: '', rating: '', categoryId: '1', containerExtension: 'mp4', addedAt: count - i,
      }));
    }

    it('returns from detail to the same resume title after it moves to the front', async () => {
      const entries = ['10', '11', '12'].map((itemId, i) => ({
        accountId: 'x1', kind: 'vod', itemId, name: `Title ${i}`, poster: '', ext: 'mp4',
        position: 100, duration: 600, updatedAt: 3 - i,
      }));
      storageMock.getResumeList.mockReturnValue(entries);
      catalogMock.loadVodInfo.mockResolvedValue(null);
      const { view } = await openWith();
      container.querySelector<HTMLElement>('[data-collection-manage="continue"]')!.click();
      pressKey(view, 'back');
      const title = container.querySelector<HTMLElement>('.catalog-layer-grid [data-item-id="11"]')!;
      title.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      await Promise.resolve();
      storageMock.getResumeList.mockReturnValue([entries[1], entries[0], entries[2]]);
      pressKey(view, 'back');
      expect(container.querySelector('.catalog-layer-grid .focused')?.getAttribute('data-item-id')).toBe('11');
    });

    it('leaves a managed collection grid where the wheel stops it', async () => {
      savedTitles(80);
      const { view } = await openWith();
      container.querySelector<HTMLElement>('[data-collection-manage="watchlist"]')!.click();
      expect(view.focusScope.surface).toBe('movies.catalog:manage');
      vi.useFakeTimers();
      try {
        const grid = container.querySelector<HTMLElement>('.catalog-layer-grid .catalog-grid.catalog-managing')!;
        const track = grid.querySelector<HTMLElement>('.catalog-grid-track')!;
        let top = 0;
        Object.defineProperty(grid, 'scrollTop', {
          configurable: true, get: () => top, set: (value: number) => { top = value; },
        });
        Object.defineProperty(grid, 'clientHeight', { value: 900, configurable: true });
        grid.getBoundingClientRect = () => ({ top: 0 } as DOMRect);
        track.getBoundingClientRect = () => ({ top: 180 - top } as DOMRect);
        const reveal = vi.mocked(Element.prototype.scrollIntoView);
        // Wheel steps shorter than half a row, each settling before the next,
        // from above the first row, mid-grid, both ways, and near the end.
        const stops = [80, 160, 240, 320, 240, 400, 700, 620, 1000, 920, 1000, 4300, 4380, 4300];
        for (const stop of stops) {
          top = stop;
          grid.dispatchEvent(new Event('scroll', { bubbles: true }));
          vi.advanceTimersByTime(250);
          expect(top).toBe(stop);
          // The pointer at rest hovers what slid under it; that never scrolls.
          const remove = grid.querySelector<HTMLElement>('[data-collection-action="remove"]')!;
          remove.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
          Focus.flush();
          vi.advanceTimersByTime(250);
          expect(top).toBe(stop);
        }
        expect(reveal).not.toHaveBeenCalled();
        expect(grid.querySelectorAll('.focused')).toHaveLength(1);

        // The D-pad still brings its pick into view.
        top = 80;
        grid.dispatchEvent(new Event('scroll', { bubbles: true }));
        vi.advanceTimersByTime(250);
        grid.querySelector<HTMLElement>('[data-grid-index="0"] [data-collection-action="remove"]')!
          .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
        for (let row = 0; row < 3; row++) pressKey(view, 'down');
        expect(top).toBeGreaterThan(180 + 395);
        expect(grid.querySelectorAll('.focused')).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('brings Manage into view when Back ends managing a grid scrolled down', async () => {
      savedTitles(80);
      const { view } = await openWith();
      container.querySelector<HTMLElement>('[data-collection-manage="watchlist"]')!.click();
      const grid = container.querySelector<HTMLElement>('.catalog-layer-grid .catalog-grid.catalog-managing')!;
      const track = grid.querySelector<HTMLElement>('.catalog-grid-track')!;
      let top = 0;
      Object.defineProperty(grid, 'scrollTop', {
        configurable: true, get: () => top, set: (value: number) => { top = value; },
      });
      Object.defineProperty(grid, 'clientHeight', { value: 900, configurable: true });
      grid.getBoundingClientRect = () => ({ top: 0 } as DOMRect);
      track.getBoundingClientRect = () => ({ top: 180 - top } as DOMRect);
      grid.querySelector<HTMLElement>('[data-grid-index="0"] [data-collection-action="remove"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      for (let row = 0; row < 4; row++) pressKey(view, 'down');
      expect(top).toBeGreaterThan(180);

      pressKey(view, 'back');
      expect(container.querySelector('.catalog-layer-grid .focused')?.getAttribute('data-collection-action')).toBe('manage');
      expect(top).toBe(0);
    });

    it('caps collection previews and opens a counted virtual grid without sorting controls', async () => {
      savedTitles(200);
      const { view } = await openWith();
      const rail = container.querySelector('[data-rail-key="watchlist"]')!;
      expect(rail.querySelectorAll('.catalog-tile:not(.catalog-see-all)')).toHaveLength(20);
      const seeAll = rail.querySelector<HTMLElement>('[data-collection-see-all]')!;
      expect(seeAll.textContent).toContain('200 movies');
      seeAll.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      view.handleAction('select');
      const grid = container.querySelector('.catalog-layer-grid')!;
      expect(grid.querySelector('.catalog-grid-title')?.textContent).toContain('200 movies');
      expect(grid.querySelector('.catalog-sort')).toBeNull();
      expect(grid.querySelectorAll('.catalog-tile').length).toBeLessThan(50);
    });

    it('makes only removal buttons actionable and keeps focus on the surviving neighbor', async () => {
      savedTitles(3);
      const { view } = await openWith();
      const manage = container.querySelector<HTMLElement>('[data-collection-manage="watchlist"]')!;
      expect(manage).not.toBeNull();
      manage.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      const grid = container.querySelector('.catalog-layer-grid')!;
      expect(grid.querySelector('.catalog-tile')?.hasAttribute('data-focusable')).toBe(false);
      const buttons = grid.querySelectorAll<HTMLElement>('[data-collection-action="remove"]');
      expect(buttons).toHaveLength(3);
      buttons[1].dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      expect(storageMock.removeWatchlist).toHaveBeenCalledExactlyOnceWith('x1', 'vod', 'm1');
      expect(grid.querySelector('.catalog-remove-mark.focused')?.getAttribute('data-key')).toBe('w:m2');
      pressKey(view, 'back');
      expect(grid.querySelector('.catalog-managing')).toBeNull();
      expect(grid.querySelector('.catalog-sort')).toBeNull();
      pressKey(view, 'back');
      expect(container.querySelector('.catalog-layer-browse')?.classList.contains('catalog-layer-hidden')).toBe(false);
      expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'watchlist', 'manage:watchlist']));
    });

    it('returns to browse with a valid focus after removing the final title', async () => {
      savedTitles(1);
      const { view } = await openWith();
      const manage = container.querySelector<HTMLElement>('[data-collection-manage="watchlist"]')!;
      expect(manage).not.toBeNull();
      manage.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      const remove = container.querySelector<HTMLElement>('[data-collection-action="remove"]')!;
      remove.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      expect(container.querySelector('[data-rail-key="watchlist"]')).toBeNull();
      expect(container.querySelector('.catalog-layer-grid')?.textContent).toBe('');
      expect(container.querySelector('.catalog-layer-browse .focused')).not.toBeNull();
    });

    it.each(['continue', 'watchlist'] as const)(
      'leaves the %s collection after its final title is removed from detail',
      async (kind) => {
        const entry: ResumeEntry = {
          accountId: 'x1', kind: 'vod', itemId: 'm0', name: 'Title 0', poster: '', ext: 'mp4',
          position: 100, duration: 600, updatedAt: 1,
        };
        if (kind === 'watchlist') savedTitles(1);
        else {
          storageMock.getResumeList.mockReturnValue([entry]);
          storageMock.getResume.mockReturnValue(entry);
          storageMock.clearResume.mockImplementationOnce(() => {
            storageMock.getResumeList.mockReturnValue([]);
            storageMock.getResume.mockReturnValue(null);
          });
        }
        catalogMock.loadVodInfo.mockResolvedValue(null);
        const { view } = await openWith();
        container.querySelector<HTMLElement>(`[data-collection-manage="${kind}"]`)!.click();
        pressKey(view, 'back');
        const tile = container.querySelector<HTMLElement>('.catalog-layer-grid .catalog-tile[data-focusable]')!;
        tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
        pressKey(view, 'select');
        await Promise.resolve();
        const remove = container.querySelector<HTMLElement>(
          `[data-action="${kind === 'continue' ? 'remove-resume' : 'watchlist'}"]`,
        )!;
        remove.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
        pressKey(view, 'select');
        if (kind === 'continue') expect(storageMock.clearResume).toHaveBeenCalledWith('x1', 'vod', 'm0');
        else expect(watchlistState.entries).toHaveLength(0);
        pressKey(view, 'back');
        expect(container.querySelector('.catalog-layer-grid')?.textContent).toBe('');
        expect(container.querySelector(`[data-rail-key="${kind}"]`)).toBeNull();
        expect(container.querySelector('.catalog-layer-browse .focused')).not.toBeNull();
      },
    );

    it('counts and clears only visible titles, without revealing or deleting concealed ones', async () => {
      savedTitles(22);
      const concealed = vi.spyOn(ParentalControlService, 'isConcealed').mockImplementation(
        request => request.target.kind === 'vod-item' && request.target.itemId === 'm0');
      try {
        await openWith();
        const rail = container.querySelector('[data-rail-key="watchlist"]')!;
        expect(rail.querySelector('.catalog-see-all-count')?.textContent).toBe('21 movies');
        rail.querySelector<HTMLElement>('[data-collection-manage]')!.click();
        container.querySelector<HTMLElement>('[data-collection-action="clear"]')!.click();
        document.querySelector<HTMLElement>('.confirmation-prompt:not(.hidden) [data-confirm-action="confirm"]')!.click();
        expect(watchlistState.entries.map(entry => entry.itemId)).toEqual(['m0']);
        expect(container.querySelector('[data-rail-key="watchlist"]')).toBeNull();
      } finally {
        concealed.mockRestore();
      }
    });
  });

  describe('catalog sorting', () => {
    const streams = () => [
      { ...vod('10', 'Title 10'), rating: '5', addedAt: 1000, year: 2001 },
      { ...vod('2', 'Title 2'), rating: '9', addedAt: 3000, year: 2003 },
      { ...vod('1', 'Title 1'), rating: '7', addedAt: 2000, year: 2002 },
    ];
    const browse = () => container.querySelector<HTMLElement>('.catalog-layer-browse')!;
    const order = (root = browse()) => Array.from(
      root.querySelectorAll<HTMLElement>('[data-rail-key="cat:1"] .catalog-tile[data-item-id]'),
    ).map(el => el.dataset.itemId);
    function choose(by: string, root = browse()): void {
      root.querySelector<HTMLElement>('.dropdown-trigger')!.click();
      root.querySelector<HTMLElement>(`[data-dropdown-value="${by}"]`)!.click();
    }

    it('keeps server order and hides directions until a field is selected', async () => {
      await openWith(undefined, streams());
      expect(order()).toEqual(['10', '2', '1']);
      expect(browse().querySelector('[role="radiogroup"]')).toBeNull();
    });

    it('sorts the complete category before slicing the preview and restores server order', async () => {
      const items = Array.from({ length: 30 }, (_, i) => vod(String(30 - i), `Title ${30 - i}`));
      const original = items.slice();
      await openWith(undefined, items);
      choose('name');
      expect(order()).toEqual(Array.from({ length: 20 }, (_, i) => String(i + 1)));
      expect(items).toEqual(original);
      expect(storageMock.setCatalogSort).toHaveBeenLastCalledWith('vod', { by: 'name', direction: 'asc' });
      choose('default');
      expect(order()).toEqual(original.slice(0, 20).map(item => item.streamId));
      expect(browse().querySelector('[role="radiogroup"]')).toBeNull();
    });

    it('keeps direction selection separate from focus', async () => {
      const { view } = await openWith(undefined, streams());
      choose('name');
      const desc = browse().querySelector<HTMLElement>('[data-sort-direction="desc"]')!;
      const asc = browse().querySelector<HTMLElement>('[data-sort-direction="asc"]')!;
      expect(asc.getAttribute('role')).toBe('radio');
      expect(asc.getAttribute('aria-checked')).toBe('true');
      expect(desc.getAttribute('aria-checked')).toBe('false');
      desc.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      expect(asc.classList.contains('active')).toBe(true);
      expect(desc.classList.contains('active')).toBe(false);
      expect(order()).toEqual(['1', '2', '10']);
      view.handleAction('select');
      expect(order()).toEqual(['10', '2', '1']);
      expect(browse().querySelector('[data-sort-direction="desc"]')?.getAttribute('aria-checked')).toBe('true');
      expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', '', 'sort-direction:name:desc']));
    });

    it('rebuilds the direction buttons when the field changes so no highlight fades out', async () => {
      await openWith(undefined, streams());
      choose('name');
      const nameAsc = browse().querySelector<HTMLElement>('[data-sort-direction="asc"]')!;
      expect(nameAsc.classList.contains('active')).toBe(true);
      choose('added');
      const addedAsc = browse().querySelector<HTMLElement>('[data-sort-direction="asc"]')!;
      expect(addedAsc).not.toBe(nameAsc);
      expect(addedAsc.classList.contains('active')).toBe(false);
      expect(browse().querySelector('[data-sort-direction="desc"]')?.classList.contains('active')).toBe(true);
    });

    it('selecting the same field or direction never silently reverses it', async () => {
      await openWith(undefined, streams());
      choose('name');
      browse().querySelector<HTMLElement>('[data-sort-direction="desc"]')!.click();
      storageMock.setCatalogSort.mockClear();
      choose('name');
      browse().querySelector<HTMLElement>('[data-sort-direction="desc"]')!.click();
      expect(order()).toEqual(['10', '2', '1']);
      expect(storageMock.setCatalogSort).not.toHaveBeenCalled();
    });

    it.each(['added', 'rating', 'year'])('starts %s descending and permits ascending', async by => {
      await openWith(undefined, streams());
      choose(by);
      expect(order()).toEqual(['2', '1', '10']);
      expect(storageMock.setCatalogSort).toHaveBeenLastCalledWith('vod', { by, direction: 'desc' });
      browse().querySelector<HTMLElement>('[data-sort-direction="asc"]')!.click();
      expect(order()).toEqual(['10', '1', '2']);
      expect(storageMock.setCatalogSort).toHaveBeenLastCalledWith('vod', { by, direction: 'asc' });
    });

    it('leaves Continue Watching and Watchlist in their own order', async () => {
      storageMock.getResumeList.mockReturnValue([
        { accountId: 'x1', kind: 'vod', itemId: '10', name: 'Title 10', poster: '', ext: 'mp4', position: 100, duration: 600, updatedAt: 3 },
        { accountId: 'x1', kind: 'vod', itemId: '1', name: 'Title 1', poster: '', ext: 'mp4', position: 100, duration: 600, updatedAt: 2 },
      ]);
      watchlistState.entries = ['10', '1'].map(itemId => ({
        accountId: 'x1', kind: 'vod', itemId, name: `Title ${itemId}`,
        poster: '', rating: '', categoryId: '1', containerExtension: 'mp4', addedAt: 1,
      }));
      const { view } = await openWith(undefined, streams());
      const rows = Array.from(browse().querySelector('.catalog-rails-body')!.children);
      expect(rows.map(row => row.classList.contains('catalog-sort') ? 'sort'
        : row.classList.contains('catalog-entry-row') ? 'entry' : row.getAttribute('data-rail-key')))
        .toEqual(['entry', 'continue', 'watchlist', 'sort', 'cat:1']);
      const special = () => ['continue', 'watchlist'].map(key =>
        browse().querySelector(`[data-rail-key="${key}"]`)!.textContent);
      const before = special();
      choose('name');
      expect(order()).toEqual(['1', '2', '10']);
      expect(special()).toEqual(before);
      browse().querySelector<HTMLElement>('.catalog-sort .dropdown-trigger')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'down');
      expect(browse().querySelector('.focused')?.closest('[data-rail-key]')?.getAttribute('data-rail-key'))
        .toBe('cat:1');
      pressKey(view, 'up');
      expect(browse().querySelector('[data-rail-see-all].focused')).not.toBeNull();
      pressKey(view, 'up');
      expect(browse().querySelector('.catalog-sort .focused')).not.toBeNull();
      pressKey(view, 'down');
      expect(browse().querySelector('.focused')?.closest('[data-rail-key]')?.getAttribute('data-rail-key'))
        .toBe('cat:1');
    });

    it('does not show category sorting when only a saved collection is available', async () => {
      storageMock.getResumeList.mockReturnValue([
        { accountId: 'x1', kind: 'vod', itemId: '10', name: 'Title 10', poster: '', ext: 'mp4',
          position: 100, duration: 600, updatedAt: 3 },
      ]);
      await openWith([], []);
      expect(browse().querySelector('[data-rail-key="continue"]')).not.toBeNull();
      expect(browse().querySelector('.catalog-sort')).toBeNull();
    });

    it('keeps the old order, label, and scroll offset if saving the preference fails', async () => {
      await openWith(undefined, streams());
      const track = browse().querySelector<HTMLElement>('[data-rail-key="cat:1"] .catalog-rail-track')!;
      track.scrollLeft = 230;
      storageMock.setCatalogSort.mockReturnValue(false);
      choose('name');
      expect(order()).toEqual(['10', '2', '1']);
      expect(browse().querySelector('.dropdown-current')?.textContent).toBe('Default');
      expect(browse().querySelector('[role="radiogroup"]')).toBeNull();
      expect(track.scrollLeft).toBe(230);
    });

    it.each([true, false])('resets other browse rails after a grid sort only when saving succeeds: %s', async saved => {
      const items = Array.from({ length: 30 }, (_, i) => vod(String(30 - i), `Title ${30 - i}`));
      const { view } = await openWith([
        { id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' },
      ], items);
      const track = browse().querySelector<HTMLElement>('[data-rail-key="cat:2"] .catalog-rail-track')!;
      track.scrollLeft = 230;
      const seeAll = browse().querySelector<HTMLElement>('.catalog-see-all[data-category-id="1"]')!;
      seeAll.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      await Promise.resolve();
      storageMock.setCatalogSort.mockReturnValue(saved);
      choose('name', container.querySelector<HTMLElement>('.catalog-layer-grid')!);
      pressKey(view, 'back');
      expect(track.scrollLeft).toBe(saved ? 0 : 230);
      expect(order()[0]).toBe(saved ? '1' : '30');
      expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:1', 'all:1']));
    });

    it('applies the current order to newly loaded categories and preserves it on Back', async () => {
      const cats = Array.from({ length: 7 }, (_, i) => ({ id: String(i + 1), name: `Cat ${i + 1}` }));
      const { view } = await openWith(cats, streams());
      choose('name');
      browse().querySelector<HTMLElement>('[data-sort-direction="desc"]')!.click();
      catalogMock.loadVodStreams.mockResolvedValue([
        vod('1', 'Title 1', '7'), vod('10', 'Title 10', '7'), vod('2', 'Title 2', '7'),
      ]);
      await openFromSidebar(view, '7');
      const grid = container.querySelector<HTMLElement>('.catalog-layer-grid')!;
      expect(Array.from(grid.querySelectorAll<HTMLElement>('.catalog-tile'))
        .map(el => el.dataset.itemId)).toEqual(['10', '2', '1']);
      choose('name', grid);
      expect(grid.querySelector('[data-sort-direction="desc"]')?.getAttribute('aria-checked')).toBe('true');
      view.handleAction('back');
      expect(order()).toEqual(['10', '2', '1']);
      expect(browse().querySelector('[data-sort-direction="desc"]')?.getAttribute('aria-checked')).toBe('true');
    });

    it('restores the persisted movie preference when reopening', async () => {
      storageMock.getCatalogSort.mockReturnValue({ by: 'rating', direction: 'asc' });
      await openWith(undefined, streams());
      expect(storageMock.getCatalogSort).toHaveBeenCalledWith('vod');
      expect(order()).toEqual(['10', '1', '2']);
      expect(browse().querySelector('.dropdown-current')?.textContent).toBe('Rating');
      expect(browse().querySelector('[data-sort-direction="asc"]')?.getAttribute('aria-checked')).toBe('true');
    });
  });

  it('renders a rail per preloaded category with poster tiles', async () => {
    await openWith([{ id: '1', name: 'Cat A' }], [vod('10', 'Movie One')]);
    expect(container.querySelector('.catalog-rail-title')?.textContent).toContain('Cat A');
    expect(container.querySelector('.catalog-tile[data-item-id="10"]')?.textContent).toContain('Movie One');
  });

  describe('hero backdrop', () => {
    const tmdb = 'https://image.tmdb.org/t/p/original/b.jpg';
    const images: Array<{ url: string; onload: (() => void) | null; onerror: (() => void) | null }> = [];
    const image = (url: string) => images.find((img) => img.url === url);
    beforeEach(() => {
      images.length = 0;
      vi.stubGlobal('Image', class {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        url = '';
        set src(value: string) { this.url = value; images.push(this); }
        removeAttribute(name: string) { if (name === 'src') this.removed = true; }
        removed = false;
      });
    });
    afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

    const m1 = () => ({ ...vod('10', 'Movie One'), poster: 'http://host/p1.jpg', backdrop: 'http://host/b1.jpg' });
    const m2 = () => ({ ...vod('11', 'Movie Two'), poster: 'http://host/p2.jpg', backdrop: 'http://host/b2.jpg' });
    const hover = (id: string) => container.querySelector(`.catalog-tile[data-item-id="${id}"]`)!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));

    it('swaps the poster for the backdrop once focus has rested and it loads', async () => {
      vi.useFakeTimers();
      await openWith([{ id: '1', name: 'Cat A' }], [m1(), m2()]);
      hover('10');
      const hero = container.querySelector<HTMLElement>('.catalog-hero')!;
      expect(hero.style.backgroundImage).toContain('p1.jpg');
      vi.advanceTimersByTime(400);
      image('http://host/b1.jpg')!.onload!();
      expect(hero.style.backgroundImage).toContain('b1.jpg');
    });

    it('keeps a backdrop the hero showed again ahead of older art', async () => {
      vi.useFakeTimers();
      const limits = CONFIG.XTREAM as { ART_CACHE_MAX_ITEMS: number };
      const cap = limits.ART_CACHE_MAX_ITEMS;
      limits.ART_CACHE_MAX_ITEMS = 3;
      try {
        const ids = ['10', '11', '12', '13'];
        await openWith([{ id: '1', name: 'Cat A' }], ids.map(id =>
          ({ ...vod(id, `Movie ${id}`), poster: `http://host/p${id}.jpg`, backdrop: `http://host/b${id}.jpg` })));
        const rest = (id: string) => {
          hover(id);
          vi.advanceTimersByTime(400);
          image(`http://host/b${id}.jpg`)!.onload!();
        };
        rest('10'); rest('11'); rest('12');
        hover('10');
        rest('13');
        hover('10');
        expect(container.querySelector<HTMLElement>('.catalog-hero')!.style.backgroundImage).toContain('b10.jpg');
      } finally {
        limits.ART_CACHE_MAX_ITEMS = cap;
      }
    });

    it('keeps the hero\'s wait running through a re-render of the same hero', async () => {
      vi.useFakeTimers();
      const { view } = await openWith([{ id: '1', name: 'Cat A' }], [m1(), m2()]);
      hover('11');
      vi.advanceTimersByTime(300);
      view.refreshPlaybackState();
      vi.advanceTimersByTime(100);
      expect(images.map((img) => img.url)).toContain('http://host/b2.jpg');
    });

    it('starts no backdrop download for a tile focus only passes over', async () => {
      vi.useFakeTimers();
      await openWith([{ id: '1', name: 'Cat A' }], [m1(), m2()]);
      hover('10');
      vi.advanceTimersByTime(100);
      hover('11');
      vi.advanceTimersByTime(400);
      expect(images.map((img) => img.url)).toEqual(['http://host/b2.jpg']);
    });

    it('reuses the tile thumbnail in the hero but loads the original poster for details', async () => {
      catalogMock.loadVodInfo.mockResolvedValue(null);
      const { view } = await openWith(undefined, [{ ...vod('10', 'Alpha'), poster: tmdb }]);
      hover('10');
      const thumbnail = tmdb.replace('/original/', '/w342/');
      expect(container.querySelector('.catalog-tile img')?.getAttribute('src')).toBe(thumbnail);
      expect(container.querySelector<HTMLElement>('.catalog-hero')!.style.backgroundImage).toContain(thumbnail);
      pressKey(view, 'select');
      await microtasks();
      image(tmdb)!.onload!();
      expect(container.querySelector('.detail-poster-art img')?.getAttribute('src')).toBe(tmdb);
    });

    it('tries the original poster once when the thumbnail fails, including the focused hero', async () => {
      await openWith(undefined, [{ ...vod('10', 'Alpha'), poster: tmdb }]);
      hover('10');
      const tile = container.querySelector<HTMLImageElement>('.catalog-tile img')!;
      tile.dispatchEvent(new Event('error'));
      expect(tile.getAttribute('src')).toBe(tmdb);
      expect(tile.style.display).not.toBe('none');
      expect(container.querySelector<HTMLElement>('.catalog-hero')!.style.backgroundImage).toContain(tmdb);
      tile.dispatchEvent(new Event('error'));
      expect(tile.style.display).toBe('none');
    });

    it('keeps mounted poster fallbacks across a render even when they exceed the art cache limit', async () => {
      const limits = CONFIG.XTREAM as { ART_CACHE_MAX_ITEMS: number };
      const cap = limits.ART_CACHE_MAX_ITEMS;
      limits.ART_CACHE_MAX_ITEMS = 1;
      try {
        const posters = [tmdb, tmdb.replace('b.jpg', 'c.jpg')];
        const { view } = await openWith(undefined, posters.map((poster, i) => ({
          ...vod(String(i), `Movie ${String(i)}`), poster,
        })));
        const tiles = () => Array.from(container.querySelectorAll<HTMLImageElement>('.catalog-tile img'));
        for (const img of tiles()) img.dispatchEvent(new Event('error'));
        view.refreshPlaybackState();
        expect(tiles().map(img => img.src)).toEqual(posters);
      } finally {
        limits.ART_CACHE_MAX_ITEMS = cap;
      }
    });

    it('opens a detail on the hero\'s compact backdrop while the original loads', async () => {
      catalogMock.loadVodInfo.mockReturnValue(new Promise(() => {}));
      vi.useFakeTimers();
      const { view } = await openWith([{ id: '1', name: 'Cat A' }], [m1(), { ...m2(), backdrop: tmdb }]);
      hover('11');
      vi.advanceTimersByTime(400);
      image('https://image.tmdb.org/t/p/w1280/b.jpg')!.onload!();
      pressKey(view, 'select');
      const backdrop = () => container.querySelector<HTMLElement>('.detail-backdrop')!.style.backgroundImage;
      expect(backdrop()).toContain('w1280/b.jpg');
      image(tmdb)!.onload!();
      expect(backdrop()).toContain('original/b.jpg');
    });

    it('keeps the compact backdrop when the original fails', async () => {
      catalogMock.loadVodInfo.mockResolvedValue(null);
      vi.useFakeTimers();
      const { view } = await openWith([{ id: '1', name: 'Cat A' }],
        [m1(), { ...m2(), poster: 'http://host/p2.jpg', backdrop: tmdb }]);
      hover('11');
      vi.advanceTimersByTime(400);
      image('https://image.tmdb.org/t/p/w1280/b.jpg')!.onload!();
      pressKey(view, 'select');
      await Promise.resolve(); await Promise.resolve();
      image(tmdb)!.onerror!();
      image('http://host/p2.jpg')?.onload?.();
      expect(container.querySelector<HTMLElement>('.detail-backdrop')!.style.backgroundImage).toContain('w1280/b.jpg');
      expect(container.querySelector('.detail-poster-art')).toBeNull();
    });

    it('starts no hero backdrop download once a detail has opened', async () => {
      catalogMock.loadVodInfo.mockReturnValue(new Promise(() => {}));
      vi.useFakeTimers();
      const { view } = await openWith(undefined, [m1(), {
        ...m2(), poster: tmdb.replace('b.jpg', 'p.jpg'), backdrop: tmdb,
      }]);
      hover('11');
      pressKey(view, 'select');
      container.querySelector('[data-item-id="11"] img')!.dispatchEvent(new Event('error'));
      vi.advanceTimersByTime(400);
      expect(images.map((img) => img.url)).not.toContain('https://image.tmdb.org/t/p/w1280/b.jpg');
    });

    it('does not paint a backdrop that loads after focus moved on', async () => {
      vi.useFakeTimers();
      await openWith([{ id: '1', name: 'Cat A' }], [m1(), m2()]);
      hover('10');
      vi.advanceTimersByTime(400);
      hover('11');
      image('http://host/b1.jpg')!.onload!();
      expect(container.querySelector<HTMLElement>('.catalog-hero')!.style.backgroundImage).toContain('p2.jpg');
    });
  });

  it('updates the hero title and backdrop to the focused movie', async () => {
    const m1 = { accountId: 'x1', streamId: '10', name: 'Movie One', poster: 'http://host/p1.jpg', rating: '', categoryId: '1', containerExtension: 'mp4' };
    const m2 = { accountId: 'x1', streamId: '11', name: 'Movie Two', poster: 'http://host/p2.jpg', rating: '', categoryId: '1', containerExtension: 'mp4' };
    await openWith([{ id: '1', name: 'Cat A' }], [m1, m2]);
    const hero = container.querySelector<HTMLElement>('.catalog-hero')!;
    const title = () => container.querySelector('.catalog-hero-title')?.textContent;

    container.querySelector('.catalog-tile[data-item-id="11"]')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    expect(title()).toBe('Movie Two');
    expect(hero.style.backgroundImage).toContain('p2.jpg');

    container.querySelector('.catalog-tile[data-item-id="10"]')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    expect(title()).toBe('Movie One');
    expect(hero.style.backgroundImage).toContain('p1.jpg');
  });

  it('shows a Continue rail from the resume list', async () => {
    const { StorageService } = await import('../services/storage-service');
    (StorageService.getResumeList as ReturnType<typeof vi.fn>).mockReturnValue([
      { accountId: 'x1', kind: 'vod', itemId: '10', name: 'Movie One', poster: '', ext: 'mp4', position: 100, duration: 6000, updatedAt: 1 },
    ]);
    await openWith();
    expect(container.textContent).toContain('Continue Watching');
  });

  it('shows a Watchlist rail from stored movie snapshots', async () => {
    watchlistState.entries = [{
      accountId: 'x1', kind: 'vod', itemId: '42', name: 'Saved Movie', poster: '',
      rating: '', categoryId: '9', containerExtension: 'mkv', addedAt: 2,
    }];
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
      poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    const { view } = await openWith();
    expect(container.textContent).toContain('Watchlist');
    const tile = container.querySelector('.catalog-tile[data-item-id="42"]') as HTMLElement;
    expect(tile.textContent).toContain('Saved Movie');
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); await Promise.resolve();
    expect(container.querySelector('.movies-detail')?.textContent).toContain('Saved Movie');
  });

  it('queues only the movies after one launched from the Watchlist rail', async () => {
    watchlistState.entries = [
      {
        accountId: 'x1', kind: 'vod', itemId: '42', name: 'Saved Movie One', poster: '',
        rating: '', categoryId: '9', containerExtension: 'mp4', addedAt: 2,
      },
      {
        accountId: 'x1', kind: 'vod', itemId: '43', name: 'Saved Movie Two', poster: '',
        rating: '', categoryId: '9', containerExtension: 'mkv', addedAt: 1,
      },
    ];
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
      poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    const { view, handlers } = await openWith();
    const tile = container.querySelector('[data-watchlist-item="42"]') as HTMLElement;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); await Promise.resolve();
    const play = container.querySelector('[data-action="play"]') as HTMLElement;
    play.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onPlayVod).toHaveBeenCalledWith(expect.objectContaining({
      itemId: '42',
      watchlistQueue: [
        expect.objectContaining({
          itemId: '43',
          title: 'Saved Movie Two',
          url: 'http://host:8080/movie/u/p/43.mkv',
        }),
      ],
    }));
  });

  describe('playing from the phone', () => {
    const info = {
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
      poster: '', backdrop: '', rating: '', subtitles: [],
    };

    it('plays once the detail has loaded', async () => {
      catalogMock.loadVodInfo.mockResolvedValue(info);
      const { view, handlers } = await openWith();
      await view.openAndPlay(account, vod('10', 'Movie One'), vi.fn());
      expect(handlers.onPlayVod).toHaveBeenCalledTimes(1);
    });

    it('plays a title asked for twice only once, with the newer request\'s details', async () => {
      const resolvers: Array<(value: unknown) => void> = [];
      catalogMock.loadVodInfo.mockImplementation(() => new Promise((resolve) => { resolvers.push(resolve); }));
      const { view, handlers } = await openWith();
      const movie = vod('10', 'Movie One');
      const first = view.openAndPlay(account, movie, vi.fn());
      await microtasks();
      const second = view.openAndPlay(account, movie, vi.fn());
      await microtasks();
      expect(resolvers).toHaveLength(2);
      resolvers[0]({ ...info, subtitles: [{ id: 's1', name: 'Track 1', lang: 'l1', url: 'http://host/s1.srt' }] });
      await first;
      expect(handlers.onPlayVod).not.toHaveBeenCalled();
      resolvers[1]({ ...info, subtitles: [{ id: 's2', name: 'Track 2', lang: 'l2', url: 'http://host/s2.srt' }] });
      await second;
      expect(handlers.onPlayVod).toHaveBeenCalledTimes(1);
      expect(handlers.onPlayVod.mock.calls[0][0].subtitles).toEqual([{ id: 's2', name: 'Track 2', lang: 'l2', url: 'http://host/s2.srt' }]);
    });

    it('does not play once the viewer has left Movies while the detail loaded', async () => {
      let resolveInfo: (value: unknown) => void = () => undefined;
      catalogMock.loadVodInfo.mockReturnValue(new Promise((resolve) => { resolveInfo = resolve; }));
      const { view, handlers } = await openWith();
      const opening = view.openAndPlay(account, vod('10', 'Movie One'), vi.fn());
      await microtasks();
      view.deactivate();
      resolveInfo(info);
      await opening;
      expect(handlers.onPlayVod).not.toHaveBeenCalled();
    });

    it('does not play once the TV has moved on, by any path, while the detail loaded', async () => {
      let resolveInfo: (value: unknown) => void = () => undefined;
      catalogMock.loadVodInfo.mockReturnValue(new Promise((resolve) => { resolveInfo = resolve; }));
      const { view, handlers } = await openWith();
      let open = true;
      const opening = view.openAndPlay(account, vod('10', 'Movie One'), vi.fn(), () => open);
      await microtasks();
      // Blue to Settings, say: Movies never deactivates, but its view is gone.
      open = false;
      resolveInfo({
        plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
        poster: '', backdrop: '', rating: '', subtitles: [],
      });
      await opening;
      expect(handlers.onPlayVod).not.toHaveBeenCalled();
    });
  });

  describe('detail info landing late', () => {
    async function openSlowDetail() {
      let resolveInfo: (info: unknown) => void = () => undefined;
      catalogMock.loadVodInfo.mockReturnValue(new Promise((resolve) => { resolveInfo = resolve; }));
      const { view, handlers } = await openWith();
      container.querySelector('.catalog-tile[data-item-id="10"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      view.handleAction('select');
      const detail = () => container.querySelector('.catalog-layer:not(.catalog-layer-hidden)')!;
      expect(detail().querySelector('.focused')).not.toBeNull();
      const land = async () => {
        resolveInfo({
          plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
          poster: '', backdrop: '', rating: '', subtitles: [],
        });
        await Promise.resolve(); await Promise.resolve();
      };
      return { view, handlers, detail, land };
    }

    it('leaves the ring off a button the pointer left, for the next key to reveal', async () => {
      const { view, detail, land } = await openSlowDetail();
      const button = detail().querySelector<HTMLElement>('.focused')!;
      button.dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));
      await land();
      expect(detail().querySelector('.focused')).toBeNull();
      view.handleAction('down');
      expect(detail().querySelector('.focused')?.getAttribute('data-key'))
        .toBe(button.getAttribute('data-key'));
    });
  });

  describe('category filters and marks', () => {
    const titles = [
      { ...vod('10', 'Alpha One'), genre: 'g1, g2' },
      { ...vod('11', 'Bravo'), genre: 'g2' },
      { ...vod('12', 'Charlie One'), genre: 'g3' },
    ];
    const names = () => Array.from(container.querySelectorAll('.catalog-grid .catalog-tile-name'))
      .map(el => el.textContent);
    async function openGrid() {
      catalogMock.loadVodInfo.mockResolvedValue(null);
      const opened = await openWith([{ id: '1', name: 'Cat A' }], titles);
      container.querySelector<HTMLElement>('.catalog-see-all[data-category-id="1"], [data-rail-see-all][data-category-id="1"]')
        ?.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      opened.view.focusScope.track(JSON.stringify(['browse', 'cat:1', 'all:1']));
      (opened.view as unknown as { openGrid(id: string): Promise<void> }).openGrid('1');
      for (let i = 0; i < 4; i++) await Promise.resolve();
      return opened;
    }
    function pickOption(view: Movies, dropdownId: string, value: string) {
      // jsdom's selector engine misreads an attribute value of "hidden".
      const option = Array.from(container.querySelectorAll<HTMLElement>(`#${dropdownId} [data-dropdown-value]`))
        .find(el => el.dataset.dropdownValue === value)!;
      view.focusScope.track(JSON.stringify(['grid', '', option.getAttribute('data-key')]));
      view.handleAction('select');
    }

    it('filters a category by genre, by watched state, and by a search in it', async () => {
      watchlistState.marks['vod|11'] = { watched: true };
      const { view } = await openGrid();
      expect(names()).toEqual(['Alpha One', 'Bravo', 'Charlie One']);
      expect(container.querySelector('.catalog-tile[data-item-id="11"] .catalog-watched-badge')).not.toBeNull();
      const genres = Array.from(container.querySelectorAll('#movies-grid-genre .dropdown-option'))
        .map(el => el.textContent);
      expect(genres).toEqual(['All genres', 'g1', 'g2', 'g3']);

      // Options carry the genre's index: g1 is the second genre, "g2".
      pickOption(view, 'movies-grid-genre', 'g1');
      expect(names()).toEqual(['Alpha One', 'Bravo']);
      pickOption(view, 'movies-grid-show', 'unwatched');
      expect(names()).toEqual(['Alpha One']);
      pickOption(view, 'movies-grid-genre', 'all');
      pickOption(view, 'movies-grid-show', 'all');

      vi.useFakeTimers();
      try {
        const input = container.querySelector<HTMLInputElement>('.catalog-filter-input')!;
        input.value = 'one';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        vi.advanceTimersByTime(300);
      } finally {
        vi.useRealTimers();
      }
      expect(names()).toEqual(['Alpha One', 'Charlie One']);
      const input = container.querySelector<HTMLInputElement>('.catalog-filter-input')!;
      input.value = 'zz';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      // Enter applies the search at once, without waiting out the typing delay.
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(names()).toEqual([]);
      expect(container.querySelector('.catalog-grid .catalog-hint')?.textContent).toBe('No titles match these filters.');
    });

    it('hides a title from its category until it is shown again from Hidden', async () => {
      const { view } = await openGrid();
      await view.openItem(account, titles[1], vi.fn());
      view.focusScope.track(JSON.stringify(['detail', '', 'hide']));
      view.handleAction('select');
      expect(storageMock.setCatalogMark).toHaveBeenCalledWith('x1', 'vod', '11', { hidden: true });
      expect(container.querySelector('.movies-detail [data-action="hide"]')?.textContent).toContain('Unhide');

      await view.open(account);
      expect(Array.from(container.querySelectorAll('[data-rail-key="cat:1"] .catalog-tile-name'))
        .map(el => el.textContent)).toEqual(['Alpha One', 'Charlie One']);
      await (view as unknown as { openGrid(id: string): Promise<void> }).openGrid('1');
      pickOption(view, 'movies-grid-show', 'hidden');
      expect(names()).toEqual(['Bravo']);
    });

    it('keeps the ring on the search box while it has the caret, then follows the pointer', async () => {
      await openGrid();
      const input = container.querySelector<HTMLInputElement>('.catalog-filter-input')!;
      input.focus();
      const tile = container.querySelector<HTMLElement>('.catalog-grid .catalog-tile[data-item-id="12"]')!;
      tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      Focus.flush();
      expect(tile.classList.contains('focused')).toBe(false);
      input.blur();
      Focus.flush();
      expect(tile.classList.contains('focused')).toBe(true);
    });

    it('keeps the ring where it was when something above takes the keys from the search box', async () => {
      const { view } = await openGrid();
      const input = container.querySelector<HTMLInputElement>('.catalog-filter-input')!;
      view.focusScope.track(JSON.stringify(['grid', '', 'filter-query']));
      view.handleAction('select');
      expect(document.activeElement).toBe(input);
      container.querySelector<HTMLElement>('.catalog-grid .catalog-tile[data-item-id="12"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      const before = view.focusScope.focusKey;
      const elsewhere = Focus.register({ id: scopeId('test.elsewhere'), root: document.body });
      Focus.push(elsewhere);
      Focus.flush();
      expect(document.activeElement).not.toBe(input);
      expect(view.focusScope.focusKey).toBe(before);
      Focus.pop(elsewhere);
    });

    it('forgets a control the pointer left while the search box had the caret, which keeps its ring', async () => {
      await openGrid();
      const input = container.querySelector<HTMLInputElement>('.catalog-filter-input')!;
      input.focus();
      input.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      Focus.flush();
      const tile = container.querySelector<HTMLElement>('.catalog-grid .catalog-tile[data-item-id="12"]')!;
      tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      tile.dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));
      input.dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));
      Focus.flush();
      expect(input.classList.contains('focused')).toBe(true);
      input.blur();
      Focus.flush();
      expect(tile.classList.contains('focused')).toBe(false);
    });

    it('applies a search the pointer left before it settled, even from a detail it opened', async () => {
      const { view } = await openGrid();
      vi.useFakeTimers();
      try {
        const input = container.querySelector<HTMLInputElement>('.catalog-filter-input')!;
        input.focus();
        input.value = 'one';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.blur();
        expect(names()).toEqual(['Alpha One', 'Charlie One']);
        input.focus();
        input.value = 'alpha';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        void view.openItem(account, titles[1], vi.fn());
        vi.advanceTimersByTime(300);
      } finally {
        vi.useRealTimers();
      }
      view.handleAction('back');
      expect(names()).toEqual(['Alpha One']);
      expect(container.querySelector<HTMLInputElement>('.catalog-filter-input')!.value).toBe('alpha');
    });

    it('offers the genres of hidden titles while Show lists them', async () => {
      watchlistState.marks['vod|11'] = { hidden: true };
      watchlistState.marks['vod|12'] = { hidden: true };
      const { view } = await openGrid();
      const genres = () => Array.from(container.querySelectorAll('#movies-grid-genre .dropdown-option'))
        .map(el => el.textContent);
      expect(genres()).toEqual(['All genres', 'g1', 'g2']);
      pickOption(view, 'movies-grid-show', 'hidden');
      expect(genres()).toEqual(['All genres', 'g2', 'g3']);
    });

    it('keeps See all on a rail whose hidden titles would otherwise leave no grid', async () => {
      watchlistState.marks['vod|12'] = { hidden: true };
      await openWith([{ id: '1', name: 'Cat A' }], titles);
      expect(container.querySelector('[data-rail-key="cat:1"] .catalog-see-all')).not.toBeNull();
      for (const title of titles) watchlistState.marks[`vod|${title.streamId}`] = { hidden: true };
      container.innerHTML = '';
      Focus.uninstall();
      await openWith([{ id: '1', name: 'Cat A' }], titles);
      expect(container.querySelector('[data-rail-key="cat:1"] .catalog-see-all')).not.toBeNull();
    });

    it('keeps the genre dropdown while its genre still filters the grid', async () => {
      const { view } = await openGrid();
      pickOption(view, 'movies-grid-genre', 'g2');
      expect(names()).toEqual(['Charlie One']);
      watchlistState.marks['vod|10'] = { hidden: true };
      watchlistState.marks['vod|11'] = { hidden: true };
      view.refreshPlaybackState();
      expect(names()).toEqual(['Charlie One']);
      expect(container.querySelector('#movies-grid-genre')).not.toBeNull();
    });

    it('keeps a ring on the filters when clearing the genre drops its dropdown', async () => {
      watchlistState.marks['vod|11'] = { hidden: true };
      const { view } = await openGrid();
      pickOption(view, 'movies-grid-genre', 'g1');
      pickOption(view, 'movies-grid-show', 'hidden');
      expect(names()).toEqual(['Bravo']);
      const all = Array.from(container.querySelectorAll<HTMLElement>('#movies-grid-genre [data-dropdown-value]'))
        .find(el => el.dataset.dropdownValue === 'all')!;
      view.focusScope.track(JSON.stringify(['grid', '', all.getAttribute('data-key')]));
      pressKey(view, 'select');
      expect(container.querySelector('#movies-grid-genre')).toBeNull();
      expect(view.focusScope.focusKey).toContain('movies-grid-show');
    });

    it('moves the hero past a first rail whose titles are all hidden', async () => {
      watchlistState.marks['vod|10'] = { hidden: true };
      catalogMock.loadVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' }]);
      catalogMock.loadVodStreams.mockImplementation((_a: unknown, categoryId: string) =>
        Promise.resolve([vod(`${categoryId}0`, `Movie ${categoryId}`, categoryId)]));
      tallScreen();
      const view = new Movies(container, { onRevealTabBar: vi.fn(), onBack: vi.fn(), onPlayVod: vi.fn() });
      Focus.setBase(() => view.focusScope);
      await view.open(account);
      expect(container.querySelector('.catalog-hero-title')?.textContent).toBe('Movie 2');
    });

    it('keeps a hidden title out of Continue Watching and the Watchlist', async () => {
      storageMock.getResumeList.mockReturnValue([{
        accountId: 'x1', kind: 'vod', itemId: '10', name: 'Alpha One', poster: '', ext: 'mp4',
        position: 100, duration: 600, updatedAt: 1,
      }]);
      watchlistState.entries = [{
        accountId: 'x1', kind: 'vod', itemId: '10', name: 'Alpha One',
        poster: '', rating: '', categoryId: '1', containerExtension: 'mp4', addedAt: 1,
      }];
      catalogMock.loadVodInfo.mockResolvedValue(null);
      const { view } = await openWith([{ id: '1', name: 'Cat A' }], titles);
      expect(container.querySelector('[data-collection-manage="continue"]')).not.toBeNull();
      const tile = container.querySelector<HTMLElement>('.catalog-tile[data-item-id="10"]')!;
      tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      view.handleAction('select');
      await Promise.resolve();
      view.focusScope.track(JSON.stringify(['detail', '', 'hide']));
      view.handleAction('select');
      view.handleAction('back');
      expect(container.querySelector('[data-collection-manage="continue"]')).toBeNull();
      expect(container.querySelector('[data-collection-manage="watchlist"]')).toBeNull();
      expect(container.querySelector('.catalog-tile[data-item-id="10"]')).toBeNull();
    });

    it('drops a genre filter whose last title was hidden', async () => {
      const { view } = await openGrid();
      pickOption(view, 'movies-grid-genre', 'g0');
      expect(names()).toEqual(['Alpha One']);
      watchlistState.marks['vod|10'] = { hidden: true };
      view.refreshPlaybackState();
      expect(names()).toEqual(['Bravo', 'Charlie One']);
    });

    it('says when every title of a category is hidden', async () => {
      for (const title of titles) watchlistState.marks[`vod|${title.streamId}`] = { hidden: true };
      await openGrid();
      expect(container.querySelector('.catalog-grid .catalog-hint')?.textContent)
        .toBe('Every title here is hidden. Choose Show: Hidden to see them.');
    });

    it('drops a search still being typed when another category opens', async () => {
      const { view } = await openGrid();
      vi.useFakeTimers();
      try {
        const input = container.querySelector<HTMLInputElement>('.catalog-filter-input')!;
        input.value = 'one';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        void (view as unknown as { openGrid(id: string): Promise<void> }).openGrid('1');
        vi.advanceTimersByTime(300);
      } finally {
        vi.useRealTimers();
      }
      expect(names()).toEqual(['Alpha One', 'Bravo', 'Charlie One']);
    });

    it('marks a movie watched from its detail', async () => {
      const { view } = await openGrid();
      await view.openItem(account, titles[0], vi.fn());
      view.focusScope.track(JSON.stringify(['detail', '', 'watched']));
      view.handleAction('select');
      expect(storageMock.setCatalogMark).toHaveBeenCalledWith('x1', 'vod', '10', { watched: true });
      expect(storageMock.clearResume).toHaveBeenCalledWith('x1', 'vod', '10');
      expect(container.querySelector('.movies-detail [data-action="watched"]')?.textContent)
        .toContain('Mark as not watched');
    });
  });

  it('reveals the tab bar when Up cannot move within the view', async () => {
    const { view, handlers } = await openWith();
    view.handleAction('up');
    expect(container.querySelector('[data-rail-see-all].focused')).not.toBeNull();
    view.handleAction('up');
    expect(container.querySelector('.catalog-sort .focused')).not.toBeNull();
    expect(handlers.onRevealTabBar).not.toHaveBeenCalled();
    view.handleAction('up');
    expect(handlers.onRevealTabBar).toHaveBeenCalled();
  });

  describe('category entry points', () => {
    const twoCategories = async () => {
      catalogMock.loadVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }, { id: '2', name: 'Cat B' }]);
      catalogMock.loadVodStreams.mockImplementation((_account: PlaylistEntry, categoryId: string) =>
        Promise.resolve(Array.from({ length: 5 }, (_, i) => vod(`${categoryId}${String(i)}`, `Movie ${String(i)}`, categoryId))));
      tallScreen();
      const view = new Movies(container, { onRevealTabBar: vi.fn(), onBack: vi.fn(), onPlayVod: vi.fn() });
      Focus.setBase(() => view.focusScope);
      await view.open(account);
      return view;
    };
    const hover = (el: Element) => el.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    const button = () => container.querySelector<HTMLElement>('[data-all-categories]')!;
    const browseKey = () => container.querySelector<HTMLElement>('.catalog-browse .focused')?.dataset.key;
    const gridFocused = () => container.querySelector<HTMLElement>('.catalog-layer-grid .focused');
    // Each rail's See all sits above its column 2 tile, whose rail is a 500px row.
    function layOutRails(): void {
      const at = (el: HTMLElement, left: number, top: number, width: number, height: number) => {
        el.getBoundingClientRect = () => ({
          left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}),
        });
      };
      ['1', '2'].forEach((id, row) => {
        const rail = container.querySelector<HTMLElement>(`[data-rail-key="cat:${id}"]`)!;
        at(rail.querySelector<HTMLElement>('[data-rail-see-all]')!, 40 + 2 * 244, row * 500, 200, 50);
        rail.querySelectorAll<HTMLElement>('.catalog-rail-track [data-focusable]')
          .forEach((tile, column) => at(tile, 40 + column * 244, row * 500 + 100, 220, 330));
      });
    }

    it('sets All Categories in its own row above the sort row, and opens the first category on its sidebar row', async () => {
      const view = await twoCategories();
      const rows = Array.from(container.querySelector('.catalog-rails-body')!.children);
      expect(rows[0].classList.contains('catalog-entry-row')).toBe(true);
      expect(rows[0].contains(button())).toBe(true);
      expect(rows[1].classList.contains('catalog-sort')).toBe(true);
      expect(button().querySelector('.catalog-all-categories-count')?.textContent).toBe('2');
      hover(button());
      view.handleAction('select');
      await microtasks();
      expect(container.querySelector('.catalog-grid-title')?.textContent).toBe('Cat A');
      expect(gridFocused()?.dataset.sidebarKey).toBe('side:c:1');
    });

    it('sets All Categories in its own row above Continue Watching', async () => {
      storageMock.getResumeList.mockReturnValue([
        { accountId: 'x1', kind: 'vod', itemId: '10', name: 'Movie 0', poster: '', ext: 'mp4', position: 100, duration: 600, updatedAt: 1 },
      ]);
      await twoCategories();
      const rows = Array.from(container.querySelector('.catalog-rails-body')!.children);
      expect(rows[0].classList.contains('catalog-entry-row')).toBe(true);
      expect(rows[0].contains(button())).toBe(true);
      expect(rows[1].getAttribute('data-rail-key')).toBe('continue');
      expect(container.querySelector('.catalog-sort [data-all-categories]')).toBeNull();
    });

    it('stops Up on a rail\'s See all and passes it going Down from the rail above', async () => {
      const view = await twoCategories();
      layOutRails();
      hover(container.querySelector<HTMLElement>('[data-key="i:1:12"]')!);
      pressKey(view, 'down');
      expect(browseKey()).toBe('i:2:22');
      pressKey(view, 'up');
      expect(browseKey()).toBe('see-all:2');
      pressKey(view, 'down');
      expect(browseKey()).toBe('i:2:22');
    });

    it('takes the sort row back to the rail of the See all it left, not a tile Up left elsewhere', async () => {
      const view = await twoCategories();
      layOutRails();
      hover(container.querySelector<HTMLElement>('[data-key="i:2:24"]')!);
      pressKey(view, 'up');
      expect(browseKey()).toBe('see-all:2');
      hover(container.querySelector<HTMLElement>('[data-rail-see-all][data-category-id="1"]')!);
      pressKey(view, 'up');
      expect(container.querySelector('.catalog-sort .focused')).not.toBeNull();
      pressKey(view, 'down');
      expect(browseKey()).toMatch(/^(see-all:1|i:1:)/);
    });

    it('keeps the column going Up through a rail\'s See all to the rail above', async () => {
      const view = await twoCategories();
      layOutRails();
      // The link sits by the rail title, left of the tile Up started from.
      const link = container.querySelector<HTMLElement>('[data-rail-key="cat:2"] [data-rail-see-all]')!;
      link.getBoundingClientRect = () => ({
        left: 240, top: 500, right: 440, bottom: 550, width: 200, height: 50, x: 240, y: 500, toJSON: () => ({}),
      });
      hover(container.querySelector<HTMLElement>('[data-key="i:2:24"]')!);
      pressKey(view, 'up');
      expect(browseKey()).toBe('see-all:2');
      pressKey(view, 'up');
      expect(browseKey()).toBe('i:1:14');
    });

    it('opens a category\'s grid from its rail\'s See all', async () => {
      const view = await twoCategories();
      hover(container.querySelector<HTMLElement>('[data-rail-see-all][data-category-id="2"]')!);
      view.handleAction('select');
      await microtasks();
      expect(container.querySelector('.catalog-grid-title')?.textContent).toBe('Cat B');
      expect(gridFocused()?.dataset.itemId).toBe('20');
    });
  });

  // One failing rail category must not blank every other rail.
  it('drops only the failed rail when one category load rejects', async () => {
    const cats = Array.from({ length: 6 }, (_, i) => ({ id: String(i + 1), name: `Cat ${i + 1}` }));
    catalogMock.loadVodCategories.mockResolvedValue(cats);
    catalogMock.loadVodStreams.mockImplementation((_a: unknown, categoryId: string) =>
      categoryId === '3'
        ? Promise.reject(new Error('timeout'))
        : Promise.resolve([vod(`${categoryId}0`, `Movie ${categoryId}`, categoryId)]));
    tallScreen();
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const view = new Movies(container, { onRevealTabBar: vi.fn(), onBack: vi.fn(), onPlayVod: vi.fn() });
    Focus.setBase(() => view.focusScope);
    await view.open(account);

    for (const id of ['1', '2', '4', '5', '6']) {
      expect(container.querySelector(`.catalog-tile[data-item-id="${id}0"]`)).not.toBeNull();
    }
    expect(container.querySelector('.catalog-see-all[data-category-id="3"]')).toBeNull();
    expect(eventLines(errors, 'xtream.view.load.failed').join('\n')).toContain('operation=rail mode=vod');
    expect(eventLines(warns, 'xtream.view.rails.partial')[0]).toContain('kept=5 failed=1 empty=0 total=6');
    errors.mockRestore();
    warns.mockRestore();

    // The failed category stays reachable from All Categories and retries.
    catalogMock.loadVodStreams.mockResolvedValue([vod('30', 'Movie 3', '3')]);
    await openFromSidebar(view, '3');
    expect(container.querySelector('.catalog-grid .catalog-tile[data-item-id="30"]')).not.toBeNull();
  });

  it('retries a category grid whose load failed when it is opened again', async () => {
    const cats = Array.from({ length: 7 }, (_, i) => ({ id: String(i + 1), name: `Cat ${i + 1}` }));
    const { view } = await openWith(cats, [vod('10', 'Movie One')]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const openCategory = () => openFromSidebar(view, '7');
    catalogMock.loadVodStreams.mockRejectedValue(new Error('timeout'));
    await openCategory();
    expect(container.querySelector('.catalog-grid .catalog-tile[data-item-id]')).toBeNull();
    expect(eventLines(errors, 'xtream.view.load.failed').join('\n')).toContain('operation=category mode=vod');
    errors.mockRestore();
    view.handleAction('back');

    catalogMock.loadVodStreams.mockResolvedValue([vod('20', 'Movie Two', '7')]);
    await openCategory();
    expect(container.querySelector('.catalog-grid .catalog-tile[data-item-id="20"]')).not.toBeNull();
  });

  it('drills into a non-rail category grid and back to browse', async () => {
    // 7 categories: the first RAIL_CATEGORIES (6) become poster rails; the
    // 7th has none and opens from the grid sidebar.
    const cats = Array.from({ length: 7 }, (_, i) => ({ id: String(i + 1), name: `Cat ${i + 1}` }));
    const { view, handlers } = await openWith(cats, [vod('10', 'Movie One')]);
    catalogMock.loadVodStreams.mockResolvedValue([vod('20', 'Movie Two', '7')]);
    await openFromSidebar(view, '7');
    expect(container.querySelector('.catalog-grid')).not.toBeNull();
    expect(container.querySelector('.catalog-tile[data-item-id="20"]')).not.toBeNull();
    view.handleAction('back');
    expect(container.querySelector('.catalog-browse')).not.toBeNull();
    expect(container.querySelector('.catalog-browse .focused')?.hasAttribute('data-all-categories')).toBe(true);
    expect(handlers.onBack).not.toHaveBeenCalled();
  });

  it('keeps browse resident under a grid and returns to the same tile', async () => {
    const cats = Array.from({ length: 7 }, (_, i) => ({ id: String(i + 1), name: `Cat ${i + 1}` }));
    const { view } = await openWith(cats, [vod('10', 'Movie One')]);
    const browse = container.querySelector('.catalog-browse');
    const link = container.querySelector('[data-rail-see-all][data-category-id="1"]') as HTMLElement;
    link.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); await Promise.resolve();

    expect(container.querySelector('.catalog-browse')).toBe(browse);
    expect(container.querySelector('.catalog-layer-browse')!.classList)
      .toContain('catalog-layer-hidden');
    expect(container.querySelector('.catalog-layer-grid .focused')?.getAttribute('data-item-id'))
      .toBe('10');
    view.handleAction('back');
    expect(container.querySelector('.catalog-browse')).toBe(browse);
    expect(link.isConnected).toBe(true);
    expect(link.classList).toContain('focused');
    expect(container.querySelector('.catalog-grid')).toBeNull();
  });

  it('lands on the next Watchlist tile after removing the opened one', async () => {
    const saved = (id: string, addedAt: number): WatchlistEntry => ({
      accountId: 'x1', kind: 'vod', itemId: id, name: `Saved ${id}`, poster: '',
      rating: '', categoryId: '9', containerExtension: 'mp4', addedAt,
    });
    watchlistState.entries = [saved('41', 3), saved('42', 2), saved('43', 1)];
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
      poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    const { view } = await openWith();
    container.querySelector('[data-watchlist-item="42"]')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); await Promise.resolve();
    container.querySelector('[data-action="watchlist"]')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    view.handleAction('back');

    expect(container.querySelector('[data-watchlist-item="42"]')).toBeNull();
    expect(container.querySelector('.catalog-browse .focused')?.getAttribute('data-watchlist-item'))
      .toBe('43');
  });

  it('shows browse again after Back from a Search deep link', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
      poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    const { view } = await openWith([{ id: '1', name: 'Cat A' }], [vod('10', 'Movie One'), vod('11', 'Movie Two')]);
    const tile = container.querySelector('.catalog-tile[data-item-id="11"]') as HTMLElement;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    const back = vi.fn();
    await view.openItem(account, vod('99', 'Found Movie'), back);
    expect(container.querySelector('.movies-detail')).not.toBeNull();
    const logs = vi.spyOn(console, 'log');
    view.handleAction('back');
    Focus.flush();
    expect(eventLines(logs, 'nav.focus.repaired')).toEqual([]);
    logs.mockRestore();

    expect(back).toHaveBeenCalled();
    expect(container.querySelector('.catalog-layer-browse')!.classList)
      .not.toContain('catalog-layer-hidden');
    expect(container.querySelector('.movies-detail')).toBeNull();
    expect(tile.classList).toContain('focused');
  });

  it('reloads a browse a Search deep link interrupted once it is shown again', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
      poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    catalogMock.loadVodCategories.mockReturnValueOnce(new Promise(() => {}));
    catalogMock.loadVodStreams.mockResolvedValue([vod('10', 'Movie One')]);
    const view = new Movies(container, { onRevealTabBar: vi.fn(), onBack: vi.fn(), onPlayVod: vi.fn() });
    Focus.setBase(() => view.focusScope);
    void view.open(account);
    await view.openItem(account, vod('99', 'Found Movie'), vi.fn());
    catalogMock.loadVodCategories.mockResolvedValue([{ id: '1', name: 'Cat A' }]);
    const backLogs = vi.spyOn(console, 'log');
    view.handleAction('back');
    Focus.flush();
    expect(eventLines(backLogs, 'nav.focus.repaired')).toEqual([]);
    backLogs.mockRestore();
    await Promise.resolve(); await Promise.resolve();
    // Not behind Search: only once the section is shown again.
    expect(catalogMock.loadVodCategories).toHaveBeenCalledTimes(1);
    const logs = vi.spyOn(console, 'log');
    view.ensureLoaded(account);
    expect(eventLines(logs, 'xtream.view.reload')).toEqual([
      expect.stringMatching(/operation=browse mode=vod reason=stale$/),
    ]);
    logs.mockRestore();
    await vi.waitFor(() => expect(container.querySelector('.catalog-browse')).not.toBeNull());
    expect(catalogMock.loadVodCategories).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.catalog-tile[data-item-id="10"]')).not.toBeNull();
  });

  // A bar above the catalog that holds the keys while it is open.
  function openBar(): { close(): void } {
    const bar = document.createElement('div');
    bar.innerHTML = '<button data-focusable data-key="b1"></button>';
    document.body.appendChild(bar);
    let open = true;
    Focus.push(Focus.register({ id: scopeId('bar'), root: bar, tier: Tier.bar, when: () => open }));
    Focus.flush();
    return { close: () => { open = false; Focus.flush(); } };
  }

  it('keeps a tile dark once the pointer left it under an open bar', async () => {
    await openWith([{ id: '1', name: 'Cat A' }], [vod('10', 'Movie One'), vod('11', 'Movie Two')]);
    FocusRing.install(() => ({ root: Focus.owner()?.root() ?? null }));
    Focus.install();
    try {
      const bar = openBar();
      const tile = container.querySelector<HTMLElement>('.catalog-tile[data-item-id="11"]')!;
      tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      Focus.flush();
      expect(tile.classList.contains('focused')).toBe(true);
      tile.dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));

      bar.close();
      expect(container.querySelectorAll('.focused')).toHaveLength(0);
    } finally {
      FocusRing.uninstall();
    }
  });

  it('brings the remembered tile back in view when the section resumes', async () => {
    const { view } = await openWith([{ id: '1', name: 'Cat A' }], [vod('10', 'Movie One'), vod('11', 'Movie Two')]);
    const tile = container.querySelector<HTMLElement>('.catalog-tile[data-item-id="11"]')!;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    Focus.flush();
    const key = view.focusScope.focusKey;
    expect(tile.classList.contains('focused')).toBe(true);
    tile.dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));
    Focus.flush();
    expect(tile.classList.contains('focused')).toBe(false);

    const reveal = vi.spyOn(view as unknown as { revealKey(k: string): boolean | null }, 'revealKey');
    view.resumeFocus();
    Focus.flush();
    expect(view.focusScope.focusKey).toBe(key);
    expect(reveal).toHaveBeenCalledWith(key);
    expect(tile.classList.contains('focused')).toBe(true);
  });

  it('lands on the first shown detail button when the focused one is gone', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
      poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    storageMock.getResume.mockReturnValue({ position: 60, duration: 600 } as never);
    const { view } = await openWith();
    await view.openItem(account, vod('99', 'Found Movie'), vi.fn());
    const button = (key: string) =>
      container.querySelector<HTMLElement>(`.movies-detail [data-key="${key}"]`)!;
    button('resume').style.display = 'none';
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const shown = !(this as HTMLElement).closest('[style*="display: none"], .catalog-layer-hidden');
      return { x: 0, y: 0, top: 0, left: 0, right: shown ? 100 : 0, bottom: shown ? 40 : 0,
        width: shown ? 100 : 0, height: shown ? 40 : 0, toJSON: () => ({}) } as DOMRect;
    });
    try {
      document.documentElement.classList.add('keyboard-nav');
      view.focusScope.track(JSON.stringify(['detail', '', 'gone']));
      Focus.flush();
      expect(button('play').classList.contains('focused')).toBe(true);

      view.focusScope.track(null);
      view.focusScope.enter('key');
      Focus.flush();
      expect(button('play').classList.contains('focused')).toBe(true);
      expect(button('resume').classList.contains('focused')).toBe(false);
    } finally {
      rect.mockRestore();
    }
  });

  it('rings a detail opened from Search after the pointer left the last one', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
      poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    const { view } = await openWith();
    await view.openItem(account, vod('98', 'First Find'), vi.fn());
    container.querySelector('.movies-detail .focused')!
      .dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));
    Focus.flush();
    expect(container.querySelector('.movies-detail .focused')).toBeNull();

    await view.openItem(account, vod('99', 'Second Find'), vi.fn());
    expect(container.querySelector('.movies-detail')?.textContent).toContain('Second Find');
    Focus.flush();
    expect(container.querySelector('.movies-detail .focused')).not.toBeNull();
  });

  it('keeps the ring hidden when the detail it was hidden on loses that button', async () => {
    let resolveInfo!: (info: unknown) => void;
    catalogMock.loadVodInfo.mockReturnValueOnce(new Promise((r) => { resolveInfo = r; }));
    storageMock.getResume.mockReturnValue({ position: 60, duration: 600 } as never);
    const { view } = await openWith();
    void view.openItem(account, vod('99', 'Found Movie'), vi.fn());
    const resume = container.querySelector('.movies-detail [data-key="resume"]') as HTMLElement;
    resume.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    resume.dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));
    Focus.flush();
    expect(container.querySelector('.movies-detail .focused')).toBeNull();

    storageMock.getResume.mockReturnValue(null);
    resolveInfo({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
      poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    await vi.waitFor(() =>
      expect(container.querySelector('.movies-detail [data-key="resume"]')).toBeNull());
    Focus.flush();
    expect(container.querySelector('.movies-detail .focused')).toBeNull();
  });

  it('keeps a second deep-linked detail when the section is shown again', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
      poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    catalogMock.loadVodCategories.mockReturnValueOnce(new Promise(() => {}));
    const view = new Movies(container, { onRevealTabBar: vi.fn(), onBack: vi.fn(), onPlayVod: vi.fn() });
    Focus.setBase(() => view.focusScope);
    void view.open(account);
    await view.openItem(account, vod('98', 'First Find'), vi.fn());
    view.handleAction('back');
    await view.openItem(account, vod('99', 'Second Find'), vi.fn());
    view.ensureLoaded(account);

    expect(catalogMock.loadVodCategories).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.movies-detail')?.textContent).toContain('Second Find');
  });

  it('reopens browse on the active account when the section is shown again', async () => {
    const { view } = await openWith();
    const logs = vi.spyOn(console, 'log');
    view.ensureLoaded(account);
    expect(catalogMock.loadVodCategories).toHaveBeenCalledTimes(1);
    expect(eventLines(logs, 'xtream.view.reload')).toEqual([]);

    const other: PlaylistEntry = { ...account, id: 'x2' };
    view.ensureLoaded(other);
    expect(eventLines(logs, 'xtream.view.reload')).toEqual([
      expect.stringMatching(/operation=browse mode=vod reason=account$/),
    ]);
    logs.mockRestore();
    await vi.waitFor(() => expect(catalogMock.loadVodCategories).toHaveBeenCalledTimes(2));
    expect(catalogMock.loadVodCategories).toHaveBeenLastCalledWith(other, expect.anything());
  });

  it('stays in browse when Back cancels a category grid that is still loading', async () => {
    const cats = Array.from({ length: 7 }, (_, i) => ({ id: String(i + 1), name: `Cat ${i + 1}` }));
    const { view } = await openWith(cats, [vod('10', 'Movie One')]);
    // Rail 6 is still a placeholder: its See all loads the category.
    let resolve!: (items: unknown[]) => void;
    catalogMock.loadVodStreams.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const cat = container.querySelector('[data-rail-see-all][data-category-id="6"]') as HTMLElement;
    cat.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(catalogMock.loadVodStreams).toHaveBeenLastCalledWith(account, '6', expect.anything());
    expect(container.querySelector('.catalog-layer-grid .catalog-loading')).not.toBeNull();
    // The hidden See all no longer takes OK while the grid loads.
    expect(container.querySelector('.focused')).toBeNull();
    const loads = catalogMock.loadVodStreams.mock.calls.length;
    view.handleAction('select');
    expect(catalogMock.loadVodStreams).toHaveBeenCalledTimes(loads);
    view.handleAction('back');
    const logs = vi.spyOn(console, 'log');
    resolve([vod('20', 'Movie Two', '6')]);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(eventLines(logs, 'xtream.view.load.superseded')).toEqual([
      expect.stringMatching(/operation=category mode=vod reason=left$/),
    ]);
    logs.mockRestore();

    expect(container.querySelector('.catalog-grid')).toBeNull();
    expect(container.querySelector('.catalog-layer-browse')!.classList)
      .not.toContain('catalog-layer-hidden');
    expect(cat.classList).toContain('focused');
  });

  it('finds the origin rail of a category id that needs selector escaping', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
      poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    const id = 'q"1\\';
    const { view } = await openWith([{ id, name: 'Cat Q' }], [vod('10', 'Movie One', id), vod('11', 'Movie Two', id)]);
    const tile = container.querySelector('.catalog-tile[data-item-id="11"]') as HTMLElement;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); await Promise.resolve();
    // Browse rebuilds the tile as a new node, so focus must find it by rail.
    tile.remove();
    expect(() => view.handleAction('back')).not.toThrow();
    expect(container.querySelector('.catalog-browse .focused')?.getAttribute('data-item-id'))
      .toBe('11');
  });

  // Issue 77: rails stop at RAIL_ITEMS, so every category's full grid must stay
  // reachable from browse — through See all on a rail and through All Categories.
  const eightFullCategories = async () => {
    const cats = Array.from({ length: 8 }, (_, i) => ({ id: String(i + 1), name: `Cat ${String(i + 1)}` }));
    catalogMock.loadVodCategories.mockResolvedValue(cats);
    catalogMock.loadVodStreams.mockImplementation((_account: PlaylistEntry, categoryId: string) =>
      Promise.resolve(Array.from({ length: 50 }, (_, i) => vod(`${categoryId}-${String(i)}`, `Movie ${String(i)}`, categoryId))));
    tallScreen();
    const view = new Movies(container, { onRevealTabBar: vi.fn(), onBack: vi.fn(), onPlayVod: vi.fn() });
    Focus.setBase(() => view.focusScope);
    await view.open(account);
    return view;
  };
  const selectAndSettle = async (view: Movies, el: HTMLElement) => {
    el.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve();
    await Promise.resolve();
  };

  it('opens the full grid of every category from browse', async () => {
    const view = await eightFullCategories();
    const fullHeight = new VirtualGrid({
      columnStride: 244, rowStride: 395, overscanRows: 0, fallbackViewportWidth: GRID_WIDTH, fallbackViewportHeight: 900,
    })
      .getTotalSize(50, GRID_WIDTH);

    for (let id = 1; id <= 6; id++) {
      const rail = container.querySelector<HTMLElement>(`.catalog-see-all[data-category-id="${String(id)}"]`)!
        .closest<HTMLElement>('.catalog-rail')!;
      expect(rail.querySelectorAll('.catalog-tile[data-item-id]').length).toBe(20);
      const seeAll = rail.querySelector<HTMLElement>('.catalog-see-all')!;
      expect(seeAll.textContent).toContain('See all');
      expect(seeAll.textContent).toContain('50 movies');
      await selectAndSettle(view, seeAll);
      expect(container.querySelector('.catalog-grid-title')?.textContent).toBe(`Cat ${String(id)}`);
      expect(container.querySelector<HTMLElement>('.catalog-grid-track')?.style.height)
        .toBe(`${String(fullHeight)}px`);
      view.handleAction('back');
    }

    const links = Array.from(container.querySelectorAll<HTMLElement>('[data-rail-see-all]'))
      .map((el) => el.dataset.categoryId);
    expect(links).toEqual(['1', '2', '3', '4', '5', '6']);
    await selectAndSettle(view, container.querySelector<HTMLElement>('[data-rail-see-all][data-category-id="2"]')!);
    expect(container.querySelector('.catalog-grid-title')?.textContent).toBe('Cat 2');
    view.handleAction('back');

    await openFromSidebar(view, '8');
    expect(Array.from(container.querySelectorAll<HTMLElement>('.catalog-sidebar-item'))
      .map((el) => el.dataset.sidebarKey)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8'].map(id => `side:c:${id}`));
    expect(container.querySelector('.catalog-grid-title')?.textContent).toBe('Cat 8');
  });

  it('returns focus to See all when backing out of its grid', async () => {
    const view = await eightFullCategories();
    await selectAndSettle(view, container.querySelector<HTMLElement>('.catalog-see-all[data-category-id="3"]')!);
    view.handleAction('back');
    const focused = container.querySelector<HTMLElement>('.focused');
    expect(focused?.classList.contains('catalog-see-all')).toBe(true);
    expect(focused?.dataset.categoryId).toBe('3');
  });

  const noInfo = { plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0, poster: '', imdbId: '', tmdbId: '', year: 0 };
  const focusedKey = () => container.querySelector<HTMLElement>('.focused')?.dataset.key;

  it('returns focus to See all after detail, grid, and back to browse', async () => {
    catalogMock.loadVodInfo.mockResolvedValue(noInfo);
    const view = await eightFullCategories();
    await selectAndSettle(view, container.querySelector<HTMLElement>('.catalog-see-all[data-category-id="4"]')!);
    await selectAndSettle(view, container.querySelector<HTMLElement>('.catalog-grid .catalog-tile[data-item-id="4-30"]')!);
    expect(container.querySelector('.movies-detail')).not.toBeNull();
    view.handleAction('back');
    expect(container.querySelector('.catalog-grid')).not.toBeNull();
    view.handleAction('back');
    expect(focusedKey()).toBe('all:4');
  });

  it('shows a locked category as locked on its See all tile too', async () => {
    const lockState = vi.spyOn(ParentalControlService, 'groupLockState').mockImplementation(
      (targets) => (targets.some((target) => 'categoryId' in target && target.categoryId === '2') ? 'locked' : null));
    try {
      await eightFullCategories();
      expect(container.querySelector('.catalog-see-all[data-category-id="2"] .lock-badge.is-locked')).not.toBeNull();
      expect(container.querySelector('.catalog-see-all[data-category-id="1"] .lock-badge')).toBeNull();
    } finally {
      lockState.mockRestore();
    }
  });

  it('keeps focus in the Watchlist rail after the origin title is removed', async () => {
    catalogMock.loadVodInfo.mockResolvedValue(noInfo);
    storageMock.getResumeList.mockReturnValue([
      { accountId: 'x1', kind: 'vod', itemId: '1-5', categoryId: '1', name: 'Movie 5', poster: '', ext: 'mp4', position: 100, duration: 6000, updatedAt: 1 },
    ]);
    watchlistState.entries = ['42', '43'].map((itemId, i) => ({
      accountId: 'x1', kind: 'vod' as const, itemId, name: `Saved ${itemId}`, poster: '',
      rating: '', categoryId: '1', containerExtension: 'mp4', addedAt: 2 - i,
    }));
    const view = await eightFullCategories();
    await selectAndSettle(view, container.querySelector<HTMLElement>('[data-watchlist-item="42"]')!);
    await selectAndSettle(view, container.querySelector<HTMLElement>('[data-action="watchlist"]')!);
    view.handleAction('back');
    expect(container.querySelector('[data-watchlist-item="42"]')).toBeNull();
    expect(focusedKey()).toBe('w:43');
  });

  it('returns focus to the rail tile a detail was opened from', async () => {
    catalogMock.loadVodInfo.mockResolvedValue(noInfo);
    const view = await eightFullCategories();
    await selectAndSettle(view, container.querySelector<HTMLElement>('.catalog-tile[data-item-id="2-14"]')!);
    expect(container.querySelector('.movies-detail')).not.toBeNull();
    view.handleAction('back');
    expect(focusedKey()).toBe('i:2:2-14');
  });

  it('returns focus to the Continue tile, not its twin in a category rail', async () => {
    catalogMock.loadVodInfo.mockResolvedValue(noInfo);
    storageMock.getResumeList.mockReturnValue([
      { accountId: 'x1', kind: 'vod', itemId: '1-5', categoryId: '1', name: 'Movie 5', poster: '', ext: 'mp4', position: 100, duration: 6000, updatedAt: 1 },
    ]);
    const view = await eightFullCategories();
    const twin = container.querySelector<HTMLElement>('[data-rail-key="continue"] .catalog-tile')!;
    expect(container.querySelectorAll(`[data-key="${twin.dataset.key!}"]`).length).toBe(2);
    await selectAndSettle(view, twin);
    view.handleAction('back');
    expect(container.querySelector('.focused')?.closest<HTMLElement>('[data-rail-key]')?.dataset.railKey)
      .toBe('continue');
  });

  it('opens a category beyond the sidebar\'s first rendered window and returns to All Categories', async () => {
    const cats = Array.from({ length: 60 }, (_, i) => ({ id: String(i + 1), name: `Cat ${String(i + 1)}` }));
    catalogMock.loadVodCategories.mockResolvedValue(cats);
    catalogMock.loadVodStreams.mockResolvedValue([vod('10', 'Movie One')]);
    const view = new Movies(container, { onRevealTabBar: vi.fn(), onBack: vi.fn(), onPlayVod: vi.fn() });
    Focus.setBase(() => view.focusScope);
    await view.open(account);
    container.querySelector<HTMLElement>('[data-all-categories]')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await microtasks();
    for (let i = 0; i < 40; i++) view.handleAction('down');
    expect(focusedKey()).toBe('side:c:41');
    expect(container.querySelector('[data-sidebar-key="side:c:1"]')).toBeNull();
    view.handleAction('select');
    await microtasks();
    expect(container.querySelector('.catalog-grid-title')?.textContent).toBe('Cat 41');
    view.handleAction('back');
    expect(focusedKey()).toBe('all-categories');
  });

  describe('rail edge gutter', () => {
    // A 1000px scrollport scrolled to 500, holding 220px tiles.
    const stubRail = (tileStart: number) => {
      const track = container.querySelector<HTMLElement>('[data-rail-key="cat:1"] .catalog-rail-track')!;
      const tile = track.querySelector<HTMLElement>('.catalog-tile[data-item-id="1-3"]')!;
      let scrollLeft = 500;
      const writes: { value: number; behavior: string }[] = [];
      Object.defineProperty(track, 'scrollLeft', {
        configurable: true,
        get: () => scrollLeft,
        set: (value: number) => { writes.push({ value, behavior: track.style.scrollBehavior }); scrollLeft = value; },
      });
      Object.defineProperty(track, 'clientWidth', { configurable: true, value: 1000 });
      Object.defineProperty(tile, 'offsetWidth', { configurable: true, value: 220 });
      track.getBoundingClientRect = () => ({ left: 0 } as DOMRect);
      tile.getBoundingClientRect = () => ({ left: tileStart - scrollLeft } as DOMRect);
      track.style.scrollBehavior = 'smooth';
      return { track, tile, writes };
    };
    const keyboard = (on: boolean) => document.documentElement.classList.toggle('keyboard-nav', on);
    // The pointer rests on the tile and leaves; the first key only shows
    // the ring there, and brings the tile into view.
    const keyOnto = (view: Movies, tile: HTMLElement) => {
      tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      tile.dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));
      Focus.flush();
      pressKey(view, 'right');
      keyboard(false);
    };

    it('nudges a flush, fully visible tile instantly', async () => {
      const view = await eightFullCategories();
      const { track, tile, writes } = stubRail(1280); // ends exactly at 1500
      keyOnto(view, tile);
      expect(writes).toEqual([{ value: 1512 - 1000, behavior: 'auto' }]);
      expect(track.style.scrollBehavior).toBe('smooth');
      expect(focusedKey()).toBe(tile.dataset.key);
    });

    it('retargets the smooth scroll for a tile still out of view', async () => {
      const view = await eightFullCategories();
      const { tile, writes } = stubRail(1400);
      keyOnto(view, tile);
      expect(writes).toEqual([{ value: 1632 - 1000, behavior: 'smooth' }]);
    });

    it('leaves the rail alone when a pointer focuses an edge tile', async () => {
      await eightFullCategories();
      keyboard(false);
      const { tile, writes } = stubRail(1280);
      tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      expect(writes).toEqual([]);
    });
  });

  it('ends a rail that shows the whole category without a See all tile, keeping the See all by its title', async () => {
    await openWith([{ id: '1', name: 'Cat A' }], Array.from({ length: 20 }, (_, i) => vod(String(i), `Movie ${String(i)}`)));
    expect(container.querySelectorAll('.catalog-tile[data-item-id]').length).toBe(20);
    expect(container.querySelector('.catalog-see-all')).toBeNull();
    expect(container.querySelector('[data-rail-key="cat:1"] [data-rail-see-all]')).not.toBeNull();
  });

  it('virtualizes 50,000 categories and a 50,000-item grid', async () => {
    const cats = Array.from(
      { length: 50_000 },
      (_, i) => ({ id: String(i + 1), name: `Category ${String(i + 1)}` }),
    );
    const streams = Array.from(
      { length: 50_000 },
      (_, i) => vod(String(i), `Movie ${String(i)}`, '7'),
    );
    const { view } = await openWith(cats, streams);
    await openFromSidebar(view, '7');

    expect(container.querySelectorAll('.catalog-sidebar-item').length).toBeLessThan(40);
    expect(container.querySelectorAll('.catalog-grid-cell').length).toBeLessThan(60);
    expect(container.querySelector<HTMLElement>('.catalog-grid-track')?.style.height)
      .toBe(`${String(Math.ceil(50_000 / GRID_COLUMNS) * 395)}px`);
  });

  describe('grid sidebar', () => {
    const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
    const focusedKey = () => container.querySelector<HTMLElement>('.catalog-layer-grid .focused')?.dataset.key;
    const title = () => container.querySelector('.catalog-grid-title')?.textContent?.trim();
    const cats = (count: number) => Array.from({ length: count }, (_, i) => ({ id: String(i + 1), name: `Cat ${String(i + 1)}` }));

    async function openCategory(count: number, id: string, streams: VodItem[]) {
      catalogMock.loadVodCategories.mockResolvedValue(cats(count));
      catalogMock.loadVodStreams.mockImplementation((_account: unknown, categoryId: string) =>
        Promise.resolve(streams.filter(item => item.categoryId === categoryId)));
      const view = new Movies(container, { onRevealTabBar: vi.fn(), onBack: vi.fn(), onPlayVod: vi.fn() });
      Focus.setBase(() => view.focusScope);
      await view.open(account);
      await (view as unknown as { openGrid(categoryId: string): Promise<void> }).openGrid(id);
      await settle();
      return { view };
    }

    it('places the selected row by the list\'s measured height on first open', async () => {
      const height = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!;
      Object.defineProperty(Element.prototype, 'clientHeight', {
        configurable: true,
        get(this: Element) { return this.classList.contains('catalog-sidebar-list') ? 1016 : height.get!.call(this) as number; },
      });
      try {
        const { view } = await openCategory(20, '13', [vod('11', 'Movie 1', '13')]);
        // Row 13 ends at 872px: past the 860px fallback, inside the measured 1008px.
        expect((view as unknown as { sidebarRows: { scrollOffset: number } }).sidebarRows.scrollOffset).toBe(0);
      } finally {
        Object.defineProperty(Element.prototype, 'clientHeight', height);
      }
    });

    it('reopens the sidebar from its top, with Continue Watching in view', async () => {
      storageMock.getResumeList.mockReturnValue([
        { accountId: 'x1', kind: 'vod', itemId: '10', name: 'Movie 0', poster: '', ext: 'mp4', position: 100, duration: 600, updatedAt: 1 },
      ]);
      const { view } = await openCategory(60, '1', [vod('11', 'Movie 1', '1')]);
      const sidebarOffset = () => (view as unknown as { sidebarRows: { scrollOffset: number } }).sidebarRows.scrollOffset;
      pressKey(view, 'left');
      for (let i = 0; i < 30; i++) pressKey(view, 'down');
      expect(sidebarOffset()).toBeGreaterThan(0);
      pressKey(view, 'back');
      await settle();
      await (view as unknown as { openAllCategories(): Promise<void> }).openAllCategories();
      await settle();
      expect(sidebarOffset()).toBe(0);
      expect(container.querySelector('[data-sidebar-key="side:continue"]')).not.toBeNull();
    });

    it('reuses mounted sidebar rows without reading the collections again', async () => {
      const { view } = await openCategory(60, '1', [vod('11', 'Movie 1', '1')]);
      pressKey(view, 'left');
      const reads = storageMock.getWatchlist.mock.calls.length;
      let shifts = 0;
      for (let i = 0; i < 30; i++) {
        const first = container.querySelector('.catalog-sidebar-slot');
        pressKey(view, 'down');
        if (first !== container.querySelector('.catalog-sidebar-slot')) shifts++;
      }
      expect(shifts).toBeLessThan(8);
      expect(container.querySelector('.catalog-sidebar-item.focused')?.getAttribute('data-sidebar-key')).toBe('side:c:31');
      expect(storageMock.getWatchlist.mock.calls.length).toBe(reads);
    });

    it('lists every category but renders only the rows around the selected one', async () => {
      await openCategory(5000, '3000', [vod('10', 'Movie One', '3000')]);
      const rows = container.querySelectorAll('.catalog-sidebar-item');
      expect(rows.length).toBeLessThan(40);
      expect(container.querySelector('.catalog-sidebar-item.active')?.getAttribute('data-sidebar-key')).toBe('side:c:3000');
    });

    it('moves through rows without changing the grid; OK shows the row and keeps the focus on it', async () => {
      const streams = ['1', '2', '3'].map(cat => vod(`1${cat}`, `Movie ${cat}`, cat));
      const { view } = await openCategory(3, '1', streams);
      expect(focusedKey()).toBe('i:1:11');
      pressKey(view, 'left');
      expect(focusedKey()).toBe('side:c:1');
      const loads = catalogMock.loadVodStreams.mock.calls.length;
      pressKey(view, 'down');
      pressKey(view, 'down');
      await new Promise(resolve => setTimeout(resolve, 450));
      await settle();
      expect(focusedKey()).toBe('side:c:3');
      expect(title()).toBe('Cat 1');
      expect(catalogMock.loadVodStreams.mock.calls.length).toBe(loads);
      pressKey(view, 'up');
      pressKey(view, 'select');
      await settle();
      expect(title()).toBe('Cat 2');
      expect(focusedKey()).toBe('side:c:2');
      expect(container.querySelector('.catalog-sidebar-item.active')?.getAttribute('data-sidebar-key')).toBe('side:c:2');
      pressKey(view, 'right');
      expect(focusedKey()).toBe('i:2:12');
      pressKey(view, 'left');
      expect(focusedKey()).toBe('side:c:2');
    });

    it('steps over the divider between the collections and the categories', async () => {
      watchlistState.entries = [{ accountId: 'x1', kind: 'vod', itemId: '11', name: 'Movie 1', poster: '', rating: '',
        categoryId: '1', containerExtension: 'mp4', addedAt: 1 }];
      const { view } = await openCategory(2, '1', ['1', '2'].map(cat => vod(`1${cat}`, `Movie ${cat}`, cat)));
      pressKey(view, 'left');
      expect(focusedKey()).toBe('side:c:1');
      pressKey(view, 'up');
      expect(focusedKey()).toBe('side:watchlist');
      pressKey(view, 'select');
      await settle();
      expect(title()).toContain('Watchlist');
      pressKey(view, 'down');
      expect(focusedKey()).toBe('side:c:1');
    });

    it('stays on the grid when the last title leaves a collection its sidebar row opened', async () => {
      watchlistState.entries = [{
        accountId: 'x1', kind: 'vod', itemId: 'm0', name: 'Title 0',
        poster: '', rating: '', categoryId: '1', containerExtension: 'mp4', addedAt: 1,
      }];
      const { view } = await openCategory(3, '2', [vod('20', 'Movie 20', '2'), vod('10', 'Movie 10', '1')]);
      const hover = (el: Element) => el.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      hover(container.querySelector<HTMLElement>('[data-sidebar-key="side:watchlist"]')!);
      pressKey(view, 'select');
      await settle();
      container.querySelector<HTMLElement>('[data-collection-action="manage"]')!.click();
      hover(container.querySelector<HTMLElement>('.catalog-grid [data-collection-action="remove"]')!);
      pressKey(view, 'select');
      await settle();
      expect(container.querySelector('.catalog-layer-grid')?.classList.contains('catalog-layer-hidden')).toBe(false);
      expect(title()).toBe('Cat 1');
      expect(focusedKey()).toBe('side:c:1');
    });

    for (const [how, empty] of [
      ['Clear all', async () => {
        container.querySelector<HTMLElement>('[data-collection-action="manage"]')!.click();
        container.querySelector<HTMLElement>('[data-collection-action="clear"]')!.click();
        document.querySelector<HTMLElement>('.confirmation-prompt:not(.hidden) [data-confirm-action="confirm"]')!.click();
      }],
      ['its detail', async (view: Movies) => {
        catalogMock.loadVodInfo.mockResolvedValue(null);
        container.querySelector<HTMLElement>('.catalog-layer-grid .catalog-tile[data-focusable]')!
          .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
        pressKey(view, 'select');
        await Promise.resolve();
        container.querySelector<HTMLElement>('[data-action="watchlist"]')!
          .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
        pressKey(view, 'select');
        pressKey(view, 'back');
      }],
    ] as Array<[string, (view: Movies) => Promise<void>]>) {
      it(`stays on the grid when ${how} empties a collection its sidebar row opened`, async () => {
        watchlistState.entries = [{
          accountId: 'x1', kind: 'vod', itemId: 'm0', name: 'Title 0',
          poster: '', rating: '', categoryId: '1', containerExtension: 'mp4', addedAt: 1,
        }];
        const { view } = await openCategory(3, '2', [vod('20', 'Movie 20', '2'), vod('10', 'Movie 10', '1')]);
        container.querySelector<HTMLElement>('[data-sidebar-key="side:watchlist"]')!
          .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
        pressKey(view, 'select');
        await settle();
        await empty(view);
        await settle();
        expect(container.querySelector('.catalog-layer-grid')?.classList.contains('catalog-layer-hidden')).toBe(false);
        expect(title()).toBe('Cat 1');
      });
    }

    it('gives the emptied collection\'s place to the first category without a reveal for the pointer', async () => {
      watchlistState.entries = [{
        accountId: 'x1', kind: 'vod', itemId: 'm0', name: 'Title 0',
        poster: '', rating: '', categoryId: '1', containerExtension: 'mp4', addedAt: 1,
      }];
      const { view } = await openCategory(3, '2', [vod('20', 'Movie 20', '2'), vod('10', 'Movie 10', '1')]);
      const hover = (el: Element) => el.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      hover(container.querySelector<HTMLElement>('[data-sidebar-key="side:watchlist"]')!);
      pressKey(view, 'select');
      await settle();
      setInputMode('pointer');
      try {
        container.querySelector<HTMLElement>('[data-collection-action="manage"]')!.click();
        Focus.flush();
        const reveal = vi.spyOn(view as unknown as { revealKey(key: string): unknown }, 'revealKey');
        container.querySelector<HTMLElement>('.catalog-grid [data-collection-action="remove"]')!.click();
        await settle();
        Focus.flush();
        expect(title()).toBe('Cat 1');
        expect(view.focusScope.focusKey).toBe(JSON.stringify(['grid', 'sidebar', 'side:c:1']));
        // A pointer pick lights the row where it is; only a key one reveals it.
        expect(reveal.mock.calls.filter(([key]) => key.indexOf('side:') >= 0)).toEqual([]);
      } finally {
        setInputMode('keys');
      }
    });

    it('unlinks a finished sidebar load from the view\'s requests', async () => {
      const { view } = await openCategory(12, '1', [vod('10', 'Movie 10', '1'), vod('80', 'Movie 80', '8')]);
      const session = (view as unknown as { requestSignal: AbortSignal }).requestSignal;
      const add = vi.spyOn(session, 'addEventListener');
      const remove = vi.spyOn(session, 'removeEventListener');
      pressKey(view, 'left');
      for (let i = 0; i < 7; i++) pressKey(view, 'down');
      pressKey(view, 'select');
      await settle();
      expect(title()).toBe('Cat 8');
      const added = add.mock.calls.filter(([type]) => type === 'abort').map(([, fn]) => fn);
      expect(added).toHaveLength(1);
      expect(remove.mock.calls.filter(([type, fn]) => type === 'abort' && fn === added[0])).toHaveLength(1);
    });

    it('cancels a sidebar load another row replaced', async () => {
      // Past the rails browse loads, so each row loads on its own.
      const { view } = await openCategory(12, '1', [vod('10', 'Movie 10', '1')]);
      const signals: Record<string, AbortSignal | undefined> = {};
      catalogMock.loadVodStreams.mockImplementation((_account: unknown, categoryId: string, signal?: AbortSignal) => {
        signals[categoryId] = signal;
        return new Promise(() => {});
      });
      pressKey(view, 'left');
      for (let i = 0; i < 7; i++) pressKey(view, 'down');
      for (const id of ['8', '9', '10']) {
        if (id !== '8') pressKey(view, 'down');
        pressKey(view, 'select');
        await settle();
        expect(signals[id]).toBeDefined();
      }
      expect(signals['8']?.aborted).toBe(true);
      expect(signals['9']?.aborted).toBe(true);
      expect(signals['10']?.aborted).toBe(false);
    });

    it('returns to the original grid after a Search result played over it', async () => {
      const { view } = await openCategory(2, '1', [vod('10', 'Movie', '1')]);
      catalogMock.loadVodInfo.mockResolvedValue({
        plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
        poster: '', imdbId: '', tmdbId: '', year: 0,
      });
      await view.openItem(account, vod('99', 'Found Movie'), vi.fn());
      view.suspendForPlayback();
      expect(container.querySelector('.catalog-grid')).toBeNull();
      view.refreshPlaybackState();
      pressKey(view, 'back');
      await settle();
      expect(container.querySelector('.catalog-grid .catalog-tile[data-item-id="10"]')).not.toBeNull();
    });

    it('loads a category again when a Search deep link cut its sidebar load short', async () => {
      const streams = ['1', '12'].map(cat => vod(`1${cat}`, `Movie ${cat}`, cat));
      const { view } = await openCategory(12, '1', streams);
      let first = true;
      catalogMock.loadVodStreams.mockImplementation((_account: unknown, categoryId: string) => {
        if (categoryId === '12' && first) {
          first = false;
          return new Promise(() => {});
        }
        return Promise.resolve(streams.filter(item => item.categoryId === categoryId));
      });
      catalogMock.loadVodInfo.mockResolvedValue({
        plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
        poster: '', imdbId: '', tmdbId: '', year: 0,
      });
      pressKey(view, 'left');
      for (let i = 0; i < 11; i++) pressKey(view, 'down');
      pressKey(view, 'select');
      await settle();
      expect(container.querySelector('.catalog-grid .catalog-hint')?.textContent).toBe('Loading…');
      await view.openItem(account, vod('99', 'Found Movie'), vi.fn());
      pressKey(view, 'back');
      await settle();
      expect(title()).toBe('Cat 12');
      expect(container.querySelector('.catalog-grid .catalog-hint')).toBeNull();
      expect(container.querySelector('.catalog-grid .catalog-tile[data-item-id="112"]')).not.toBeNull();
    });

    it('repaints the lock badges on the rows when the locks change', async () => {
      let locked = false;
      const lockState = vi.spyOn(ParentalControlService, 'groupLockState').mockImplementation((targets) =>
        (locked && targets.some(target => 'categoryId' in target && target.categoryId === '2') ? 'locked' : null));
      try {
        const { view } = await openCategory(2, '1', [vod('11', 'Movie 1')]);
        const badge = () => container.querySelector('.catalog-sidebar-item[data-sidebar-key="side:c:2"] .lock-badge.is-locked');
        expect(badge()).toBeNull();
        locked = true;
        view.refreshLocks();
        expect(badge()).not.toBeNull();
      } finally {
        lockState.mockRestore();
      }
    });

    it('starts the grid of an empty category in the grid, not on a sidebar row', async () => {
      await openCategory(2, '2', [vod('11', 'Movie 1', '1')]);
      const focused = container.querySelector<HTMLElement>('.catalog-layer-grid .focused');
      expect(focused?.closest('.catalog-grid')).not.toBeNull();
    });

    // A wheel moves the list at once, but its scroll event comes a frame later.
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const wheelTo = async (el: HTMLElement, top: number) => {
      // Past the frames that guard the view's own scroll.
      await frame();
      await frame();
      el.scrollTop = top;
    };
    const scrollEventLands = async (el: HTMLElement) => {
      el.dispatchEvent(new Event('scroll'));
      await frame();
    };

    it('finds a sidebar row by where the list is when a key lands before its scroll event', async () => {
      const { view } = await openCategory(60, '45', [vod('11', 'Movie 1', '45')]);
      const list = container.querySelector<HTMLElement>('.catalog-sidebar-list')!;
      expect(list.scrollTop).toBeGreaterThan(0);
      await wheelTo(list, 0);
      pressKey(view, 'left');
      await scrollEventLands(list);
      expect(focusedKey()).toBe('side:c:45');
    });

    it('keeps the keys on a sidebar row the list scrolled out of the DOM', async () => {
      const { view } = await openCategory(60, '1', [vod('11', 'Movie 1')]);
      pressKey(view, 'left');
      expect(focusedKey()).toBe('side:c:1');
      const internals = view as unknown as { sidebarRows: { setScrollOffset(offset: number): void }; renderSidebar(nav: HTMLElement): void };
      internals.sidebarRows.setScrollOffset(40 * 66);
      internals.renderSidebar(container.querySelector<HTMLElement>('.catalog-sidebar')!);
      expect(container.querySelector('[data-sidebar-key="side:c:1"]')).toBeNull();
      pressKey(view, 'down');
      expect(focusedKey()).toBe('side:c:2');
    });

    it('reads the collections for the sidebar only when it may change, not per grid step', async () => {
      const streams = Array.from({ length: 60 }, (_, i) => vod(`1${String(i)}`, `Movie ${String(i)}`, '1'));
      const { view } = await openCategory(2, '1', streams);
      const reads = vi.spyOn(view as unknown as { collectionEntries(kind: string): unknown[] }, 'collectionEntries');
      for (let i = 0; i < 4; i++) pressKey(view, 'down');
      expect(reads).not.toHaveBeenCalled();
      reads.mockRestore();
    });

    it('leaves the rows dark while a collection is managed, so Left stays in the grid', async () => {
      watchlistState.entries = ['11', '12'].map((itemId, i) => ({ accountId: 'x1', kind: 'vod', itemId, name: `Movie ${itemId}`,
        poster: '', rating: '', categoryId: '1', containerExtension: 'mp4', addedAt: i }));
      const { view } = await openCategory(1, '1', [vod('11', 'Movie 11'), vod('12', 'Movie 12')]);
      pressKey(view, 'left');
      pressKey(view, 'up');
      pressKey(view, 'select');
      await settle();
      container.querySelector<HTMLElement>('.catalog-layer-grid [data-collection-action="manage"]')!.click();
      await settle();
      expect(container.querySelector('.catalog-grid.catalog-managing')).not.toBeNull();
      expect(container.querySelectorAll('.catalog-sidebar-item[data-focusable]').length).toBe(0);
      const before = focusedKey();
      pressKey(view, 'left');
      expect(focusedKey()).toBe(before);
    });
  });

  // The grid virtualizer is only measured while rendering, so a call to
  // getTotalSize is the observable trace of a full grid render.
  const openGrid = async () => {
    const streams = Array.from(
      { length: 50 },
      (_, index) => vod(String(index), `Movie ${String(index)}`, '7'),
    );
    const cats = Array.from(
      { length: 7 },
      (_, index) => ({ id: String(index + 1), name: `Cat ${String(index + 1)}` }),
    );
    const { view } = await openWith(cats, streams);
    await openFromSidebar(view, '7');
    view.handleAction('right');
    return view;
  };

  it('leaves the scope key alone when a hidden layer reports a hover', async () => {
    const view = await openGrid();
    const key = view.focusScope.focusKey;
    expect(key).not.toBeNull();
    container.querySelector<HTMLElement>('.catalog-layer-hidden .catalog-tile[data-item-id]')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    expect(view.focusScope.focusKey).toBe(key);
  });

  it('moves focus inside the window without re-rendering the grid', async () => {
    const view = await openGrid();
    const rendered = vi.spyOn(VirtualGrid.prototype, 'getTotalSize');
    view.handleAction('right');
    expect(rendered).not.toHaveBeenCalled();
    expect(container.querySelector(
      '[data-grid-index="1"] [data-focusable].focused',
    )).not.toBeNull();
    expect(container.querySelector(
      '[data-grid-index="0"] [data-focusable].focused',
    )).toBeNull();
    rendered.mockRestore();
  });

  it('re-renders the grid once a focus move scrolls the window', async () => {
    const view = await openGrid();
    const rendered = vi.spyOn(VirtualGrid.prototype, 'getTotalSize');
    view.handleAction('down');
    expect(rendered).not.toHaveBeenCalled();
    view.handleAction('down');
    expect(rendered).toHaveBeenCalled();
    expect(container.querySelector(
      `[data-grid-index="${String(2 * GRID_COLUMNS)}"] [data-focusable].focused`,
    )).not.toBeNull();
    rendered.mockRestore();
  });

  it('scrolls a row the header pushes below the screen fully into view', async () => {
    const view = await openGrid();
    const grid = container.querySelector<HTMLElement>('.catalog-grid')!;
    const track = container.querySelector<HTMLElement>('.catalog-grid-track')!;
    let top = 0;
    Object.defineProperty(grid, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value; } });
    Object.defineProperty(grid, 'clientHeight', { configurable: true, value: 900 });
    grid.getBoundingClientRect = () => ({ top: 0 } as DOMRect);
    // A sort row wrapped at a large text size: the cells start 330px down.
    track.getBoundingClientRect = () => ({ top: 330 - grid.scrollTop } as DOMRect);
    pressKey(view, 'down');
    const index = Number(container.querySelector<HTMLElement>('.catalog-grid .focused')!
      .closest<HTMLElement>('[data-grid-index]')!.dataset.gridIndex);
    expect(index).toBeGreaterThan(0);
    const cell = container.querySelector<HTMLElement>(`[data-grid-index="${String(index)}"]`)!;
    const cellBottom = 330 + parseFloat(cell.style.top) + 395;
    expect(top).toBeGreaterThanOrEqual(cellBottom - 900);
  });

  it('renders the window once per step while Down is held, keeping one ring', async () => {
    const view = await openGrid();
    const grid = container.querySelector<HTMLElement>('.catalog-grid')!;
    const track = container.querySelector<HTMLElement>('.catalog-grid-track')!;
    // A smooth scroll still on its way: the live offset trails each write
    // by one step.
    let writes = 0;
    let live = 0;
    let target = 0;
    Object.defineProperty(grid, 'scrollTop', {
      configurable: true,
      get: () => live,
      set: (value: number) => { writes++; live = target; target = value; },
    });
    grid.getBoundingClientRect = () => ({ top: 0 } as DOMRect);
    track.getBoundingClientRect = () => ({ top: 126 - grid.scrollTop } as DOMRect);
    const rendered = vi.spyOn(VirtualGrid.prototype, 'getTotalSize');
    pressKey(view, 'down');
    pressKey(view, 'down');
    const perRender = rendered.mock.calls.length;
    expect(perRender).toBeGreaterThan(0);
    for (let step = 0; step < 4; step++) {
      rendered.mockClear();
      writes = 0;
      pressKey(view, 'down');
      expect(rendered.mock.calls.length).toBeLessThanOrEqual(perRender);
      expect(writes).toBeLessThanOrEqual(1);
      expect(container.querySelectorAll('.catalog-grid .focused')).toHaveLength(1);
    }
    expect(live).toBeLessThan(target);

    // The row in view by the window's own offset needs no scroll, however
    // far the live offset trails.
    rendered.mockClear();
    writes = 0;
    pressKey(view, 'right');
    expect(rendered).not.toHaveBeenCalled();
    expect(writes).toBe(0);
    expect(container.querySelectorAll('.catalog-grid .focused')).toHaveLength(1);
    rendered.mockRestore();
  });

  it('leaves free grid scrolling where it stops', async () => {
    const cats = Array.from(
      { length: 7 },
      (_, index) => ({ id: String(index + 1), name: `Cat ${String(index + 1)}` }),
    );
    const streams = Array.from(
      { length: 50 },
      (_, index) => vod(String(index), `Movie ${String(index)}`, '7'),
    );
    const { view } = await openWith(cats, streams);
    await openFromSidebar(view, '7');

    vi.useFakeTimers();
    try {
      const grid = container.querySelector<HTMLElement>('.catalog-grid')!;
      const track = container.querySelector<HTMLElement>('.catalog-grid-track')!;
      Object.defineProperty(grid, 'clientHeight', { value: 900, configurable: true });
      grid.getBoundingClientRect = () => ({ top: 0 } as DOMRect);
      track.getBoundingClientRect = () => ({ top: 126 - grid.scrollTop } as DOMRect);
      grid.scrollTop = 577;
      grid.dispatchEvent(new Event('scroll', { bubbles: true }));
      vi.advanceTimersByTime(1000);

      expect(grid.scrollTop).toBe(577);
    } finally {
      vi.useRealTimers();
    }
  });

  it('goes back to Live from the browse top level', async () => {
    const { view, handlers } = await openWith();
    view.handleAction('back');
    expect(handlers.onBack).toHaveBeenCalled();
  });

  it('refreshes the Continue rail from storage on each browse render', async () => {
    const { StorageService } = await import('../services/storage-service');
    const getResumeList = StorageService.getResumeList as ReturnType<typeof vi.fn>;
    getResumeList.mockReturnValue([]);
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0, poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    const { view } = await openWith();
    expect(container.textContent).not.toContain('Continue Watching');

    // A movie is watched, so a resume entry now exists; walking detail -> browse
    // should surface it without re-entering the section.
    getResumeList.mockReturnValue([
      { accountId: 'x1', kind: 'vod', itemId: '10', name: 'Movie One', poster: '', ext: 'mp4', position: 100, duration: 6000, updatedAt: 1 },
    ]);
    const tile = container.querySelector('.catalog-tile[data-item-id="10"]') as HTMLElement;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); await Promise.resolve();
    view.handleAction('back'); // detail -> browse re-render
    expect(container.textContent).toContain('Continue Watching');
  });
});

describe('Movies detail', () => {
  describe('art', () => {
    const images: Array<{ url: string; onload: (() => void) | null; onerror: (() => void) | null; removed: boolean }> = [];
    const image = (url: string) => images.find((img) => img.url === url)!;
    beforeEach(() => {
      images.length = 0;
      // Fake timers, so no 7s stall timer outlives its test.
      vi.useFakeTimers();
      vi.stubGlobal('Image', class {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        url = '';
        set src(value: string) { this.url = value; images.push(this); }
        removeAttribute(name: string) { if (name === 'src') this.removed = true; }
        removed = false;
      });
    });
    afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

    const backdropStyle = () => container.querySelector<HTMLElement>('.detail-backdrop')!.style.backgroundImage;
    const posterCard = () => container.querySelector('.detail-poster-art img')?.getAttribute('src') ?? null;

    async function openDetail(backdrop: string, info?: Promise<unknown>) {
      catalogMock.loadVodInfo.mockReturnValue(info ?? Promise.resolve({
        plot: 'A plot.', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
        poster: 'http://host/p.jpg', backdrop, subtitles: [], imdbId: '', tmdbId: '', year: 0,
      }));
      const opened = await openWith(undefined, [vod('10', 'Movie One')]);
      container.querySelector('.catalog-tile[data-item-id="10"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(opened.view, 'select');
      await Promise.resolve(); await Promise.resolve();
      return opened.view;
    }

    it('renders the copy at once and loads the backdrop before trying the poster', async () => {
      await openDetail('http://host/b.jpg');
      expect(container.querySelector('.detail-plot')?.textContent).toBe('A plot.');
      expect(images.map((img) => img.url)).toEqual(['http://host/b.jpg']);

      image('http://host/b.jpg').onload!();
      expect(backdropStyle()).toContain('b.jpg');
      expect(images.map((img) => img.url)).toEqual(['http://host/b.jpg']);
      expect(container.querySelector('.detail-poster-art')).toBeNull();
    });

    it('falls back to the poster when the backdrop fails, keeping the page node', async () => {
      await openDetail('http://host/gone.jpg');
      const page = container.querySelector('.movies-detail');
      image('http://host/gone.jpg').onerror!();
      image('http://host/p.jpg').onload!();
      expect(posterCard()).toBe('http://host/p.jpg');
      expect(container.querySelector('.movies-detail')).toBe(page);
    });

    it('shows no art at all when both images fail', async () => {
      await openDetail('http://host/gone.jpg');
      image('http://host/gone.jpg').onerror!();
      image('http://host/p.jpg').onerror!();
      expect(backdropStyle()).toBe('');
      expect(container.querySelector('.detail-poster-art')).toBeNull();
    });

    it('keeps the listed backdrop when the details name none', async () => {
      catalogMock.loadVodInfo.mockResolvedValue({
        plot: 'A plot.', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
        poster: 'http://host/p.jpg', backdrop: '', subtitles: [], imdbId: '', tmdbId: '', year: 0,
      });
      const { view } = await openWith(undefined, [{ ...vod('10', 'Movie One'), backdrop: 'http://host/listed.jpg' }]);
      container.querySelector('.catalog-tile[data-item-id="10"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      await Promise.resolve(); await Promise.resolve();
      image('http://host/listed.jpg').onload!();
      expect(backdropStyle()).toContain('listed.jpg');
    });

    it('does not paint another account\'s backdrop for a title with the same id', async () => {
      const view = await openDetail('http://host/b.jpg');
      image('http://host/b.jpg').onload!();
      pressKey(view, 'back');
      catalogMock.loadVodInfo.mockReturnValue(new Promise(() => {}));
      await view.open({ ...account, id: 'x2' });
      container.querySelector('.catalog-tile[data-item-id="10"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      await Promise.resolve();
      expect(backdropStyle()).toBe('');
    });

    it('waits for the details before trying the poster', async () => {
      let resolveInfo: (info: unknown) => void = () => {};
      catalogMock.loadVodInfo.mockReturnValue(new Promise((resolve) => { resolveInfo = resolve; }));
      const { view } = await openWith(undefined, [{ ...vod('10', 'Movie One'), poster: 'http://host/p.jpg' }]);
      container.querySelector('.catalog-tile[data-item-id="10"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      await Promise.resolve();
      expect(images).toEqual([]);
      resolveInfo({
        plot: 'A plot.', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
        poster: 'http://host/p.jpg', backdrop: 'http://host/b.jpg', subtitles: [], imdbId: '', tmdbId: '', year: 0,
      });
      await Promise.resolve(); await Promise.resolve();
      expect(images.map((img) => img.url)).toEqual(['http://host/b.jpg']);
    });

    it('tries the poster when the backdrop stalls, and lets a late backdrop replace it', async () => {
      await openDetail('http://host/slow.jpg');
      vi.advanceTimersByTime(7000);
      image('http://host/p.jpg').onload!();
      expect(posterCard()).toBe('http://host/p.jpg');
      image('http://host/slow.jpg').onload!();
      expect(backdropStyle()).toContain('slow.jpg');
      expect(posterCard()).toBeNull();
    });

    it('remembers art for only so many titles, keeping what is on screen', async () => {
      const limits = CONFIG.XTREAM as { ART_CACHE_MAX_ITEMS: number };
      const cap = limits.ART_CACHE_MAX_ITEMS;
      limits.ART_CACHE_MAX_ITEMS = 4;
      try {
        catalogMock.loadVodInfo.mockImplementation((_account: unknown, id: string) => Promise.resolve({
          plot: 'A plot.', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
          poster: 'http://host/p.jpg', backdrop: `http://host/b${id}.jpg`,
          subtitles: [], imdbId: '', tmdbId: '', year: 0,
        }));
        const ids = Array.from({ length: 10 }, (_, i) => `${10 + i}`);
        const { view } = await openWith(undefined, ids.map(id => vod(id, `Movie ${id}`)));
        const maps = view as unknown as { art: Map<string, string>; itemBackdrops: Map<string, string> };
        const openTitle = async (id: string) => {
          container.querySelector(`.catalog-tile[data-item-id="${id}"]`)!
            .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
          pressKey(view, 'select');
          await microtasks();
        };
        for (const id of ids) {
          await openTitle(id);
          images.filter(img => img.url === `http://host/b${id}.jpg`).pop()!.onload!();
          expect(backdropStyle()).toContain(`b${id}.jpg`);
          expect(maps.art.size).toBeLessThanOrEqual(4);
          expect(maps.itemBackdrops.size).toBeLessThanOrEqual(4);
          pressKey(view, 'back');
        }
        // A title whose art was dropped checks it again and still shows it.
        await openTitle('10');
        images.filter(img => img.url === 'http://host/b10.jpg').pop()!.onload!();
        expect(backdropStyle()).toContain('b10.jpg');
      } finally {
        limits.ART_CACHE_MAX_ITEMS = cap;
      }
    });

    it('drops art requests past the cap once they settle or are given up, ignoring late answers', async () => {
      const limits = CONFIG.XTREAM as { ART_CACHE_MAX_ITEMS: number };
      const cap = limits.ART_CACHE_MAX_ITEMS;
      limits.ART_CACHE_MAX_ITEMS = 3;
      try {
        const { view } = await openWith(undefined, [vod('10', 'Movie One')]);
        const internals = view as unknown as { art: Map<string, string>; artState(url: string): string };
        const request = (prefix: string) => {
          const urls = [1, 2, 3, 4, 5].map(n => `http://host/${prefix}${n}.jpg`);
          urls.forEach(url => internals.artState(url));
          return urls;
        };
        const settled = request('a');
        expect(internals.art.size).toBe(5);
        settled.forEach((url, i) => (i % 2 ? image(url).onerror! : image(url).onload!)());
        expect(internals.art.size).toBeLessThanOrEqual(3);
        // Only one answers; the rest answer only after they are given up.
        const stalled = request('b');
        image(stalled[0]).onload!();
        const late = stalled.slice(1).map(url => image(url).onload!);
        vi.advanceTimersByTime(60000);
        expect(internals.art.size).toBeLessThanOrEqual(3);
        const before = [...internals.art];
        late.forEach(answer => answer());
        expect([...internals.art]).toEqual(before);
      } finally {
        limits.ART_CACHE_MAX_ITEMS = cap;
      }
    });

    it('cancels a backdrop given up on and asks again on a revisit, keeping the poster meanwhile', async () => {
      const view = await openDetail('http://host/slow.jpg');
      vi.advanceTimersByTime(7000);
      image('http://host/p.jpg').onload!();
      expect(posterCard()).toBe('http://host/p.jpg');
      const stalled = image('http://host/slow.jpg');
      vi.advanceTimersByTime(60000 - 7000);
      expect(stalled.removed).toBe(true);
      expect(stalled.onload).toBeNull();
      expect(stalled.onerror).toBeNull();
      expect((view as unknown as { art: Map<string, string> }).art.has('http://host/slow.jpg')).toBe(false);
      pressKey(view, 'back');
      container.querySelector('.catalog-tile[data-item-id="10"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      await Promise.resolve(); await Promise.resolve();
      expect(images.filter(img => img.url === 'http://host/slow.jpg')).toHaveLength(2);
      expect(posterCard()).toBe('http://host/p.jpg');
      images.filter(img => img.url === 'http://host/slow.jpg')[1].onload!();
      expect(backdropStyle()).toContain('slow.jpg');
    });

    it('ignores details that arrive after the section was left', async () => {
      let resolveInfo: (info: unknown) => void = () => {};
      const view = await openDetail('', new Promise((resolve) => { resolveInfo = resolve; }));
      view.deactivate();
      const render = vi.spyOn(view as unknown as { renderDetail(): void }, 'renderDetail');
      resolveInfo({
        plot: 'A plot.', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
        poster: 'http://host/p.jpg', backdrop: 'http://host/b.jpg', subtitles: [], imdbId: '', tmdbId: '', year: 0,
      });
      await microtasks();
      expect(render).not.toHaveBeenCalled();
      expect(images).toEqual([]);
    });

    it('cancels every art download when the section is left', async () => {
      const view = await openDetail('http://host/b.jpg');
      const pending = image('http://host/b.jpg');
      view.deactivate();
      expect(pending.removed).toBe(true);
      expect(pending.onload).toBeNull();
      expect((view as unknown as { art: Map<string, string>; artRequests: Map<string, unknown> }).art
        .has('http://host/b.jpg')).toBe(false);
      expect((view as unknown as { artRequests: Map<string, unknown> }).artRequests.size).toBe(0);
    });

    it('re-renders the detail only for its own art', async () => {
      catalogMock.loadVodInfo.mockReturnValue(new Promise(() => {}));
      const { view } = await openWith(undefined,
        [vod('10', 'Movie One'), { ...vod('11', 'Movie Two'), backdrop: 'http://host/other.jpg' }]);
      container.querySelector('.catalog-tile[data-item-id="11"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      vi.advanceTimersByTime(400);
      container.querySelector('.catalog-tile[data-item-id="10"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      const render = vi.spyOn(view as unknown as { renderDetail(): void }, 'renderDetail');
      image('http://host/other.jpg').onload!();
      expect(render).not.toHaveBeenCalled();
    });

    it('paints art that loaded while Search covered the detail once it shows again', async () => {
      const view = await openDetail('http://host/b.jpg');
      container.classList.add('view', 'hidden');
      image('http://host/b.jpg').onload!();
      expect(backdropStyle()).toBe('');
      container.classList.remove('hidden');
      view.ensureLoaded(account);
      expect(backdropStyle()).toContain('b.jpg');
    });

    it('keeps a working listed backdrop when the details name a broken one, and remembers only what loaded', async () => {
      catalogMock.loadVodInfo.mockResolvedValue({
        plot: 'A plot.', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
        poster: 'http://host/p.jpg', backdrop: 'http://host/broken.jpg', subtitles: [], imdbId: '', tmdbId: '', year: 0,
      });
      const { view } = await openWith(undefined, [{ ...vod('10', 'Movie One'), backdrop: 'http://host/listed.jpg' }]);
      container.querySelector('.catalog-tile[data-item-id="10"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      await Promise.resolve(); await Promise.resolve();
      image('http://host/broken.jpg').onerror!();
      image('http://host/listed.jpg').onload!();
      expect(backdropStyle()).toContain('listed.jpg');
      expect(posterCard()).toBeNull();
    });

    it('retries a failed backdrop when the title is opened again', async () => {
      const view = await openDetail('http://host/b.jpg');
      image('http://host/b.jpg').onerror!();
      pressKey(view, 'back');
      images.length = 0;
      container.querySelector('.catalog-tile[data-item-id="10"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      await Promise.resolve(); await Promise.resolve();
      expect(images.map((img) => img.url)).toContain('http://host/b.jpg');
    });

    it('keeps waiting for the details when a quick reopen outlives the first load', async () => {
      let rejectFirst: (err: unknown) => void = () => {};
      catalogMock.loadVodInfo
        .mockReturnValueOnce(new Promise((_, reject) => { rejectFirst = reject; }))
        .mockReturnValueOnce(new Promise(() => {}));
      const movie = { ...vod('10', 'Movie One'), poster: 'http://host/p.jpg' };
      const { view } = await openWith(undefined, [movie]);
      const open = () => {
        container.querySelector('.catalog-tile[data-item-id="10"]')!
          .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
        pressKey(view, 'select');
      };
      open();
      pressKey(view, 'back');
      open();
      rejectFirst(new DOMException('aborted', 'AbortError'));
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      (view as unknown as { renderDetail(): void }).renderDetail();
      expect(images.map((img) => img.url)).not.toContain('http://host/p.jpg');
    });

    it('falls back to the listed backdrop when the details\' one stalls', async () => {
      catalogMock.loadVodInfo.mockResolvedValue({
        plot: 'A plot.', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
        poster: 'http://host/p.jpg', backdrop: 'http://host/stalled.jpg', subtitles: [], imdbId: '', tmdbId: '', year: 0,
      });
      const { view } = await openWith(undefined, [{ ...vod('10', 'Movie One'), backdrop: 'http://host/listed.jpg' }]);
      container.querySelector('.catalog-tile[data-item-id="10"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      await Promise.resolve(); await Promise.resolve();
      vi.advanceTimersByTime(7000);
      image('http://host/listed.jpg')!.onload!();
      expect(backdropStyle()).toContain('listed.jpg');
    });

    it('keeps a backdrop URL inside its CSS url()', async () => {
      const url = "http://host/a.jpg');position:fixed;background:red;('";
      await openDetail(url);
      image(url).onload!();
      const backdrop = container.querySelector<HTMLElement>('.detail-backdrop')!;
      expect(backdrop.style.position).toBe('');
      expect(backdrop.getAttribute('style')).toContain('a.jpg%27%29');
    });

    it('loads and paints a backdrop URL with stray whitespace as the same URL', async () => {
      await openDetail(' http://host/b.jpg\r\n');
      image('http://host/b.jpg').onload!();
      expect(backdropStyle()).toBe('url("http://host/b.jpg")');
    });

    it('does not re-render a hidden view when art loads', async () => {
      await openDetail('http://host/b.jpg');
      container.classList.add('view', 'hidden');
      image('http://host/b.jpg').onload!();
      expect(backdropStyle()).toBe('');
    });

    it('paints a reopened title\'s backdrop before its details load', async () => {
      const view = await openDetail('http://host/b.jpg');
      image('http://host/b.jpg').onload!();
      pressKey(view, 'back');
      catalogMock.loadVodInfo.mockReturnValue(new Promise(() => {}));
      container.querySelector('.catalog-tile[data-item-id="10"]')!
        .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
      pressKey(view, 'select');
      await Promise.resolve();
      expect(backdropStyle()).toContain('b.jpg');
    });
  });

  it('removes only the movie progress and moves focus off the disappearing detail action', async () => {
    storageMock.getResume.mockReturnValue({
      accountId: 'x1', kind: 'vod', itemId: '10', name: 'Title 1', poster: '', ext: 'mp4',
      position: 100, duration: 600, updatedAt: 1,
    });
    catalogMock.loadVodInfo.mockResolvedValue(null);
    const { view } = await openWith();
    const tile = container.querySelector<HTMLElement>('.catalog-tile[data-item-id="10"]')!;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    pressKey(view, 'select');
    await Promise.resolve();
    const remove = container.querySelector<HTMLElement>('[data-action="remove-resume"]')!;
    remove.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    storageMock.clearResume.mockImplementationOnce(() => { storageMock.getResume.mockReturnValue(null); });
    pressKey(view, 'select');
    expect(storageMock.clearResume).toHaveBeenCalledExactlyOnceWith('x1', 'vod', '10');
    expect(storageMock.removeWatchlist).not.toHaveBeenCalled();
    expect(container.querySelector('[data-action="remove-resume"]')).toBeNull();
    expect(container.querySelector('.movies-detail .focused')?.getAttribute('data-key')).toBe('play');
    expect(toastMock.showToast).toHaveBeenCalledWith('Removed from Continue Watching');
  });

  it('adds and removes the movie from Watchlist without losing button focus', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
      poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    const { view } = await openWith();
    const tile = container.querySelector('.catalog-tile[data-item-id="10"]') as HTMLElement;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); await Promise.resolve();

    const button = container.querySelector('[data-action="watchlist"]') as HTMLElement;
    button.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(storageMock.toggleWatchlist).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'x1', kind: 'vod', itemId: '10', name: 'Movie One',
    }));
    expect(container.querySelector('[data-action="watchlist"]')?.textContent).toContain('Remove from Watchlist');
    Focus.flush();
    expect(container.querySelector('.focused')?.getAttribute('data-key')).toBe('watchlist');
    expect(toastMock.showToast).toHaveBeenLastCalledWith('Added to Watchlist');

    view.handleAction('select');
    expect(container.querySelector('[data-action="watchlist"]')?.textContent).toContain('Add to Watchlist');
    expect(toastMock.showToast).toHaveBeenLastCalledWith('Removed from Watchlist');
  });

  it('shows a movie shorter than a minute as 1 min, not 0', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 40,
      poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    const { view } = await openWith([{ id: '1', name: 'Cat A' }], [vod('10', 'Movie One')]);
    const tile = container.querySelector('.catalog-tile[data-item-id="10"]') as HTMLElement;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); await Promise.resolve();
    const detail = container.querySelector('.movies-detail')?.textContent ?? '';
    expect(detail).toContain('1 min');
    expect(detail).not.toContain('0 min');
  });

  it('uses detail rating and extension when the movie listing lacks them', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: 'Plot', releaseDate: '', durationSecs: 0, rating: '8.4', containerExtension: 'mkv',
    });
    const item = { ...vod('10', 'Movie One'), containerExtension: '' };
    const { view, handlers } = await openWith([{ id: '1', name: 'Cat A' }], [item]);
    await view.openItem(account, item, vi.fn());
    expect(container.querySelector('.detail-meta')?.textContent).toContain('8.4');
    const play = container.querySelector<HTMLElement>('[data-action="play"]')!;
    play.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onPlayVod).toHaveBeenCalledWith(expect.objectContaining({
      url: 'http://host:8080/movie/u/p/10.mkv',
    }));
  });

  it('renders plot/meta and a Play button, and plays from the start', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: 'A plot.', cast: 'Actor A', director: 'Dir A', genre: 'Drama',
      releaseDate: '2020-05-01', durationSecs: 3600, poster: 'http://host:8080/p.jpg',
      imdbId: '', tmdbId: '', year: 0,
    });
    const { view, handlers } = await openWith([{ id: '1', name: 'Cat A' }], [vod('10', 'Movie One')]);
    const tile = container.querySelector('.catalog-tile[data-item-id="10"]') as HTMLElement;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); await Promise.resolve();

    expect(container.querySelector('.detail-plot')?.textContent).toContain('A plot.');
    expect(container.textContent).toContain('Drama');
    expect(container.textContent).toContain('2020');

    const play = container.querySelector('[data-action="play"]') as HTMLElement;
    play.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onPlayVod).toHaveBeenCalledWith(expect.objectContaining({
      itemId: '10', accountId: 'x1', kind: 'vod', resumeSecs: 0,
      url: 'http://host:8080/movie/u/p/10.mp4',
      watchlistQueue: undefined,
    }));
  });

  it('offers Resume when a resume point exists and passes its position', async () => {
    const { StorageService } = await import('../services/storage-service');
    (StorageService.getResume as ReturnType<typeof vi.fn>).mockReturnValue(
      { accountId: 'x1', kind: 'vod', itemId: '10', name: 'Movie One', poster: '', position: 900, duration: 3600, updatedAt: 1 },
    );
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 3600, poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    const { view, handlers } = await openWith([{ id: '1', name: 'Cat A' }], [vod('10', 'Movie One')]);
    const tile = container.querySelector('.catalog-tile[data-item-id="10"]') as HTMLElement;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); await Promise.resolve();

    const resume = container.querySelector('[data-action="resume"]') as HTMLElement;
    expect(resume).not.toBeNull();
    resume.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onPlayVod).toHaveBeenCalledWith(expect.objectContaining({ resumeSecs: 900 }));
  });

  it('refreshes the detail actions when playback creates a resume point', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 3600,
      poster: '', imdbId: '', tmdbId: '', year: 0,
    });
    const { view } = await openWith();
    const tile = container.querySelector('.catalog-tile[data-item-id="10"]') as HTMLElement;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); await Promise.resolve();
    expect(container.querySelector('[data-action="resume"]')).toBeNull();

    storageMock.getResume.mockReturnValue({
      accountId: 'x1', kind: 'vod', itemId: '10', name: 'Movie One', poster: '',
      ext: 'mp4', position: 20, duration: 3600, updatedAt: 1,
    });
    view.refreshPlaybackState();
    expect(container.querySelector('[data-action="resume"]')).not.toBeNull();
  });

  it('backs out of detail to the browse view', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({ plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0, poster: '', imdbId: '', tmdbId: '', year: 0 });
    const { view, handlers } = await openWith();
    const tile = container.querySelector('.catalog-tile[data-item-id="10"]') as HTMLElement;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); await Promise.resolve();
    view.handleAction('back');
    expect(container.querySelector('.catalog-browse')).not.toBeNull();
    expect(handlers.onBack).not.toHaveBeenCalled();
  });

  it('forwards searchMeta.tmdbId to onPlayVod when currentInfo has it', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: 'p', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0, poster: '',
      imdbId: '1375666', tmdbId: '27205', year: 2010,
    });
    const { view, handlers } = await openWith([{ id: '1', name: 'Cat A' }], [vod('10', 'Movie One')]);
    const tile = container.querySelector('.catalog-tile[data-item-id="10"]') as HTMLElement;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); await Promise.resolve();
    const play = container.querySelector('[data-action="play"]') as HTMLElement;
    play.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    expect(handlers.onPlayVod).toHaveBeenCalledWith(expect.objectContaining({
      searchMeta: { imdbId: '1375666', tmdbId: '27205', year: 2010 },
    }));
  });

  it('preserves detail focus across the info re-render instead of snapping to the first button', async () => {
    const { StorageService } = await import('../services/storage-service');
    (StorageService.getResume as ReturnType<typeof vi.fn>).mockReturnValue(
      { accountId: 'x1', kind: 'vod', itemId: '10', name: 'Movie One', poster: '', position: 900, duration: 3600, updatedAt: 1 },
    );
    let resolveInfo!: (v: unknown) => void;
    catalogMock.loadVodInfo.mockReturnValue(new Promise((r) => { resolveInfo = r; }));
    const { view } = await openWith([{ id: '1', name: 'Cat A' }], [vod('10', 'Movie One')]);
    const tile = container.querySelector('.catalog-tile[data-item-id="10"]') as HTMLElement;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await Promise.resolve(); // info-less render committed; focus lands on the first button (Resume)
    const play = container.querySelector('[data-action="play"]') as HTMLElement;
    play.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true })); // move focus to Play
    expect(container.querySelector('.focused')?.getAttribute('data-key')).toBe('play');
    resolveInfo({ plot: 'x', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0, poster: '', imdbId: '', tmdbId: '', year: 0 });
    await Promise.resolve(); await Promise.resolve(); // info re-render
    expect(container.querySelector('.focused')?.getAttribute('data-key')).toBe('play');
  });
});

describe('Movies deep-link (openItem)', () => {
  it('opens a movie detail directly and Back returns to Search via the callback', async () => {
    catalogMock.loadVodInfo.mockResolvedValue({ plot: 'Deep plot.', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0, poster: '', imdbId: '', tmdbId: '', year: 0 });
    const handlers = { onRevealTabBar: vi.fn(), onBack: vi.fn(), onPlayVod: vi.fn() };
    const onDetailBack = vi.fn();
    const view = new Movies(container, handlers);
    Focus.setBase(() => view.focusScope);
    await view.openItem(account, vod('42', 'Deep Movie', '9'), onDetailBack);
    expect(container.querySelector('.movies-detail')).not.toBeNull();
    expect(container.textContent).toContain('Deep Movie');
    // No browse is loaded underneath; Back returns to Search via the callback.
    expect(container.querySelector('.catalog-browse')).toBeNull();
    const logs = vi.spyOn(console, 'log');
    view.handleAction('back');
    Focus.flush();
    expect(eventLines(logs, 'nav.focus.repaired')).toEqual([]);
    logs.mockRestore();
    expect(onDetailBack).toHaveBeenCalledTimes(1);
    expect(handlers.onBack).not.toHaveBeenCalled(); // did not fall through to Live
  });
});

describe('Movies account-switch race', () => {
  it('a superseded a1 open() cannot clobber a2 rails (account-switch race)', async () => {
    const a1: PlaylistEntry = { id: 'a1', name: 'A1', url: 'http://host/a', source: 'xtream', xtream: { username: 'u1', password: 'p1' } };
    const a2: PlaylistEntry = { id: 'a2', name: 'A2', url: 'http://host/a', source: 'xtream', xtream: { username: 'u2', password: 'p2' } };

    let resolveA1Cats!: (v: unknown) => void;
    let resolveA2Cats!: (v: unknown) => void;
    let resolveA2Streams!: (v: unknown) => void;

    catalogMock.loadVodCategories
      .mockReturnValueOnce(new Promise((r) => { resolveA1Cats = r; }))
      .mockReturnValueOnce(new Promise((r) => { resolveA2Cats = r; }));
    // a1's categories guard fires before loadVodStreams is called for a1,
    // so only one stream load occurs (for a2).
    catalogMock.loadVodStreams
      .mockReturnValueOnce(new Promise((r) => { resolveA2Streams = r; }));

    const handlers = { onRevealTabBar: vi.fn(), onBack: vi.fn(), onPlayVod: vi.fn() };
    const view = new Movies(container, handlers);
    Focus.setBase(() => view.focusScope);

    // Start both opens concurrently; neither has resolved yet.
    const p1 = view.open(a1);
    const a1Signal = catalogMock.loadVodCategories.mock.calls[0][1] as AbortSignal;
    const p2 = view.open(a2);
    expect(a1Signal.aborted).toBe(true);
    expect(catalogMock.loadVodCategories.mock.calls[1][1]).toBeInstanceOf(AbortSignal);

    // Resolve a2's categories; wait for open(a2) to resume and call loadVodStreams.
    resolveA2Cats([{ id: 'c2', name: 'Cat Bravo' }]);
    await Promise.resolve(); await Promise.resolve();
    resolveA2Streams([vod('v2', 'Bravo Movie', 'c2')]);
    await p2;

    // Resolve a1's stale categories last — first guard discards them.
    resolveA1Cats([{ id: 'c1', name: 'Cat Alpha' }]);
    await p1;

    expect(container.textContent).toContain('Bravo Movie');
    expect(container.textContent).not.toContain('Alpha Movie');
    expect(container.textContent).toContain('Cat Bravo');
    expect(container.textContent).not.toContain('Cat Alpha');
  });
});

describe('Movies progressive rails', () => {
  const cats = (count: number) => Array.from({ length: count }, (_, i) => ({ id: String(i + 1), name: `Cat ${String(i + 1)}` }));
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const requested = () => catalogMock.loadVodStreams.mock.calls.map((call) => call[1] as string);
  const railKeys = () => Array.from(container.querySelectorAll<HTMLElement>('.catalog-browse [data-rail-key^="cat:"]'))
    .map((rail) => rail.dataset.railKey);
  const hover = (el: HTMLElement) => el.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  // Category loads that resolve only when the test says so; the rest resolve at once.
  function deferLoads(deferred: string[]) {
    const pending: Record<string, (items: VodItem[]) => void> = {};
    catalogMock.loadVodStreams.mockImplementation((_a: PlaylistEntry, categoryId: string) =>
      deferred.includes(categoryId)
        ? new Promise<VodItem[]>((resolve) => { pending[categoryId] = resolve; })
        : Promise.resolve([vod(`${categoryId}0`, `Movie ${categoryId}`, categoryId)]));
    return (categoryId: string, items = [vod(`${categoryId}0`, `Movie ${categoryId}`, categoryId)]) =>
      pending[categoryId](items);
  }
  function newView() {
    const view = new Movies(container, { onRevealTabBar: vi.fn(), onBack: vi.fn(), onPlayVod: vi.fn() });
    Focus.setBase(() => view.focusScope);
    return view;
  }

  it('drops every category list and the detail when the section is left, and a late rail keeps them dropped', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(3));
    catalogMock.loadVodInfo.mockResolvedValue({
      plot: 'A plot.', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
      poster: '', backdrop: '', subtitles: [], imdbId: '', tmdbId: '', year: 0,
    });
    const resolve = deferLoads(['3']);
    const view = newView();
    void view.open(account);
    await settle();
    hover(container.querySelector<HTMLElement>('.catalog-tile[data-item-id="10"]')!);
    view.handleAction('select');
    await settle();
    const state = view as unknown as {
      categories: unknown[]; railSlots: unknown[]; sidebarCategoryIndex: Map<string, number>;
      sources: Map<string, unknown>; currentVod: unknown; currentInfo: unknown;
    };
    expect(state.currentInfo).not.toBeNull();
    expect(Array.from(state.sources.keys()).sort()).toEqual(['1', '2']);

    view.deactivate();
    const dropped = () => {
      expect(state.categories).toEqual([]);
      expect(state.railSlots).toEqual([]);
      expect(state.sidebarCategoryIndex.size).toBe(0);
      expect(state.sources.size).toBe(0);
      expect(state.currentVod).toBeNull();
      expect(state.currentInfo).toBeNull();
      expect(container.querySelector('.catalog-tile, .movies-detail')).toBeNull();
    };
    dropped();
    resolve('3');
    await settle();
    dropped();
  });

  it('shows a fast rail without waiting for a slower one above it', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(3));
    const resolve = deferLoads(['1']);
    const view = newView();
    const opening = view.open(account);
    await settle();

    expect(railKeys()).toEqual(['cat:1', 'cat:2', 'cat:3']);
    expect(container.querySelector('.catalog-tile[data-item-id="20"]')).not.toBeNull();
    expect(container.querySelector('.catalog-tile[data-item-id="30"]')).not.toBeNull();
    const slow = container.querySelector<HTMLElement>('[data-rail-key="cat:1"]')!;
    expect(slow.hasAttribute('data-rail-pending')).toBe(true);
    expect(slow.querySelector('.catalog-tile[data-item-id]')).toBeNull();
    // The focus waits on the slow rail's skeleton, then moves to its first title.
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:1', 'pending:1:0']));

    resolve('1');
    await opening;
    await settle();
    expect(slow.hasAttribute('data-rail-pending')).toBe(false);
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:1', 'i:1:10']));
    expect(container.querySelector('.catalog-hero-title')?.textContent).toBe('Movie 1');
  });

  it('loads only the rails on screen and the next one, then more as browsing scrolls', async () => {
    Object.assign(layout, { on: true, height: 1080, scroll: 0 });
    catalogMock.loadVodCategories.mockResolvedValue(cats(7));
    deferLoads([]);
    const view = newView();
    await view.open(account);

    // Rails 1 and 2 reach the screen; rail 3 is the next one below.
    expect(requested().sort()).toEqual(['1', '2', '3']);
    expect(railKeys()).toEqual(['cat:1', 'cat:2', 'cat:3', 'cat:4', 'cat:5', 'cat:6']);
    expect(container.querySelector('[data-rail-key="cat:4"]')?.hasAttribute('data-rail-pending')).toBe(true);

    layout.scroll = 1000;
    container.querySelector('.catalog-rails')!.dispatchEvent(new Event('scroll'));
    await frame();
    await settle();
    expect(requested().sort()).toEqual(['1', '2', '3', '4', '5']);
    expect(container.querySelector('.catalog-tile[data-item-id="40"]')).not.toBeNull();
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:1', 'i:1:10']));
  });

  it('skips unloaded rails above the viewport on a jump to the last rail', async () => {
    Object.assign(layout, { on: true, height: 1080, scroll: 0 });
    catalogMock.loadVodCategories.mockResolvedValue(cats(6));
    deferLoads([]);
    const view = newView();
    await view.open(account);
    expect(requested()).toEqual(['1', '2', '3']);
    layout.scroll = RAIL_TOP + 4 * RAIL_STRIDE;
    container.querySelector('.catalog-rails')!.dispatchEvent(new Event('scroll'));
    await frame();
    await settle();
    expect(requested()).toEqual(['1', '2', '3', '5', '6']);
  });

  it('defers a late offscreen page that needs a full read after hiding a title', async () => {
    Object.assign(layout, { on: true, height: 1080, scroll: 0 });
    catalogMock.loadVodCategories.mockResolvedValue(cats(6));
    catalogMock.loadVodInfo.mockResolvedValue(null);
    deferLoads([]);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const source = createPagedDataSource({
      version: 'v1', count: CATEGORY_PAGE_THRESHOLD + 1, chunkSize: CATALOG_CHUNK_SIZE,
    }, pages.CATALOG_PAGE_SIZE, async (_start, length) => {
      await wait;
      return { status: 'ok', rows: Array.from({ length }, (_, i) => vod(String(i), `Title ${i}`)) };
    });
    vi.stubGlobal('indexedDB', (await import('fake-indexeddb')).indexedDB);
    const open = vi.spyOn(pages, 'openMovieCategory').mockImplementation(async (_, id) => id === '1'
      ? Object.assign(source, { genres: [], timestamp: Date.now() }) : { status: 'unpaged' });
    const view = newView();
    try {
      const opening = view.open(account);
      await settle();
      const scroll = async (top: number) => {
        layout.scroll = top;
        container.querySelector('.catalog-rails')!.dispatchEvent(new Event('scroll'));
        await frame();
        await settle();
      };
      await scroll(RAIL_TOP + 4 * RAIL_STRIDE);
      hover(container.querySelector<HTMLElement>('[data-item-id="60"]')!);
      pressKey(view, 'select');
      await settle();
      hover(container.querySelector<HTMLElement>('[data-action="hide"]')!);
      pressKey(view, 'select');
      expect(watchlistState.marks['vod|60']?.hidden).toBe(true);
      pressKey(view, 'back');
      release();
      await opening;
      await settle();
      expect(requested()).not.toContain('1');
      await scroll(0);
      expect(requested().filter(id => id === '1')).toHaveLength(1);
    } finally {
      release();
      view.deactivate();
      open.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('loads the rail after the one the focus moves to', async () => {
    catalogMock.loadVodCategories.mockResolvedValue(cats(6));
    const resolve = deferLoads(['3']);
    const view = newView();
    await view.open(account);
    expect(requested().sort()).toEqual(['1', '2']);

    hover(container.querySelector<HTMLElement>('.catalog-tile[data-item-id="20"]')!);
    expect(requested().sort()).toEqual(['1', '2', '3']);

    // Focus resting on a loading rail's skeleton lands on its first title.
    hover(container.querySelector<HTMLElement>('[data-key="pending:3:0"]')!);
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:3', 'pending:3:0']));
    expect(requested().sort()).toEqual(['1', '2', '3', '4']);
    resolve('3');
    await settle();
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:3', 'i:3:30']));
    expect(requested()).not.toContain('5');
  });

  it('keeps the hero a title picked while focus waits on a skeleton and another rail lands', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(4));
    const resolve = deferLoads(['3', '4']);
    const view = newView();
    void view.open(account);
    await settle();
    const title = () => container.querySelector('.catalog-hero-title')?.textContent;
    hover(container.querySelector<HTMLElement>('.catalog-tile[data-item-id="20"]')!);
    expect(title()).toBe('Movie 2');
    hover(container.querySelector<HTMLElement>('[data-key="pending:3:0"]')!);

    resolve('4');
    await settle();
    expect(container.querySelector('.catalog-tile[data-item-id="40"]')).not.toBeNull();
    expect(title()).toBe('Movie 2');
  });

  it('keeps the leading hero a sort put up when a rail lands after it', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(3));
    const resolve = deferLoads(['3']);
    const view = newView();
    void view.open(account);
    await settle();
    const title = () => container.querySelector('.catalog-hero-title')?.textContent;
    hover(container.querySelector<HTMLElement>('.catalog-tile[data-item-id="20"]')!);
    expect(title()).toBe('Movie 2');
    container.querySelector<HTMLElement>('.catalog-browse .dropdown-trigger')!.click();
    container.querySelector<HTMLElement>('.catalog-browse [data-dropdown-value="name"]')!.click();
    expect(title()).toBe('Movie 1');

    resolve('3');
    await settle();
    expect(container.querySelector('.catalog-tile[data-item-id="30"]')).not.toBeNull();
    expect(title()).toBe('Movie 1');
    expect(view.focusScope.focusKey).not.toContain('i:');
  });

  it('loads a rail again after a Search deep link canceled it', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(2));
    catalogMock.loadVodInfo.mockResolvedValue({ plot: '', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0, poster: '', imdbId: '', tmdbId: '', year: 0 });
    const resolve = deferLoads(['1']);
    const view = newView();
    void view.open(account);
    await settle();
    await view.openItem(account, vod('99', 'Found Movie'), vi.fn());
    resolve('1');
    await settle();
    expect(container.querySelector('.catalog-browse .catalog-tile[data-item-id="10"]')).toBeNull();

    view.leaveDeepLink();
    view.ensureLoaded(account);
    await settle();
    expect(requested().filter(id => id === '1')).toHaveLength(2);
    resolve('1');
    await settle();
    expect(container.querySelector('.catalog-browse .catalog-tile[data-item-id="10"]')).not.toBeNull();
    expect(container.querySelector('[data-rail-key="cat:1"]')?.hasAttribute('data-rail-pending')).toBe(false);
  });

  it('loads the rails on screen when the section is shown again after loading hidden', async () => {
    catalogMock.loadVodCategories.mockResolvedValue(cats(6));
    deferLoads([]);
    const view = newView();
    // Browse renders while the section is hidden behind Search: nothing measures.
    await view.open(account);
    expect(requested().sort()).toEqual(['1', '2']);

    Object.assign(layout, { on: true, height: 1080, scroll: 0 });
    view.ensureLoaded(account);
    await settle();
    expect(requested().sort()).toEqual(['1', '2', '3']);
    expect(catalogMock.loadVodCategories).toHaveBeenCalledTimes(1);
  });

  it('keeps a grid open when a rail lands under it, and shows the rail on Back', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(7));
    const resolve = deferLoads(['2']);
    const view = newView();
    void view.open(account);
    await settle();
    catalogMock.loadVodStreams.mockResolvedValue([vod('70', 'Movie 7', '7')]);
    await openFromSidebar(view, '7');
    expect(container.querySelector('.catalog-layer-grid')?.classList.contains('catalog-layer-hidden')).toBe(false);

    resolve('2');
    await settle();
    expect(container.querySelector('.catalog-layer-grid')?.classList.contains('catalog-layer-hidden')).toBe(false);
    expect(container.querySelector('.catalog-layer-browse')?.classList.contains('catalog-layer-hidden')).toBe(true);
    expect(container.querySelectorAll('.catalog-grid .catalog-tile[data-item-id]').length).toBe(1);
    expect(container.querySelector('.catalog-grid .catalog-tile[data-item-id="70"]')).not.toBeNull();

    view.handleAction('back');
    expect(container.querySelector('.catalog-browse .catalog-tile[data-item-id="20"]')).not.toBeNull();
    expect(container.querySelector('[data-rail-pending]')).toBeNull();
  });

  it('moves the focus past a rail that landed empty to the next rail with titles', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(3));
    const resolve = deferLoads(['1']);
    const view = newView();
    const opening = view.open(account);
    await settle();
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:1', 'pending:1:0']));

    resolve('1', []);
    await opening;
    await settle();
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:2', 'i:2:20']));
  });

  it('moves the focus past a failed rail and an empty one after it', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(3));
    let fail: (err: Error) => void = () => {};
    catalogMock.loadVodStreams.mockImplementation((_a: PlaylistEntry, categoryId: string) => {
      if (categoryId === '1') return new Promise<VodItem[]>((_resolve, reject) => { fail = reject; });
      if (categoryId === '2') return Promise.resolve([]);
      return Promise.resolve([vod(`${categoryId}0`, `Movie ${categoryId}`, categoryId)]);
    });
    const view = newView();
    const opening = view.open(account);
    await settle();
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:1', 'pending:1:0']));

    fail(new Error('network'));
    await opening;
    await settle();
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:3', 'i:3:30']));
  });

  it('moves the focus to All Categories once the last rail with titles landed empty', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(2));
    const resolve = deferLoads(['1', '2']);
    const view = newView();
    void view.open(account);
    await settle();
    hover(container.querySelector<HTMLElement>('[data-key="pending:2:0"]')!);
    resolve('1', []);
    await settle();
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:2', 'pending:2:0']));

    resolve('2', []);
    await settle();
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', '', 'all-categories']));
  });

  it('drops a rail that landed empty and lists its category in the grid sidebar', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(3));
    const resolve = deferLoads(['2']);
    const view = newView();
    const opening = view.open(account);
    await settle();

    resolve('2', []);
    await opening;
    await settle();
    expect(railKeys()).toEqual(['cat:1', 'cat:3']);
    await openFromSidebar(view, '2');
    expect(container.querySelector('.catalog-sidebar-item[data-sidebar-key="side:c:2"]')).not.toBeNull();
    expect(container.querySelector('.catalog-grid-title')?.textContent).toBe('Cat 2');
  });

  it('measures the rails once a frame however often they scroll', async () => {
    Object.assign(layout, { on: true, height: 1080, scroll: 0 });
    catalogMock.loadVodCategories.mockResolvedValue(cats(7));
    deferLoads([]);
    const view = newView();
    await view.open(account);
    const near = vi.spyOn(view as unknown as { requestNearRails(): void }, 'requestNearRails')
      .mockImplementation(() => {});
    const rails = container.querySelector('.catalog-rails')!;
    for (let i = 0; i < 3; i++) rails.dispatchEvent(new Event('scroll'));
    expect(near).not.toHaveBeenCalled();
    await frame();
    expect(near).toHaveBeenCalledTimes(1);
  });

  it('keeps the column the focus held on a loading rail once its titles land', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(2));
    const resolve = deferLoads(['2']);
    const view = newView();
    void view.open(account);
    await settle();
    expect(container.querySelectorAll('[data-rail-key="cat:2"] [data-focusable]').length).toBeGreaterThan(4);
    hover(container.querySelector<HTMLElement>('[data-key="pending:2:4"]')!);

    resolve('2', Array.from({ length: 10 }, (_, i) => vod(`2${String(i)}`, `Movie 2-${String(i)}`, '2')));
    await settle();
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:2', 'i:2:24']));
  });

  it('counts a category in the grid sidebar as soon as its rail lands behind the grid', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(3));
    const resolve = deferLoads(['2']);
    const view = newView();
    void view.open(account);
    await settle();
    hover(container.querySelector<HTMLElement>('[data-all-categories]')!);
    view.handleAction('select');
    await settle();
    const count = () => container.querySelector('[data-sidebar-key="side:c:2"] .catalog-sidebar-count')?.textContent;
    expect(count()).toBeUndefined();

    resolve('2', [vod('20', 'Movie 20', '2'), vod('21', 'Movie 21', '2')]);
    await settle();
    expect(count()).toBe('2');
  });

  it('opens All Categories on its sidebar row at once while the first category still loads', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(3));
    const resolve = deferLoads(['1']);
    const view = newView();
    void view.open(account);
    await settle();
    hover(container.querySelector<HTMLElement>('[data-all-categories]')!);
    view.handleAction('select');
    expect(container.querySelector('.catalog-loading')).toBeNull();
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['grid', 'sidebar', 'side:c:1']));

    resolve('1');
    await settle();
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['grid', 'sidebar', 'side:c:1']));
    expect(container.querySelector('.catalog-grid .catalog-tile[data-item-id="10"]')).not.toBeNull();
  });

  it('keeps the focus on the next rail when a loading rail it rested on the See all of comes back empty', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(3));
    const resolve = deferLoads(['2']);
    const view = newView();
    void view.open(account);
    await settle();
    hover(container.querySelector<HTMLElement>('[data-rail-see-all][data-category-id="2"]')!);
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:2', 'see-all:2']));

    resolve('2', []);
    await settle();
    expect(railKeys()).toEqual(['cat:1', 'cat:3']);
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:3', 'i:3:30']));
  });

  it('moves the focus to All Categories when every rail fails', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(3));
    const failures: Array<(err: Error) => void> = [];
    catalogMock.loadVodStreams.mockImplementation(() =>
      new Promise<VodItem[]>((_resolve, reject) => { failures.push(reject); }));
    const view = newView();
    const opening = view.open(account);
    await settle();
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', 'cat:1', 'pending:1:0']));

    failures.forEach(fail => fail(new Error('network')));
    await opening;
    await settle();
    expect(railKeys()).toEqual([]);
    expect(view.focusScope.focusKey).toBe(JSON.stringify(['browse', '', 'all-categories']));
  });

  it('opens a grid on the request of the rail still loading for its category', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(7));
    const resolve = deferLoads(['2']);
    const view = newView();
    void view.open(account);
    await settle();
    expect(requested().filter(id => id === '2')).toHaveLength(1);
    hover(container.querySelector<HTMLElement>('[data-rail-see-all][data-category-id="2"]')!);
    view.handleAction('select');
    await settle();
    expect(container.querySelector('.catalog-layer-grid')?.classList.contains('catalog-layer-hidden')).toBe(false);

    resolve('2');
    await settle();
    expect(requested().filter(id => id === '2')).toHaveLength(1);
    expect(container.querySelector('.catalog-grid .catalog-tile[data-item-id="20"]')).not.toBeNull();
  });

  it('shows a rail that landed under the sort menu once a pointer click closes it', async () => {
    tallScreen();
    catalogMock.loadVodCategories.mockResolvedValue(cats(2));
    const resolve = deferLoads(['2']);
    const view = newView();
    const opening = view.open(account);
    await settle();
    const trigger = () => container.querySelector<HTMLElement>('.catalog-sort .dropdown-trigger')!;
    trigger().click();
    expect(container.querySelector('.catalog-sort .dropdown.open')).not.toBeNull();

    resolve('2');
    await opening;
    await settle();
    expect(container.querySelector('[data-rail-key="cat:2"]')?.hasAttribute('data-rail-pending')).toBe(true);
    trigger().click();
    expect(container.querySelector('.catalog-sort .dropdown.open')).toBeNull();
    expect(container.querySelector('[data-rail-pending]')).toBeNull();
    expect(container.querySelector('.catalog-tile[data-item-id="20"]')).not.toBeNull();
  });

  it('drops a rail that lands after the section closed or switched accounts', async () => {
    const a2: PlaylistEntry = { ...account, id: 'x2', name: 'Y' };
    catalogMock.loadVodCategories.mockResolvedValue(cats(2));
    const resolve = deferLoads(['1']);
    const view = newView();
    void view.open(account);
    await settle();
    view.deactivate();
    resolve('1');
    await settle();
    expect(container.querySelector('.catalog-tile[data-item-id="10"]')).toBeNull();
    expect(container.querySelector('[data-rail-key="cat:1"]')).toBeNull();
    expect(requested().filter((id) => id === '1')).toHaveLength(1);

    const resolveAgain = deferLoads(['1']);
    void view.open(account);
    await settle();
    catalogMock.loadVodCategories.mockResolvedValue([{ id: 'b1', name: 'Cat Bravo' }]);
    catalogMock.loadVodStreams.mockResolvedValue([vod('b10', 'Bravo Movie', 'b1')]);
    await view.open(a2);
    resolveAgain('1', [vod('a10', 'Alpha Movie', '1')]);
    await settle();
    expect(container.textContent).toContain('Bravo Movie');
    expect(container.textContent).not.toContain('Alpha Movie');
    expect(container.textContent).not.toContain('Cat 1');
  });
});

describe('Movies detail translation', () => {
  const info = {
    plot: 'An old plot.', cast: '', director: '', genre: '', releaseDate: '', durationSecs: 0,
    poster: '', imdbId: '', tmdbId: '', year: 0,
  };
  const button = () => container.querySelector<HTMLElement>('.movies-detail [data-key="translate"]');
  const title = () => container.querySelector('.movies-detail .detail-title')!.textContent;
  const plot = () => container.querySelector('.movies-detail .detail-plot')!.textContent;

  async function openDetail() {
    catalogMock.loadVodInfo.mockResolvedValue(info);
    const { view, handlers } = await openWith();
    await view.openItem(account, vod('42', 'Movie Alpha'), vi.fn());
    return { view, handlers };
  }

  function select(view: Movies, key: string): void {
    view.focusScope.track(JSON.stringify(['detail', '', key]));
    Focus.flush();
    view.handleAction('select');
  }

  beforeEach(() => {
    // Earlier tests' views stay on the page, and their late art would ask for their own details.
    Array.from(document.body.children).forEach(el => { if (el !== container) el.remove(); });
    vi.useFakeTimers();
    llmMock.isReady.mockReturnValue(true);
    llmMock.translateVod.mockResolvedValue({ title: 'Film Alpha', description: 'Eine alte Handlung.' });
  });
  afterEach(() => {
    resetProgramTranslationForTests();
    llmMock.isReady.mockReturnValue(false);
    // A view left on the page would still ask for its own detail's translation.
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('offers Translate only once AI is set up', async () => {
    llmMock.isReady.mockReturnValue(false);
    await openDetail();
    expect(button()).toBeNull();
  });

  it('translates the title and plot in place, and shows the original again', async () => {
    const { view } = await openDetail();
    expect(button()!.textContent).toContain('Translate with AI');

    select(view, 'translate');
    expect(button()!.classList.contains('on')).toBe(true);
    expect(button()!.textContent).toContain('Show original');
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);

    expect(llmMock.translateVod).toHaveBeenCalledTimes(1);
    expect(llmMock.translateVod.mock.calls[0][0]).toEqual({ title: 'Movie Alpha', description: 'An old plot.' });
    expect(title()).toBe('Film Alpha');
    expect(plot()).toBe('AI translation · Eine alte Handlung.');
    expect(container.querySelector('.movies-detail .detail-plot .ai-icon')).not.toBeNull();

    select(view, 'translate');
    expect(ProgramTranslation.active).toBe(false);
    expect(title()).toBe('Movie Alpha');
    expect(plot()).toBe('An old plot.');
  });

  it('sends nothing for a movie parental controls protect', async () => {
    vi.spyOn(ParentalControlService, 'protects').mockReturnValue(true);
    ProgramTranslation.toggle();
    await openDetail();
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(button()).toBeNull();
    expect(llmMock.translateVod).not.toHaveBeenCalled();
    expect(plot()).toBe('An old plot.');
  });

  it('asks again for a failed translation when Translate is pressed', async () => {
    llmMock.translateVod.mockRejectedValueOnce(new LlmError('network', 'offline'));
    const { view } = await openDetail();
    select(view, 'translate');
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(plot()).toBe('Translation failed · An old plot.');
    expect(button()!.getAttribute('aria-label')).toBe('Translate with AI');
    expect(button()!.classList.contains('on')).toBe(false);

    select(view, 'translate');
    expect(ProgramTranslation.active).toBe(true);
    // The press asks again at once, without the focus pause.
    expect(llmMock.translateVod).toHaveBeenCalledTimes(2);
    expect(plot()).toBe('Translating… · An old plot.');
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(llmMock.translateVod).toHaveBeenCalledTimes(2);
    expect(plot()).toBe('AI translation · Eine alte Handlung.');
  });

  it('files a movie without a category of its own under the rail that lists it', async () => {
    // Parental controls are on, but its rail is not locked.
    vi.spyOn(ParentalControlService, 'enabled', 'get').mockReturnValue(true);
    vi.spyOn(ParentalControlService, 'protects').mockReturnValue(false);
    catalogMock.loadVodInfo.mockResolvedValue(info);
    const { view, handlers } = await openWith([{ id: '7', name: 'Cat A' }], [vod('10', 'Movie Alpha', '')]);
    const tile = container.querySelector<HTMLElement>('[data-rail-key="cat:7"] .catalog-tile[data-item-id="10"]')!;
    expect(tile.dataset.categoryId).toBe('7');
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await vi.advanceTimersByTimeAsync(0);
    expect(button()).not.toBeNull();

    select(view, 'watchlist');
    expect(storageMock.toggleWatchlist).toHaveBeenCalledWith(expect.objectContaining({ itemId: '10', categoryId: '7' }));
    select(view, 'play');
    expect(handlers.onPlayVod).toHaveBeenCalledWith(expect.objectContaining({ itemId: '10', categoryId: '7' }));
  });

  it('lends no rail category to another account\'s title with the same id', async () => {
    vi.spyOn(ParentalControlService, 'enabled', 'get').mockReturnValue(true);
    vi.spyOn(ParentalControlService, 'protects').mockReturnValue(false);
    catalogMock.loadVodInfo.mockResolvedValue(info);
    ProgramTranslation.toggle();
    const { view } = await openWith([{ id: '7', name: 'Cat A' }], [vod('10', 'Movie Alpha', '')]);
    const tile = container.querySelector<HTMLElement>('[data-rail-key="cat:7"] .catalog-tile[data-item-id="10"]')!;
    tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await vi.advanceTimersByTimeAsync(0);
    view.handleAction('back');
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    llmMock.translateVod.mockClear();

    // A Search deep link to account B's title 10, whose category nothing has listed.
    const other: PlaylistEntry = { ...account, id: 'x2' };
    await view.openItem(other, { ...vod('10', 'Movie Bravo', ''), accountId: 'x2' }, vi.fn());
    expect(title()).toBe('Movie Bravo');
    expect(button()).toBeNull();
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(llmMock.translateVod).not.toHaveBeenCalled();
  });

  it('keeps back a movie without a category of its own that a locked rail lists', async () => {
    // Only the rail's category is locked; the movie doesn't name it.
    vi.spyOn(ParentalControlService, 'protects').mockImplementation(request =>
      JSON.stringify(request).indexOf('"categoryId":"7"') >= 0);
    catalogMock.loadVodInfo.mockResolvedValue(info);
    ProgramTranslation.toggle();
    const { view } = await openWith([{ id: '7', name: 'Cat A' }], [vod('10', 'Movie Alpha', '')]);
    const tile = container.querySelector<HTMLElement>('[data-rail-key="cat:7"] .catalog-tile[data-item-id="10"]')!;
        tile.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    view.handleAction('select');
    await vi.advanceTimersByTimeAsync(0);
    expect(container.querySelector('.movies-detail .detail-plot')).not.toBeNull();
    expect(button()).toBeNull();
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(llmMock.translateVod).not.toHaveBeenCalled();
  });

  it('sends nothing for a movie played or left before the focus rested', async () => {
    ProgramTranslation.toggle();
    const { view, handlers } = await openDetail();
    select(view, 'play');
    expect(handlers.onPlayVod).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(llmMock.translateVod).not.toHaveBeenCalled();

    view.refreshPlaybackState();
    view.handleAction('back');
    await vi.advanceTimersByTimeAsync(TRANSLATION_DWELL_MS);
    expect(llmMock.translateVod).not.toHaveBeenCalled();
  });
});
