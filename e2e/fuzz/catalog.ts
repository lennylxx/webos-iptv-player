import { expect, type Page } from '../helpers';
import { hover } from '../navigation-helpers';
import { CONFIRM, TAB_BAR, clickAt, enterDetail, openTab, waitShown, type Surface } from './shared';

// `continue` and `watchlist` go on to that sidebar row, and the Watchlist
// grid on to managing it.
async function enterCatalogGrid(page: Page, variant: string | undefined): Promise<void> {
  const view = variant === 'series' ? 'series' : 'movies';
  if (!await openTab(page, view)) return;
  const entry = page.locator(`#view-${view} [data-all-categories]`);
  if (!await entry.waitFor({ timeout: 5000 }).then(() => true, () => false)) return;
  await hover(entry);
  await page.keyboard.press('Enter');
  // After a click on the shown section's tab, the first key only shows the ring.
  if (!await waitShown(page, `#view-${view} .catalog-sidebar`, 1500)) {
    await page.keyboard.press('Enter');
    if (!await waitShown(page, `#view-${view} .catalog-sidebar`)) return;
  }
  if (variant !== 'continue' && variant !== 'watchlist') return;
  // The sidebar alone would count as the surface; a variant that fell short
  // of its collection would walk a category grid unnoticed.
  const row = page.locator(`#view-movies [data-sidebar-key="side:${variant}"]`);
  await expect(row, `the ${variant} sidebar row`).toBeVisible();
  await hover(row);
  await page.keyboard.press('Enter');
  await expect(row, `the ${variant} grid`).toHaveClass(/active/);
  if (variant !== 'watchlist') return;
  const manage = page.locator('#view-movies [data-collection-action="manage"]');
  await expect(manage, 'Manage').toBeVisible();
  await hover(manage);
  await page.keyboard.press('Enter');
  await expect(page.locator('#view-movies .catalog-grid.catalog-managing'), 'managing').toHaveCount(1);
}

type Section = 'movies' | 'series';

const sectionOf = (variant: string | undefined): Section => (variant?.startsWith('series') ? 'series' : 'movies');

// Merges records into a localStorage map another seed may have written.
async function mergeStored(page: Page, key: string, records: Record<string, unknown>): Promise<void> {
  await page.addInitScript(([k, add]) => {
    const stored = JSON.parse(localStorage.getItem(k) ?? '{}') as Record<string, unknown>;
    localStorage.setItem(k, JSON.stringify({ ...stored, ...add }));
  }, [key, records] as const);
}

// Enough Watchlist series to scroll a managed grid.
async function seedSeriesWatchlist(page: Page): Promise<void> {
  const watchlist: Record<string, unknown> = {};
  for (let i = 0; i < 14; i++) {
    watchlist[`x1|series|s${String(i)}`] = { accountId: 'x1', kind: 'series', itemId: `s${String(i)}`, name: `Title ${String(i)}`,
      poster: '', rating: '', categoryId: '2', containerExtension: 'mp4', addedAt: 14 - i };
  }
  await mergeStored(page, 'iptv_watchlist', watchlist);
}

async function seedSeriesResume(page: Page): Promise<void> {
  const resume: Record<string, unknown> = {};
  for (let i = 0; i < 8; i++) {
    resume[`x1|episode|e${String(i)}`] = { accountId: 'x1', kind: 'episode', itemId: `e${String(i)}`, name: `Title ${String(i)}`,
      poster: '', ext: 'mp4', categoryId: '2', position: 100, duration: 600, updatedAt: 8 - i };
  }
  await mergeStored(page, 'iptv_resume', resume);
}

