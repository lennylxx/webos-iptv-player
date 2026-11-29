import { expect, type Page } from '../helpers';
import { hover } from '../navigation-helpers';
import { type Screen, openTab, ownKeys } from './shared';

type Section = 'movies' | 'series';

const CATALOG_BROWSE: Omit<Screen, 'name' | 'open' | 'scope'> = {
  root: '#view-movies',
  focusables: '[data-focusable]',
  columns: [],
  tags: [],
  cross: [],
};

// A catalog grid beside its category sidebar. Browse stays resident under
// the grid with the same title keys; only the shown layer's elements are
// navigable, and so keep unique ids.
const CATALOG_GRID: Omit<Screen, 'name' | 'open' | 'scope'> = {
  ...CATALOG_BROWSE,
  focusables: '.catalog-layer:not(.catalog-layer-hidden) [data-focusable]',
  columns: [['categories', '.catalog-sidebar'], ['grid', '.catalog-grid']],
  cross: [
    { from: 'categories', direction: 'right', to: 'grid', why: 'Right enters the grid where it was left' },
    { from: 'grid', direction: 'left', to: 'categories', why: 'Left from the start of a line returns to the category shown', fromEdge: true },
  ],
};

// Three series categories of 30, so rails fill the screen. Series One stays
// first in Cat B.
async function seedSeries(page: Page): Promise<void> {
  const categories = ['2', '3', '4'];
  await page.route('**/player_api.php*', (route) => {
    const url = new URL(route.request().url());
    const action = url.searchParams.get('action');
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (action === 'get_series_categories') {
      return json(categories.map((id) => ({ category_id: id, category_name: `Cat ${'ABCD'[Number(id) - 1]}` })));
    }
    if (action !== 'get_series') return route.fallback();
    const asked = url.searchParams.get('category_id');
    return json((asked ? [asked] : categories).flatMap((id) => Array.from({ length: 30 }, (_, i) => (
      id === '2' && i === 0 ? { series_id: 20, name: 'Series One', cover: '', category_id: '2' }
        : { series_id: Number(id) * 1000 + i, name: `Series ${id}-${String(i)}`, cover: '', category_id: id }))));
  });
}

async function openSeeAll(page: Page, s: Screen, section: Section, id: string, title: string): Promise<void> {
  const seeAll = page.locator(`#view-${section} .catalog-see-all[data-category-id="${id}"]`);
  await expect(seeAll).toHaveCount(1);
  await ownKeys(page, s);
  await hover(seeAll);
  await page.keyboard.press('Enter');
  await expect(page.locator(`#view-${section} .catalog-grid-title`)).toHaveText(title);
  await expect(page.locator(`#view-${section} .catalog-grid .catalog-tile`).first()).toBeVisible();
}

// Continue Watching and Watchlist titles in the first movie category, so
// browse leads with their rails and the grid's sidebar lists them.
async function seedCollections(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const watchlist: Record<string, unknown> = {};
    const resume: Record<string, unknown> = {};
    for (let i = 0; i < 8; i++) {
      watchlist[`x1|vod|w${String(i)}`] = { accountId: 'x1', kind: 'vod', itemId: `w${String(i)}`, name: `Title ${String(i)}`,
        poster: '', rating: '', categoryId: '1', containerExtension: 'mp4', addedAt: 8 - i };
      resume[`x1|vod|r${String(i)}`] = { accountId: 'x1', kind: 'vod', itemId: `r${String(i)}`, name: `Title ${String(i)}`,
        poster: '', ext: 'mp4', categoryId: '1', position: 100, duration: 600, updatedAt: 8 - i };
    }
    localStorage.setItem('iptv_watchlist', JSON.stringify(watchlist));
    localStorage.setItem('iptv_resume', JSON.stringify(resume));
  });
}

// The grid of a sidebar row: the row OK switches to, from category 1's grid.
async function openSidebarRow(page: Page, s: Screen, key: string): Promise<void> {
  await openTab(page, 'movies');
  // The rail's own See all, as the collection rails push its titles below.
  const link = page.locator('#view-movies [data-rail-see-all][data-category-id="1"]');
  await expect(link).toHaveCount(1);
  await ownKeys(page, s);
  await hover(link);
  await page.keyboard.press('Enter');
  await expect(page.locator('#view-movies .catalog-grid-title')).toHaveText('Cat A');
  await hover(page.locator(`#view-movies [data-sidebar-key="${key}"]`));
  await page.keyboard.press('Enter');
  await expect(page.locator('#view-movies .catalog-collection-actions')).toBeVisible();
}

