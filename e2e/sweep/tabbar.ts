import { expect, liveLoaded } from '../helpers';
import { openTab, type Screen } from './shared';

export const tabbarScreens: Screen[] = [
  {
    name: 'Tab bar search box',
    scope: 'tabbar:search',
    inTabBar: true,
    root: '.tab-bar .tab-bar-search',
    focusables: '.tab-bar-search-input',
    columns: [],
    tags: [],
    cross: [],
    async open(page) {
      await openTab(page, 'search');
      await expect(page.locator('.tab-bar-search-input')).toBeFocused();
    },
  },
  {
    name: 'Tab bar account menu',
    scope: 'tabbar.accounts',
    inTabBar: true,
    root: '.tab-bar .account-menu',
    focusables: '.account-menu-item',
    columns: [],
    tags: [],
    cross: [],
    // Left and Back close the menu back onto the avatar.
    closedBy: {
      keys: ['left'],
      closed: async (page) => await page.locator('.tab-bar .account-menu').count() === 0,
    },
    async seed(page) {
      await page.addInitScript(() => {
        localStorage.setItem('iptv_playlists', JSON.stringify(['Alpha', 'Bravo', 'Charlie'].map((name, i) => ({
          id: `x${String(i + 1)}`, name, url: 'http://host.example.com:8080',
          source: 'xtream', xtream: { username: `u${String(i + 1)}`, password: 'p' },
        }))));
      });
    },
    async open(page) {
      if (!await page.locator('#view-channels').isVisible()) {
        await page.goto('/');
        await liveLoaded(page);
      }
      await page.keyboard.press('ArrowUp');
      const avatar = page.locator('.tab-bar .account-avatar');
      await expect(avatar).toBeVisible();
      for (let i = 0; i < 8 && !await avatar.evaluate((el) => el.classList.contains('focused')); i++) {
        await page.keyboard.press('ArrowLeft');
      }
      await expect(avatar).toHaveClass(/\bfocused\b/);
      await page.keyboard.press('Enter');
      await expect(page.locator('.tab-bar .account-menu-item')).toHaveCount(3);
    },
  },
];
