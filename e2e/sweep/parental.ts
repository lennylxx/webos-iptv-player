import { expect, routeFakeAi, type Page } from '../helpers';
import { channelPlaylist } from '../fixtures/live';
import { CONFIRMATION, confirmationShown, openTab, type Screen } from './shared';

const PIN = '1234';

const parentalShown = (page: Page) => page.locator('#view-parental-controls').isVisible();

// Creates the PIN on the first opening, so the manager shows.
async function openParental(page: Page): Promise<void> {
  await openTab(page, 'settings');
  await page.locator('#manage-parental-controls').click();
  const input = page.locator('.parental-pin-prompt .parental-pin-input');
  await input.fill(PIN);
  await expect(page.locator('.parental-pin-prompt h2')).toContainText('Confirm');
  await input.fill(PIN);
  await expect(page.locator('#view-parental-controls')).toBeVisible();
  await expect(page.locator('#view-parental-controls [data-parental-group]').first()).toBeVisible();
}

export const parentalScreens: Screen[] = [
  {
    name: 'Parental controls',
    scope: 'view.parental-controls',
    root: '#view-parental-controls',
    focusables: '[data-focusable]',
    columns: [
      ['groups', '.parental-column-group'], ['items', '.parental-column-item'],
    ],
    tags: [],
    cross: [
      { from: 'groups', direction: 'right', to: 'items', why: 'Right enters the group\'s items at the row it left' },
      { from: 'items', direction: 'left', to: 'groups', why: 'Left returns to the group shown' },
    ],
    async seed(page) {
      // One short group so both lists fit (keys reach the hints below) and
      // moving between groups does not swap the item column out mid-search.
      const playlist = channelPlaylist(6, { group: () => 'Alpha' });
      await page.route('**/get.php*', (r) => r.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: playlist }));
    },
    async open(page) {
      await openParental(page);
      await expect(page.locator('#view-parental-controls [data-parental-item]').first()).toBeVisible();
      await page.mouse.move(1, 1);
    },
  },
  {
    name: 'Parental controls account menu',
    scope: 'parental.account_menu',
    root: '#view-parental-controls .parental-account-slot',
    focusables: '.account-menu-item',
    columns: [],
    tags: [],
    cross: [],
    async seed(page) {
      await page.addInitScript(() => {
        const playlists = JSON.parse(localStorage.getItem('iptv_playlists') ?? '[]') as unknown[];
        playlists.push({ id: 'x2', name: 'Y Account', url: 'http://host.example.com:8080',
          source: 'xtream', xtream: { username: 'v', password: 'q' } });
        playlists.push({ id: 'x3', name: 'Z Account', url: 'http://host.example.com:8080',
          source: 'xtream', xtream: { username: 'w', password: 'r' } });
        localStorage.setItem('iptv_playlists', JSON.stringify(playlists));
      });
    },
    // Left closes the menu, as Back does.
    closedBy: {
      keys: ['left'],
      closed: async (page) => await page.locator('#view-parental-controls .account-menu').count() === 0,
    },
    async open(page) {
      if (!await parentalShown(page)) await openParental(page);
      await page.locator('#view-parental-controls .parental-account-slot .account-avatar').click();
      await expect(page.locator('#view-parental-controls .account-menu .account-menu-item.focused')).toHaveCount(1);
    },
  },
  {
    ...CONFIRMATION,
    name: 'Parental controls confirmation',
    scope: 'prompt.parental',
    async open(page) {
      await openParental(page);
      await page.locator('#view-parental-controls [data-parental-tab="options"]').click();
      await page.locator('#view-parental-controls [data-parental-remove-all]').click();
      await confirmationShown(page);
    },
  },
  {
    name: 'Parental PIN prompt',
    scope: 'prompt.parental_pin',
    root: '.parental-pin-prompt',
    // The field's caret stands in for the ring.
    focusables: '.parental-pin-input, [data-focusable]',
    columns: [],
    tags: [],
    cross: [],
    async open(page) {
      await openTab(page, 'settings');
      await page.locator('#manage-parental-controls').click();
      await expect(page.locator('.parental-pin-prompt .parental-pin-input')).toBeFocused();
    },
  },
  {
    name: 'Parental suggestion review',
    scope: 'prompt.parental-review',
    root: '.suggestion-review',
    focusables: '[data-focusable]',
    columns: [['actions', '.suggestion-review-actions'], ['list', '.suggestion-review-list']],
    tags: [],
    cross: [],
    followScroll: true,
    async seed(page) {
      // Every group flagged, half of them high-confidence, so the list scrolls.
      await routeFakeAi(page, (user) => ({
        flagged: (JSON.parse(user) as { items: Array<{ i: number }> }).items.map((item) => ({
          i: item.i, verdict: item.i % 3 ? 'mature' : 'adult', confidence: item.i % 2 ? 'low' : 'high',
        })),
      }));
    },
    async open(page) {
      await openParental(page);
      await page.locator('#view-parental-controls [data-parental-ai]').click();
      await page.locator('.confirmation-prompt [data-confirm-action="confirm"]').click();
      await page.mouse.move(1, 1);
      await expect(page.locator('.suggestion-review .focused')).toHaveCount(1);
    },
  },
];
