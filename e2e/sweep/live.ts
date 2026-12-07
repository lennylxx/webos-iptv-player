import { expect, CONFIG, liveLoaded, routeFakeAi, type Page } from '../helpers';
import { channelPlaylist } from '../fixtures/live';
import { hover } from '../navigation-helpers';
import { CONFIRMATION, channelKey, confirmationShown, openTab, seedM3u, type Screen } from './shared';

const { RED, YELLOW, BLUE } = CONFIG.KEYS;

const LIVE: Omit<Screen, 'name' | 'open' | 'scope'> = {
  root: '#view-channels',
  focusables: '[data-focusable]',
  columns: [['groups', '.sidebar'], ['channels', '.channel-main']],
  tags: [],
  cross: [
    { from: 'groups', direction: 'right', to: 'channels', why: 'Right enters the channel list where it was left' },
    { from: 'channels', direction: 'left', to: 'groups', why: 'Left returns to the group shown' },
  ],
};

// The Live list with its footer of edit actions.
const LIVE_FOOTER: Omit<Screen, 'name' | 'open' | 'scope'> = {
  ...LIVE,
  columns: [...LIVE.columns, ['actions', '.edit-hints']],
};

const PICKER: Omit<Screen, 'name' | 'open' | 'scope'> = {
  root: '#view-channels .group-picker',
  focusables: '[data-focusable]',
  columns: [],
  tags: [],
  cross: [],
};

const MANY_GROUPS = 45;
// The group a Live many groups screen selects, below the group list's
// rendered window once that is scrolled back to the top.
const FAR_GROUP = 'Group 40';

const ringOn = (page: Page, selector: string) => page.evaluate((sel) =>
  !!document.querySelector(`#view-channels ${sel}`)?.classList.contains('focused'), selector);

async function inGroupList(page: Page, selector: string): Promise<boolean> {
  return page.locator('#view-channels .group-list').evaluate((list, sel) => {
    const el = list.querySelector(sel);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const l = list.getBoundingClientRect();
    return r.height > 0 && r.top >= l.top - 1 && r.bottom <= l.bottom + 1;
  }, selector);
}

// Color keys have no Playwright key name: dispatched as the remote sends them.
const pressCode = (page: Page, keyCode: number) => page.evaluate(
  (k) => { document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: k, bubbles: true })); }, keyCode);

const row = (page: Page, position: number) =>
  page.locator(`#view-channels .channel-main [data-list-position="${String(position)}"]`);

async function openLive(page: Page): Promise<void> {
  await page.goto('/');
  await liveLoaded(page);
  await expect(row(page, 0)).toBeVisible();
}

// The Live list in edit mode, from its first row.
async function openEdit(page: Page): Promise<void> {
  await openLive(page);
  await hover(row(page, 0));
  await expect(row(page, 0)).toHaveClass(/\bfocused\b/);
  await pressCode(page, YELLOW);
  await expect(page.locator('#view-channels .channel-view.editing .edit-hints')).toBeVisible();
}

// Russian at text size 150, whose labels overflow the edit toolbar, so it
// folds its EPG actions into a menu.
async function seedFoldedToolbar(page: Page): Promise<void> {
  const playlist = channelPlaylist(6);
  await page.route('**/get.php*', (r) => r.fulfill({
    status: 200, contentType: 'application/x-mpegurl', body: playlist,
  }));
  await page.addInitScript(() => {
    localStorage.setItem('iptv_locale', JSON.stringify('ru'));
    localStorage.setItem('iptv_text_size', JSON.stringify('150'));
  });
}

async function openFoldedEdit(page: Page): Promise<void> {
  await openEdit(page);
  await expect(page.locator('#view-channels .edit-hints [data-epg-menu]')).toBeVisible();
  await expect(page.locator('#view-channels .edit-hints [data-epg-action]')).toHaveCount(0);
}

// Edit mode with the first channel grabbed, as each of its pickers needs.
async function grabFirst(page: Page): Promise<void> {
  await openEdit(page);
  await page.keyboard.press('Enter');
  await expect(row(page, 0)).toHaveClass(/\bgrabbed\b/);
}

async function openGroupPicker(page: Page): Promise<void> {
  await grabFirst(page);
  await pressCode(page, RED);
  await expect(page.locator('#view-channels .group-picker .group-picker-option').first()).toBeVisible();
}