// Sixty movie categories of 24, so the grid's sidebar scrolls its window.
async function seedManyCategories(page: Page): Promise<void> {
  await page.route('**/player_api.php*', (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.searchParams.get('action') === 'get_vod_categories') {
      return json(Array.from({ length: 60 }, (_, i) => ({ category_id: String(i + 1), category_name: `Category ${String(i + 1)}` })));
    }
    if (url.searchParams.get('action') === 'get_vod_streams') {
      const id = url.searchParams.get('category_id') ?? '1';
      return json(Array.from({ length: 24 }, (_, i) => ({
        stream_id: Number(id) * 100 + i, name: `Movie ${id}-${String(i)}`, stream_icon: '', container_extension: 'mp4', category_id: id,
      })));
    }
    return route.fallback();
  });
}

const TRAILER = 'trailer0001';

// Movie One and Series One with a trailer, so their detail offers it, and the
// YouTube notice still unread, so the first trailer asks before it opens.
async function seedTrailers(page: Page): Promise<void> {
  await page.route('**/player_api.php*', (route) => {
    const url = route.request().url();
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.includes('get_vod_info')) {
      return json({ info: { plot: 'A plot.', duration_secs: 3600, youtube_trailer: TRAILER } });
    }
    if (url.includes('get_series_info')) {
      return json({
        info: { name: 'Series One', plot: 'A series plot.', youtube_trailer: TRAILER },
        episodes: { 1: [{ id: '11', title: 'Episode 1', season: 1, episode_num: 1,
          container_extension: 'mp4', info: { duration_secs: 600, plot: 'An episode.' } }] },
      });
    }
    return route.fallback();
  });
  await page.addInitScript(() => {
    window.open = () => null;
  });
}

// Watchlist and Continue Watching series, so the Series browse leads with
// their rails.
async function seedSeriesCollections(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const watchlist: Record<string, unknown> = {};
    const resume: Record<string, unknown> = {};
    for (let i = 0; i < 8; i++) {
      watchlist[`x1|series|s${String(i)}`] = { accountId: 'x1', kind: 'series', itemId: `s${String(i)}`, name: `Title ${String(i)}`,
        poster: '', rating: '', categoryId: '2', containerExtension: 'mp4', addedAt: 8 - i };
      resume[`x1|episode|e${String(i)}`] = { accountId: 'x1', kind: 'episode', itemId: `e${String(i)}`, name: `Title ${String(i)}`,
        poster: '', ext: 'mp4', categoryId: '2', position: 100, duration: 600, updatedAt: 8 - i };
    }
    localStorage.setItem('iptv_watchlist', JSON.stringify(watchlist));
    localStorage.setItem('iptv_resume', JSON.stringify(resume));
  });
}

const TILE: Record<Section, string> = { movies: '10', series: '20' };

async function openDetail(page: Page, section: Section): Promise<void> {
  await openTab(page, section);
  const tile = page.locator(`#view-${section} .catalog-tile[data-item-id="${TILE[section]}"]`).first();
  await expect(tile).toBeVisible();
  await hover(tile);
  await page.keyboard.press('Enter');
  await expect(page.locator(`#view-${section} .detail-actions [data-key="trailer"]`)).toBeVisible();
}

const detail = (section: Section, name: string): Screen => ({
  ...CATALOG_GRID,
  name,
  scope: `${section}.catalog:detail`,
  root: `#view-${section}`,
  columns: [],
  cross: [],
  seed: seedTrailers,
  async open(page) {
    await openDetail(page, section);
  },
});

const trailerPrompt = (section: Section, name: string): Screen => ({
  name,
  scope: `prompt.${section}.trailer`,
  root: '.confirmation-prompt',
  focusables: '[data-focusable]',
  columns: [],
  tags: [],
  cross: [],
  seed: seedTrailers,
  async open(page) {
    await openDetail(page, section);
    const trailer = page.locator(`#view-${section} .detail-actions [data-key="trailer"]`);
    await hover(trailer);
    await page.keyboard.press('Enter');
    await expect(page.locator('.confirmation-prompt [data-key="confirm"]')).toHaveClass(/focused/);
  },
});

// The sort menu over browse, opened on its active option. Left closes it.
const sortMenu = (section: Section, name: string, seed?: (page: Page) => Promise<void>): Screen => ({
  name,
  // Below collection rails the menu opens past the screen's bottom edge,
  // and Down scrolls its options into view.
  followScroll: !!seed,
  scope: `${section}.catalog:menu`,
  root: `#${section}-browse-sort.open`,
  focusables: '.dropdown-option',
  columns: [],
  tags: [],
  cross: [],
  seed,
  closedBy: {
    keys: ['left'],
    closed: (page) => page.locator(`#${section}-browse-sort`).evaluate((el) => !el.classList.contains('open')),
  },
  async open(page) {
    const trigger = page.locator(`#${section}-browse-sort .dropdown-trigger`);
    if (!await page.locator(`#view-${section}`).isVisible()) {
      await openTab(page, section);
      await expect(page.locator(`#view-${section} .catalog-layer-browse .catalog-tile`).first()).toBeVisible();
    }
    await hover(trigger);
    await page.keyboard.press('Enter');
    await expect(page.locator(`#${section}-browse-sort`)).toHaveClass(/open/);
    await expect(page.locator(`#${section}-browse-sort .dropdown-option.focused`)).toHaveCount(1);
  },
});

