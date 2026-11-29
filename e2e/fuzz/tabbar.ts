import type { Page } from '../helpers';
import { TAB_BAR, clickAt, openTab, waitShown, type Surface } from './shared';

async function enterSearch(page: Page): Promise<void> {
  if (await openTab(page, 'search')) await waitShown(page, '.tab-bar-search.expanded');
}

async function enterAccountMenu(page: Page, via: string | undefined): Promise<void> {
  const avatar = page.locator('.tab-bar .account-avatar');
  if (via === 'key') {
    for (let i = 0; i < 3 && !await page.locator('.tab-bar .focused').count(); i++) await page.keyboard.press('ArrowUp');
    for (let i = 0; i < 8 && !await avatar.evaluate((el) => el.classList.contains('focused')).catch(() => false); i++) {
      await page.keyboard.press('ArrowLeft');
    }
    if (await avatar.evaluate((el) => el.classList.contains('focused')).catch(() => false)) {
      await page.keyboard.press('Enter');
      if (await waitShown(page, '.tab-bar .account-menu', 1000)) return;
    }
  }
  if (await clickAt(page, '.tab-bar .account-avatar')) await waitShown(page, '.tab-bar .account-menu');
}

export const tabbarFuzzSurfaces: Record<string, Surface> = {
  'search': {
    // The search box lives in the tab bar.
    scope: 'tabbar:search',
    shows: '.tab-bar-search.expanded',
    from: TAB_BAR, needs: ['search-history'], enter: enterSearch,
    // Clearing the recent searches would leave nothing to drop down.
    avoid: ['[data-history-clear]'],
    // An emptied box drops the recent searches down.
    text: { kind: 'fill', values: ['ch', 'Ch 1', 'show', 'Show 2', 'movie', 'Movie 1-', 'series', 'zz', '', '', ''] },
  },
  'tabbar-accounts': {
    scope: 'tabbar.accounts',
    shows: '.tab-bar .account-menu',
    from: '.tab-bar .account-avatar',
    // A third account, so the menu has a middle row.
    seed: async (page) => {
      await page.addInitScript(() => {
        const playlists = JSON.parse(localStorage.getItem('iptv_playlists') ?? '[]') as unknown[];
        playlists.push({ id: 'x3', name: 'Z Account', url: 'http://host.example.com:8080',
          source: 'xtream', xtream: { username: 'w', password: 'r' } });
        localStorage.setItem('iptv_playlists', JSON.stringify(playlists));
      });
    },
    needs: ['second-account'], enter: enterAccountMenu, variants: ['pointer', 'key'], avoid: [],
  },
};