// A second Xtream account and 24 live categories, so the picker's list
// scrolls and its account slot offers a menu.
async function seedLiveCategories(page: Page): Promise<void> {
  const categories = Array.from({ length: 24 }, (_, i) => ({ category_id: `c${String(i + 1)}`, category_name: `Group ${String(i + 1)}` }));
  await page.route('**/player_api.php*action=get_live_categories*', (r) => r.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(categories),
  }));
  await page.addInitScript(() => {
    localStorage.setItem('iptv_playlists', JSON.stringify(['1', '2'].map((n) => ({
      id: `x${n}`, name: `Account ${n}`, url: `http://host.example.com:808${n}`,
      source: 'xtream', xtream: { username: `u${n}`, password: `p${n}` },
    }))));
  });
}

async function openLiveCategories(page: Page): Promise<void> {
  await openTab(page, 'settings');
  await page.locator('#view-settings .settings-nav-item[data-settings-target="sources"]').click();
  await page.locator('.xtream-card[data-id="x1"] .xtream-live-categories').click();
  const picker = page.locator('.live-category-picker');
  await expect(picker.locator('.live-category-row').first()).toBeVisible();
  await page.mouse.move(1, 1);
}

export const liveScreens: Screen[] = [
  {
    ...LIVE,
    name: 'Live',
    scope: 'live.channels:browse',
    async open(page) {
      await page.goto('/');
      await liveLoaded(page);
      await expect(page.locator('#view-channels .channel-item').first()).toBeVisible();
    },
  },
  {
    ...LIVE,
    name: 'Live many groups',
    scope: 'live.channels:browse',
    followScroll: true,
    async seed(page) {
      const playlist = channelPlaylist(200, {
        name: (i) => `Ch ${i}`,
        group: (i) => `Group ${String((i - 1) % MANY_GROUPS + 1).padStart(2, '0')}`,
      });
      await page.route('**/get.php*', (r) => r.fulfill({
        status: 200, contentType: 'application/x-mpegurl', body: playlist,
      }));
    },
    async open(page) {
      await page.goto('/');
      await liveLoaded(page);
      const list = page.locator('#view-channels .group-list');
      const far = page.locator(`#view-channels .group-item[data-group="source:${FAR_GROUP}"]`);
      // Scrolled down to it, as a wheel would, and picked by OK, so no
      // pointer stays over the list to hover what scrolls under it.
      await expect.poll(async () => {
        await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
        return far.count();
      }).toBe(1);
      await hover(far);
      await expect(far).toHaveClass(/\bfocused\b/);
      await page.keyboard.press('Enter');
      await expect(far).toHaveClass(/\bactive\b/);
      await expect(page.locator('#view-channels .channel-item').first()).toBeVisible();
      await hover(page.locator('#view-channels .channel-main [data-list-position="0"]'));
      await expect.poll(async () => {
        await list.evaluate((el) => { el.scrollTop = 0; });
        return far.count();
      }).toBe(0);
    },
    async check(page) {
      const list = page.locator('#view-channels .group-list');
      const group = (n: number) => `.group-item[data-group="source:Group ${String(n)}"]`;
      const far = group(Number(FAR_GROUP.slice(-2)));
      const fromEdit = async () => {
        await expect.poll(async () => {
          await list.evaluate((el) => { el.scrollTop = 0; });
          return page.locator(`#view-channels ${far}`).count();
        }).toBe(0);
        await hover(page.locator('#view-channels [data-edit-channels]'));
        await expect.poll(() => ringOn(page, '[data-edit-channels]')).toBe(true);
      };
      await fromEdit();
      await page.keyboard.press('ArrowDown');
      await expect.poll(() => ringOn(page, far)).toBe(true);
      await expect.poll(() => inGroupList(page, far)).toBe(true);
      // Keys straight after the reveal, while its scroll is still settling.
      await fromEdit();
      for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown');
      const next = Number(FAR_GROUP.slice(-2)) + 2;
      await expect.poll(() => ringOn(page, group(next)), `Down to Group ${String(next)}`).toBe(true);
      await expect.poll(() => inGroupList(page, group(next))).toBe(true);
      // One group a key on to the real last group, which Down keeps.
      for (let n = next + 1; n <= MANY_GROUPS; n++) {
        await page.keyboard.press('ArrowDown');
        await expect.poll(() => ringOn(page, group(n)), `Down to Group ${String(n)}`).toBe(true);
      }
      const last = group(MANY_GROUPS);
      for (let i = 0; i < 2; i++) {
        await page.keyboard.press('ArrowDown');
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        expect(await ringOn(page, last), 'Down at the last group').toBe(true);
      }
      await expect.poll(() => inGroupList(page, last)).toBe(true);
      await expect(page.locator('#view-channels .focused')).toHaveCount(1);
    },
  },
  {
    ...LIVE,
    name: 'Live playlist tabs',
    scope: 'live.channels:browse',
    seed: (page) => seedM3u(page, 3, 70),
    async open(page) {
      await page.goto('/');
      await liveLoaded(page);
      await expect(page.locator('#view-channels .playlist-tab')).toHaveCount(4);
      await expect(page.locator('#view-channels .channel-item').first()).toBeVisible();
    },
  },
  {
    ...LIVE_FOOTER,
    name: 'Live editing',
    scope: 'live.channels:edit',
    async seed(page) {
      // Few enough channels that Down reaches the edit hints footer.
      const playlist = channelPlaylist(6);
      await page.route('**/get.php*', (r) => r.fulfill({
        status: 200, contentType: 'application/x-mpegurl', body: playlist,
      }));
    },
    open: openEdit,
  },
  {
    ...LIVE_FOOTER,
    name: 'Live editing, EPG actions folded',
    scope: 'live.channels:edit',
    seed: seedFoldedToolbar,
    open: openFoldedEdit,
    async check(page) {
      // One row, inside the bar's padding.
      const bar = await page.locator('#view-channels .edit-hints').evaluate((el) => {
        const boxes = Array.from(el.children).map((child) => child.getBoundingClientRect());
        const middles = boxes.map((box) => (box.top + box.bottom) / 2);
        const end = el.getBoundingClientRect().right - parseFloat(getComputedStyle(el).paddingRight);
        return {
          past: Math.max(...boxes.map((box) => box.right)) - end,
          spread: Math.max(...middles) - Math.min(...middles),
        };
      });
      expect(bar.past).toBeLessThanOrEqual(1);
      expect(bar.spread).toBeLessThanOrEqual(1);
    },
  },
  {
    ...PICKER,
    name: 'Live EPG menu',
    scope: 'live.channels:epg-menu',
    root: '#view-channels .edit-epg-menu',
    seed: seedFoldedToolbar,
    async open(page) {
      await openFoldedEdit(page);
      await hover(page.locator('#view-channels [data-epg-menu]'));
      await page.keyboard.press('Enter');
      await expect(page.locator('#view-channels .edit-epg-menu [data-epg-action]')).toBeVisible();
    },
  },
  {
    ...CONFIRMATION,
    name: 'Live tidy-up Find with AI confirmation',
    scope: 'prompt.channel-tidy',
    async seed(page) {
      await routeFakeAi(page, () => ({ names: [], genres: [], same: [] }));
    },
    async open(page) {
      await openEdit(page);
      await hover(page.locator('#view-channels [data-tidy-action]'));
      await page.keyboard.press('Enter');
      await page.locator('.suggestion-review [data-review-action]').click();
      await confirmationShown(page);
    },
  },
  {
    name: 'Live tidy-up review',
    scope: 'prompt.channel-tidy-review',
    root: '.suggestion-review',
    focusables: '[data-focusable]',
    columns: [['actions', '.suggestion-review-actions'], ['list', '.suggestion-review-list']],
    tags: [],
    cross: [],
    followScroll: true,
    async seed(page) {
      // Names the rules clean, so the list scrolls; an AI puts Find with AI
      // beside Apply all likely.
      const playlist = channelPlaylist(40, { name: (i) => `Ch ${i} HD` });
      await page.route('**/get.php*', (r) => r.fulfill({
        status: 200, contentType: 'application/x-mpegurl', body: playlist,
      }));
      await routeFakeAi(page, () => ({ names: [], genres: [], same: [] }));
    },
    async open(page) {
      await openEdit(page);
      await hover(page.locator('#view-channels [data-tidy-action]'));
      await page.keyboard.press('Enter');
      await page.mouse.move(1, 1);
      await expect(page.locator('.suggestion-review .focused')).toHaveCount(1);
    },
  },
  {
    name: 'Live tidy-up review, empty',
    scope: 'prompt.channel-tidy-review',
    root: '.suggestion-review',
    focusables: '[data-focusable]',
    columns: [['actions', '.suggestion-review-actions'], ['list', '.suggestion-review-list']],
    tags: [],
    cross: [],
    followScroll: true,
    async seed(page) {
      // Clean names in their own groups: nothing to suggest, so only Find
      // with AI and Done.
      const playlist = channelPlaylist(6);
      await page.route('**/get.php*', (r) => r.fulfill({
        status: 200, contentType: 'application/x-mpegurl', body: playlist,
      }));
      await routeFakeAi(page, () => ({ names: [], genres: [], same: [] }));
    },
    async open(page) {
      await openEdit(page);
      await hover(page.locator('#view-channels [data-tidy-action]'));
      await page.keyboard.press('Enter');
      await page.mouse.move(1, 1);
      await expect(page.locator('.suggestion-review .suggestion-review-empty')).toBeVisible();
      await expect(page.locator('.suggestion-review .focused')).toHaveCount(1);
    },
  },
  {
    ...LIVE_FOOTER,
    name: 'Live favorites managing',
    scope: 'live.channels:favorites',
    async seed(page) {
      await page.addInitScript((keys) => {
        localStorage.setItem('iptv_favorites', JSON.stringify(keys));
      }, Array.from({ length: 6 }, (_, i) => channelKey(`http://host/${String(i + 1)}.m3u8`)));
    },
    async open(page) {
      await openLive(page);
      const group = page.locator('#view-channels [data-group="builtin:favorites"]');
      await hover(group);
      await page.keyboard.press('Enter');
      await expect(group).toHaveClass(/\bactive\b/);
      const manage = page.locator('#view-channels [data-favorite-manage]');
      await hover(manage);
      await page.keyboard.press('Enter');
      await expect(page.locator('#view-channels .favorite-hints')).toBeVisible();
    },
  },
  {
    ...LIVE,
    name: 'Live renaming a channel',
    scope: 'live.channels:rename',
    // The field keeps every key: its row is all there is to reach.
    root: '#view-channels .channel-main',
    focusables: '[data-list-position="0"]',
    columns: [],
    cross: [],
    async open(page) {
      await grabFirst(page);
      await pressCode(page, BLUE);
      await expect(row(page, 0).locator('.edit-text-input')).toBeFocused();
    },
  },
  {
    ...PICKER,
    name: 'Live new group',
    scope: 'live.channels:new-group',
    focusables: '.edit-text-input',
    async open(page) {
      await openGroupPicker(page);
      await hover(page.locator('#view-channels .group-picker-option[data-group-choice="new"]'));
      await page.keyboard.press('Enter');
      await expect(page.locator('#view-channels .group-picker .edit-text-input')).toBeFocused();
    },
  },
  {
    ...PICKER,
    name: 'Live group picker',
    scope: 'live.channels:group-picker',
    open: openGroupPicker,
  },
  {
    ...PICKER,
    name: 'Live guide channel picker',
    scope: 'live.channels:guide-picker',
    root: '#view-channels .epg-mapping-picker',
    focusables: '.epg-mapping-search-wrap, [data-focusable]',
    followScroll: true,
    async open(page) {
      await grabFirst(page);
      await hover(page.locator('#view-channels [data-epg-action]'));
      await page.keyboard.press('Enter');
      const picker = page.locator('#view-channels .epg-mapping-picker');
      await expect(picker.locator('.epg-mapping-search')).toBeFocused();
      await expect(picker.locator('.epg-mapping-search')).toHaveAttribute('data-search-pending', 'false');
      await expect(picker.locator('.epg-mapping-option').first()).toBeVisible();
    },
  },
  {
    ...PICKER,
    name: 'Live guide time offset',
    scope: 'live.channels:guide-offset',
    root: '#view-channels .epg-offset-picker',
    // A stepper: Left and Right change the offset, so its middle button is
    // its one key stop, and - and + are for the pointer.
    focusables: '[data-epg-offset-reset]',
    async open(page) {
      await grabFirst(page);
      await hover(page.locator('#view-channels [data-epg-offset-action]'));
      await page.keyboard.press('Enter');
      await expect(page.locator('#view-channels .epg-offset-picker .epg-offset-current')).toBeVisible();
    },
  },
  {
    name: 'Live categories picker',
    scope: 'prompt.live_categories',
    root: '.live-category-picker',
    focusables: '[data-focusable]',
    columns: [],
    tags: [],
    cross: [],
    followScroll: true,
    seed: seedLiveCategories,
    open: openLiveCategories,
  },
  {
    name: 'Live categories account menu',
    scope: 'prompt.live_categories.accounts',
    root: '.live-category-picker [data-live-category-avatar]',
    focusables: '.account-menu-item',
    columns: [],
    tags: [],
    cross: [],
    seed: seedLiveCategories,
    // Left closes the menu, back onto its avatar.
    closedBy: {
      keys: ['left'],
      closed: async (page) => await page.locator('.live-category-picker .account-menu').count() === 0,
    },
    async open(page) {
      if (!await page.locator('.live-category-picker:not(.hidden)').count()) await openLiveCategories(page);
      await hover(page.locator('.live-category-picker [data-live-category-avatar]'));
      await page.keyboard.press('Enter');
      await expect(page.locator('.live-category-picker .account-menu-item').first()).toBeVisible();
    },
  },
];