const collectionPrompt = (section: Section, name: string, seed: (page: Page) => Promise<void>,
  enter: (page: Page) => Promise<void>): Screen => ({
  name,
  scope: `prompt.${section}.collection`,
  root: '.confirmation-prompt',
  focusables: '[data-focusable]',
  columns: [],
  tags: [],
  cross: [],
  seed,
  async open(page) {
    await enter(page);
    await hover(page.locator(`#view-${section} [data-collection-action="clear"]`));
    await page.keyboard.press('Enter');
    await expect(page.locator('.confirmation-prompt .focused')).toHaveCount(1);
  },
});

async function manageSeriesWatchlist(page: Page): Promise<void> {
  await openTab(page, 'series');
  const manage = page.locator('#view-series [data-collection-manage="watchlist"]');
  await expect(manage).toHaveCount(1);
  await hover(manage);
  await page.keyboard.press('Enter');
  await expect(page.locator('#view-series .catalog-grid.catalog-managing')).toHaveCount(1);
}

// What openSidebarRow waits to own the keys before it hovers.
const MOVIES_GRID: Screen = { ...CATALOG_GRID, name: 'Movies grid', scope: 'movies.catalog:grid', open: async () => {} };

export const catalogScreens: Screen[] = [
  {
    ...CATALOG_BROWSE,
    name: 'Movies',
    scope: 'movies.catalog:browse',
    async open(page) {
      await openTab(page, 'movies');
      await expect(page.locator('#view-movies .catalog-see-all[data-category-id="2"]')).toHaveCount(1);
    },
    async check(page) {
      const focused = page.locator('#view-movies .catalog-browse .focused');
      const tile = (rail: string, n: number) =>
        page.locator(`#view-movies [data-rail-key="cat:${rail}"] .catalog-rail-track [data-focusable]`).nth(n);
      // Down from a rail passes the See all of the rail below; Up stops on it
      // and Up again goes back to the column it came from.
      await hover(tile('1', 2));
      await page.keyboard.press('ArrowDown');
      await expect(focused).toHaveCount(1);
      expect(await focused.evaluate((el) => !!el.closest('[data-rail-key="cat:2"] .catalog-rail-track'))).toBe(true);
      await page.keyboard.press('ArrowUp');
      await expect(focused).toHaveAttribute('data-rail-see-all', '');
      await page.keyboard.press('ArrowUp');
      await expect(tile('1', 2)).toHaveClass(/focused/);
      // All Categories holds its own row: Left and Right stay on it.
      const entry = page.locator('#view-movies [data-all-categories]');
      await hover(entry);
      for (const key of ['ArrowLeft', 'ArrowRight']) {
        await page.keyboard.press(key);
        await expect(entry).toHaveClass(/focused/);
      }
    },
  },
  {
    ...CATALOG_BROWSE,
    name: 'Movies with collections',
    scope: 'movies.catalog:browse',
    seed: seedCollections,
    async open(page) {
      await openTab(page, 'movies');
      await expect(page.locator('#view-movies [data-rail-key="continue"]')).toHaveCount(1);
      await expect(page.locator('#view-movies [data-rail-key="watchlist"]')).toHaveCount(1);
    },
  },
  {
    ...CATALOG_GRID,
    name: 'Movies Continue Watching grid',
    scope: 'movies.catalog:grid',
    seed: seedCollections,
    async open(page) {
      await openSidebarRow(page, this, 'side:continue');
    },
  },
  {
    ...CATALOG_GRID,
    name: 'Movies Watchlist managing',
    scope: 'movies.catalog:manage',
    seed: seedCollections,
    // The sidebar takes no keys while the grid is managed.
    cross: [],
    async open(page) {
      await openSidebarRow(page, this, 'side:watchlist');
      await hover(page.locator('#view-movies [data-collection-action="manage"]'));
      await page.keyboard.press('Enter');
      await expect(page.locator('#view-movies .catalog-grid.catalog-managing')).toHaveCount(1);
    },
  },
  {
    ...CATALOG_GRID,
    name: 'Movies grid at 150%',
    scope: 'movies.catalog:grid',
    async seed(page) {
      await page.addInitScript(() => localStorage.setItem('iptv_text_size', JSON.stringify('150')));
    },
    async open(page) {
      await openTab(page, 'movies');
      await openSeeAll(page, this, 'movies', '1', 'Cat A');
    },
  },
  {
    ...CATALOG_GRID,
    name: 'Movies See all',
    scope: 'movies.catalog:grid',
    async open(page) {
      await openTab(page, 'movies');
      await openSeeAll(page, this, 'movies', '1', 'Cat A');
    },
  },
  {
    ...CATALOG_GRID,
    name: 'Movies sidebar of many categories',
    scope: 'movies.catalog:grid',
    seed: seedManyCategories,
    // Up and Down scroll the virtualized sidebar past what it first shows.
    followScroll: true,
    async open(page) {
      await openTab(page, 'movies');
      await openSeeAll(page, this, 'movies', '1', 'Category 1');
      await page.keyboard.press('ArrowLeft');
      await expect(page.locator('#view-movies .catalog-sidebar-item.focused')).toHaveAttribute('data-sidebar-key', 'side:c:1');
    },
  },
  {
    ...CATALOG_GRID,
    name: 'Movies sidebar far category',
    scope: 'movies.catalog:grid',
    seed: seedManyCategories,
    followScroll: true,
    async open(page) {
      await openTab(page, 'movies');
      await openSeeAll(page, this, 'movies', '1', 'Category 1');
      const ring = page.locator('#view-movies .catalog-sidebar-item.focused');
      await page.keyboard.press('ArrowLeft');
      for (let i = 0; i < 44; i++) await page.keyboard.press('ArrowDown');
      await expect(ring).toHaveAttribute('data-sidebar-key', 'side:c:45');
      await page.keyboard.press('Enter');
      await expect(page.locator('#view-movies .catalog-grid-title')).toHaveText('Category 45');
      await expect(page.locator('#view-movies .catalog-grid .catalog-tile').first()).toBeVisible();
      await page.keyboard.press('ArrowRight');
      await expect(page.locator('#view-movies .catalog-grid .catalog-tile.focused')).toHaveCount(1);
    },
    async check(page) {
      // Left from the grid finds the far row after the list scrolled away.
      const list = page.locator('#view-movies .catalog-sidebar-list');
      await list.evaluate((el) => { el.scrollTop = 0; });
      await page.keyboard.press('ArrowLeft');
      const ring = page.locator('#view-movies .catalog-sidebar-item.focused');
      await expect(ring).toHaveAttribute('data-sidebar-key', 'side:c:45');
      expect(await ring.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const l = el.closest('.catalog-sidebar-list')!.getBoundingClientRect();
        return r.top >= l.top && r.bottom <= l.bottom;
      })).toBe(true);
    },
  },
  {
    ...CATALOG_GRID,
    name: 'Series See all',
    scope: 'series.catalog:grid',
    root: '#view-series',
    seed: seedSeries,
    async open(page) {
      await openTab(page, 'series');
      await openSeeAll(page, this, 'series', '2', 'Cat B');
    },
  },
  {
    ...CATALOG_BROWSE,
    name: 'Series',
    scope: 'series.catalog:browse',
    root: '#view-series',
    seed: seedSeries,
    async open(page) {
      await openTab(page, 'series');
      await expect(page.locator('#view-series .catalog-tile[data-item-id="20"]').first()).toBeVisible();
    },
  },
  detail('movies', 'Movies detail'),
  detail('series', 'Series detail'),
  sortMenu('movies', 'Movies sort menu'),
  sortMenu('series', 'Series sort menu', seedSeriesCollections),
  trailerPrompt('movies', 'Movies trailer prompt'),
  trailerPrompt('series', 'Series trailer prompt'),
  {
    ...CATALOG_GRID,
    name: 'Series Watchlist managing',
    scope: 'series.catalog:manage',
    root: '#view-series',
    seed: seedSeriesCollections,
    // The sidebar takes no keys while the grid is managed.
    cross: [],
    open: manageSeriesWatchlist,
  },
  collectionPrompt('movies', 'Movies Watchlist clear prompt', seedCollections,
    async (page) => {
      await openSidebarRow(page, MOVIES_GRID, 'side:watchlist');
      await hover(page.locator('#view-movies [data-collection-action="manage"]'));
      await page.keyboard.press('Enter');
      await expect(page.locator('#view-movies .catalog-grid.catalog-managing')).toHaveCount(1);
    }),
  collectionPrompt('series', 'Series Watchlist clear prompt', seedSeriesCollections, manageSeriesWatchlist),
];