// Three series categories of 30, so the Series browse has rails to fill the
// screen. Series One stays first in Cat B for the resumed episode.
async function seedSeriesRails(page: Page): Promise<void> {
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

// Every movie and series with a trailer, the YouTube notice unread so a
// trailer asks first, and the desktop's YouTube tab never opened.
async function seedTrailers(page: Page): Promise<void> {
  await page.route('**/player_api.php*', (route) => {
    const url = route.request().url();
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.includes('get_vod_info')) {
      return json({ info: { plot: 'A plot.', duration_secs: 3600, youtube_trailer: 'trailer0001' } });
    }
    if (url.includes('get_series_info')) {
      return json({
        info: { name: 'Series One', plot: 'A series plot.', youtube_trailer: 'trailer0001' },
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

// Opening the tab always lands on browse, whatever the section showed.
async function enterBrowse(page: Page, section: Section): Promise<boolean> {
  return await openTab(page, section) && waitShown(page, `#view-${section} .catalog-layer-browse .catalog-tile`);
}

async function enterManage(page: Page, section: Section, kind: string): Promise<boolean> {
  if (!await enterBrowse(page, section)) return false;
  if (!await clickAt(page, `#view-${section} [data-collection-manage="${kind}"]`)) return false;
  return waitShown(page, `#view-${section} .catalog-grid.catalog-managing`);
}

// `movies` and `series` open browse's sort menu; the `-grid` variants open
// the Show filter over All Categories.
async function enterMenu(page: Page, variant: string | undefined): Promise<void> {
  const section = sectionOf(variant);
  if (!await enterBrowse(page, section)) return;
  let menu = `#${section}-browse-sort`;
  if (variant?.endsWith('-grid')) {
    if (!await clickAt(page, `#view-${section} [data-all-categories]`)) return;
    if (!await waitShown(page, `#view-${section} .catalog-sidebar`)) return;
    menu = `#${section}-grid-show`;
  }
  if (await clickAt(page, `${menu} .dropdown-trigger`)) await waitShown(page, `${menu}.open`);
}

async function enterCollectionPrompt(page: Page, variant: string | undefined): Promise<void> {
  const section = sectionOf(variant);
  if (!await enterManage(page, section, 'watchlist')) return;
  if (await clickAt(page, `#view-${section} [data-collection-action="clear"]`)) {
    await waitShown(page, '.confirmation-prompt:not(.hidden)');
  }
}

async function enterTrailerPrompt(page: Page, variant: string | undefined): Promise<void> {
  const section = sectionOf(variant);
  await enterDetail(page, section);
  // Shown once the detail's info has loaded.
  const trailer = page.locator(`#view-${section} .detail-actions [data-key="trailer"]`);
  if (!await trailer.waitFor({ timeout: 5000 }).then(() => true, () => false)) return;
  await hover(trailer);
  await page.keyboard.press('Enter');
  await waitShown(page, '.confirmation-prompt:not(.hidden)');
}

// Clear and Remove empty the collection a family came for, and a title
// leaves the managed grid.
const COLLECTION_AVOID = ['.catalog-grid .catalog-tile', '[data-collection-action="clear"]', '[data-collection-action="remove"]'];

export const catalogFuzzSurfaces: Record<string, Surface> = {
  'detail': {
    scope: { movies: 'movies.catalog:detail', series: 'series.catalog:detail' },
    shows: '#view-movies .detail-actions, #view-series .detail-actions',
    from: TAB_BAR, needs: ['resume'], enter: enterDetail, variants: ['movies', 'series'], avoid: [], pseudo: true,
  },
  'catalog-grid': {
    scope: {
      movies: 'movies.catalog:grid', series: 'series.catalog:grid',
      continue: 'movies.catalog:grid', watchlist: 'movies.catalog:manage',
    },
    shows: '#view-movies .catalog-sidebar, #view-series .catalog-sidebar',
    from: TAB_BAR, needs: ['resume', 'watchlist'], enter: enterCatalogGrid,
    variants: ['movies', 'series', 'continue', 'watchlist'],
    // A title opens its detail, which leaves the grid; Clear and Remove
    // empty the rows the walk came for.
    avoid: ['.catalog-grid .catalog-tile', '[data-collection-action="clear"]', '[data-collection-action="remove"]'],
    pseudo: true,
  },
  // Collection and category rails; the sort menu may open, but nothing
  // leaves browse for a grid, a detail, or the player.
  'catalog-browse': {
    scope: { movies: 'movies.catalog:browse', series: 'series.catalog:browse' },
    shows: '#view-movies .catalog-layer-browse, #view-series .catalog-layer-browse',
    from: TAB_BAR, needs: ['resume', 'watchlist'],
    async seed(page) {
      await seedSeriesRails(page);
      await seedSeriesWatchlist(page);
    },
    enter: async (page, variant) => { await enterBrowse(page, sectionOf(variant)); },
    variants: ['movies', 'series'],
    avoid: ['.catalog-layer-browse .catalog-tile', '[data-all-categories]', '[data-rail-see-all]', '[data-collection-manage]'],
    pseudo: true,
  },
  // Series' Watchlist or Continue Watching, managed from its browse rail.
  'catalog-manage': {
    scope: { watchlist: 'series.catalog:manage', continue: 'series.catalog:manage' },
    shows: '#view-series .catalog-grid.catalog-managing',
    from: TAB_BAR, needs: [],
    async seed(page) {
      await seedSeriesWatchlist(page);
      await seedSeriesResume(page);
    },
    enter: async (page, variant) => { await enterManage(page, 'series', variant ?? 'watchlist'); },
    variants: ['watchlist', 'continue'],
    avoid: COLLECTION_AVOID,
    pseudo: true,
  },
  'catalog-menu': {
    scope: {
      'movies': 'movies.catalog:menu', 'series': 'series.catalog:menu',
      'movies-grid': 'movies.catalog:menu', 'series-grid': 'series.catalog:menu',
    },
    shows: '#view-movies .catalog-sort .dropdown.open, #view-series .catalog-sort .dropdown.open',
    from: TAB_BAR, needs: ['resume', 'watchlist'], seed: seedSeriesWatchlist, enter: enterMenu,
    variants: ['movies', 'series', 'movies-grid', 'series-grid'],
    // A click behind the menu closes it; one on a title would also leave.
    avoid: ['.catalog-tile'],
    pseudo: true,
  },
  // The Watchlist's Clear all prompt, never confirmed.
  'catalog-collection': {
    scope: { movies: 'prompt.movies.collection', series: 'prompt.series.collection' },
    shows: '.confirmation-prompt:not(.hidden)',
    from: TAB_BAR, needs: ['watchlist'], seed: seedSeriesWatchlist, enter: enterCollectionPrompt,
    variants: ['movies', 'series'],
    avoid: [CONFIRM, ...COLLECTION_AVOID],
  },
  // The YouTube notice, never confirmed, so it stays unread and asks again.
  'catalog-trailer': {
    scope: { movies: 'prompt.movies.trailer', series: 'prompt.series.trailer' },
    shows: '.confirmation-prompt:not(.hidden)',
    from: TAB_BAR, needs: [], seed: seedTrailers, enter: enterTrailerPrompt,
    variants: ['movies', 'series'],
    avoid: [CONFIRM],
  },
};
