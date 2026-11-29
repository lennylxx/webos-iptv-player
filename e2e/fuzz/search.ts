import type { Page } from '../helpers';
import { guide } from '../fixtures/live';
import { hover } from '../navigation-helpers';
import { CATCHUP_PROGRAMMES, GUIDE_CHANNELS, GUIDE_START, TAB_BAR, openTab, waitShown, type Surface } from './shared';

const SEARCH_INPUT = '.tab-bar-search-input';
const SEARCH_RESULTS = '#view-search .catalog-tile, #view-search .search-program-row';
const SEARCH_SETTLED = '#view-search .search-view[data-search-pending="false"][data-search-partial="false"]';
const HISTORY_TILE = '.search-history-dropdown .search-history-tile';
const RESUME_PROMPT = '.catchup-resume-prompt:not(.hidden)';
// The part-watched programme Search finds by name.
const REPLAY_TITLE = 'Rewind';
const SEARCH_QUERIES: Record<string, string> = { channels: 'Ch 1', programs: 'Show 2', movies: 'Movie 1-' };

async function openSearch(page: Page, query: string): Promise<boolean> {
  if (!await openTab(page, 'search') || !await waitShown(page, '.tab-bar-search.expanded')) return false;
  return page.locator(SEARCH_INPUT).fill(query, { timeout: 1000 }).then(() => true, () => false);
}

// Down from the box while a query is still in flight races the re-rank that
// replaces the results, and can leave the focus nowhere.
async function leaveSearchBox(page: Page): Promise<boolean> {
  if (!await waitShown(page, SEARCH_RESULTS) || !await waitShown(page, SEARCH_SETTLED)) return false;
  return page.locator(SEARCH_INPUT).press('ArrowDown', { timeout: 1000 }).then(() => true, () => false);
}

async function enterSearchResults(page: Page, variant: string | undefined): Promise<void> {
  if (await openSearch(page, SEARCH_QUERIES[variant ?? 'channels'])) await leaveSearchBox(page);
}

async function enterSearchHistory(page: Page): Promise<void> {
  if (!await openSearch(page, '') || !await waitShown(page, HISTORY_TILE)) return;
  await page.locator(SEARCH_INPUT).press('ArrowDown', { timeout: 1000 }).catch(() => undefined);
}

async function enterSearchResume(page: Page): Promise<void> {
  if (!await openSearch(page, REPLAY_TITLE.toLowerCase())) return;
  const row = page.locator('#view-search .search-program-row', { hasText: REPLAY_TITLE }).first();
  if (!await row.waitFor({ timeout: 5000 }).then(() => true, () => false) || !await leaveSearchBox(page)) return;
  await hover(row);
  await page.keyboard.press('Enter');
  await waitShown(page, RESUME_PROMPT);
}

export const searchFuzzSurfaces: Record<string, Surface> = {
  'search-results': {
    scope: { channels: 'view.search', programs: 'view.search', movies: 'view.search' },
    shows: SEARCH_RESULTS,
    from: TAB_BAR, needs: [], enter: enterSearchResults, variants: Object.keys(SEARCH_QUERIES), avoid: [],
    text: { kind: 'fill', values: ['ch', 'Ch 1', 'show', 'Show 2', 'movie', 'Movie 1-', 'series', 'one'] },
  },
  'search-history': {
    scope: 'search.history',
    shows: HISTORY_TILE,
    from: TAB_BAR, needs: ['search-history'], enter: enterSearchHistory,
    // Enough recent searches to wrap onto a second line.
    async seed(page) {
      await page.addInitScript(() => {
        localStorage.setItem('iptv_search_history', JSON.stringify(
          ['ch', 'Ch 2', 'Show 3', 'movie', 'series', 'Alpha', 'Bravo', 'Charlie', 'Ch 40', 'one']));
      });
    },
    // Clearing the recent searches would leave nothing to drop down.
    avoid: ['[data-history-clear]'],
  },
  'search-resume': {
    scope: 'prompt.search',
    shows: RESUME_PROMPT,
    from: TAB_BAR, needs: ['catchup'], enter: enterSearchResume,
    // Retitles the first channel's part-watched programme the catchup seed
    // marks, so one search row opens its resume prompt.
    async seed(page) {
      const xmltv = guide(GUIDE_CHANNELS, {
        start: GUIDE_START, title: (c, i) => (c === 1 && i === CATCHUP_PROGRAMMES[0] ? REPLAY_TITLE : `Show ${c}-${i}`),
      });
      await page.route('**/xmltv.php*', (r) => r.fulfill({ status: 200, contentType: 'application/xml', body: xmltv }));
    },
    // Start over clears the progress the prompt needs.
    avoid: ['.catchup-resume-btn[data-action="start-over"]'],
  },
};
