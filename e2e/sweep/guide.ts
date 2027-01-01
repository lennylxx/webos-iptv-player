import { expect, type Page } from '../helpers';
import { channelPlaylist } from '../fixtures/live';
import { hover } from '../navigation-helpers';
import { VARIANT } from './player';
import { openTab, REPLAY_START, REPLAY_TITLE, RESUME_PROMPT, type Screen } from './shared';

async function seedPreview(page: Page): Promise<void> {
  await page.route(/^http:\/\/host\/\d+\.m3u8$/, (r) =>
    r.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: VARIANT }));
  await page.addInitScript(() => localStorage.setItem('iptv_live_preview', 'true'));
}

// Plays the first channel from the guide itself, so its window takes the keys.
async function openPreview(page: Page): Promise<void> {
  const playing = page.locator('#view-epg .epg-preview-slot:not(.is-idle)');
  if (!await playing.isVisible()) {
    await openTab(page, 'epg');
    const channel = page.locator('#view-epg .epg-channel-item.selected, #view-epg .tl-name').first();
    await expect(channel).toBeVisible();
    const box = (await channel.boundingBox())!;
    await page.mouse.click(box.x + 20, box.y + box.height / 2);
  }
  await expect(playing).toBeVisible();
  await page.mouse.move(1, 1);
}

export const guideScreens: Screen[] = [
  {
    name: 'Guide',
    scope: 'view.guide:schedule',
    root: '#view-epg',
    // The guide lights its own rows: no [data-focusable] there.
    focusables: '[data-hover-target], .epg-search-wrap, [data-epg-reminders]',
    columns: [['menu', '.epg-group-menu'], ['channels', '.epg-channels-pane'], ['programs', '.epg-right-pane']],
    tags: [],
    cross: [
      { from: 'channels', direction: 'left', to: 'menu', why: 'Left opens the group menu over the channels' },
      { from: 'menu', direction: 'left', to: 'channels', why: 'Left closes the group menu' },
      { from: 'channels', direction: 'right', to: 'programs', why: 'Right enters the programs of the channel' },
      { from: 'programs', direction: 'left', to: 'channels', why: 'Left returns to the channel' },
    ],
    async open(page) {
      await openTab(page, 'epg');
      await expect(page.locator('#view-epg .epg-programme-item').first()).toBeVisible();
    },
  },
  {
    name: 'Guide timeline',
    scope: 'view.guide:timeline',
    root: '#view-epg',
    // The timeline paints its own cells and one ring over the focused one.
    focusables: '[data-hover-target]:not(.epg-tl-surface), .epg-search-wrap, [data-epg-reminders], .tl-cell',
    cells: '.tl-cell',
    cellRow: '.tl-name',
    ring: '.epg-tl-focus',
    surface: '.epg-tl-surface',
    columns: [['menu', '.epg-group-menu'], ['timeline', '.epg-tl']],
    tags: [],
    cross: [],
    async seed(page) {
      await page.addInitScript(() => localStorage.setItem('iptv_guide_layout', JSON.stringify('timeline')));
    },
    async open(page) {
      await openTab(page, 'epg');
      await expect(page.locator('#view-epg .epg-tl-surface .tl-cell').first()).toBeVisible();
    },
  },
  {
    name: 'Guide with a preview',
    scope: 'view.guide:schedule',
    root: '#view-epg',
    focusables: '[data-hover-target], .epg-search-wrap, [data-epg-reminders]',
    columns: [['menu', '.epg-group-menu'], ['channels', '.epg-channels-pane'],
      ['preview', '.epg-preview-side'], ['programs', '.epg-right-pane']],
    tags: [],
    cross: [
      { from: 'channels', direction: 'left', to: 'menu', why: 'Left opens the group menu over the channels' },
      { from: 'menu', direction: 'left', to: 'channels', why: 'Left closes the group menu' },
      { from: 'channels', direction: 'right', to: 'programs', why: 'Right enters the programs of the channel' },
      { from: 'programs', direction: 'left', to: 'channels', why: 'Left returns to the channel' },
      { from: 'programs', direction: 'right', to: 'preview', why: 'Right enters the window beside the programs' },
      { from: 'preview', direction: 'left', to: 'programs', why: 'Left returns to the program' },
    ],
    seed: seedPreview,
    open: openPreview,
  },
  {
    name: 'Guide timeline with a preview',
    scope: 'view.guide:timeline',
    root: '#view-epg',
    focusables: '[data-hover-target]:not(.epg-tl-surface), .epg-search-wrap, [data-epg-reminders], .tl-cell',
    cells: '.tl-cell',
    cellRow: '.tl-name',
    ring: '.epg-tl-focus',
    surface: '.epg-tl-surface',
    columns: [['menu', '.epg-group-menu'], ['filters', '.epg-tl-controls'], ['preview', '.epg-preview-slot'],
      ['reminders', '.epg-legend'], ['timeline', '.epg-tl']],
    tags: [],
    cross: [
      { from: 'filters', direction: 'right', to: 'preview', why: 'Right of the search box is the window' },
      { from: 'preview', direction: 'left', to: 'reminders', why: 'Left returns to the detail footer' },
      { from: 'reminders', direction: 'right', to: 'preview', why: 'Right returns to the window' },
      { from: 'reminders', direction: 'left', to: 'filters', why: 'Search is the nearest control to the left' },
    ],
    async seed(page) {
      await page.addInitScript(() => localStorage.setItem('iptv_guide_layout', JSON.stringify('timeline')));
      await seedPreview(page);
    },
    open: openPreview,
  },
  {
    name: 'Guide group list',
    scope: 'guide.groups',
    root: '#view-epg .epg-group-menu',
    focusables: '.epg-group-option',
    columns: [],
    tags: [],
    cross: [],
    followScroll: true,
    // Forty groups, so the virtualized menu scrolls.
    async seed(page) {
      const playlist = channelPlaylist(200, {
        name: (i) => `${i % 20 === 1 ? 'One' : 'Ch'} ${i}`, group: (i) => `Group ${String(i % 40 + 1)}`,
      });
      await page.route('**/get.php*', (r) => r.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: playlist }));
    },
    // Left closes the menu, back to its toggle.
    closedBy: {
      keys: ['left'],
      closed: async (page) => await page.locator('#view-epg .epg-group-menu').count() === 0,
    },
    async open(page) {
      const menu = page.locator('#view-epg .epg-group-menu');
      if (!await page.locator('#view-epg').isVisible()) {
        await openTab(page, 'epg');
        await expect(page.locator('#view-epg .epg-programme-item').first()).toBeVisible();
      }
      if (!await menu.count()) await page.locator('#view-epg [data-epg-group-toggle]').click();
      await page.mouse.move(1, 1);
      await expect(menu.locator('.epg-group-option').first()).toBeVisible();
    },
  },
  {
    ...RESUME_PROMPT,
    name: 'Guide resume prompt',
    scope: 'prompt.guide',
    async open(page) {
      await openTab(page, 'epg');
      const programme = page.locator(`#epg-programmes .epg-programme-item[data-key="${REPLAY_START}"]`);
      await expect(programme).toContainText(REPLAY_TITLE);
      await hover(programme);
      await page.keyboard.press('Enter');
      await expect(page.locator('.catchup-resume-prompt:not(.hidden) .catchup-resume-message')).toContainText(REPLAY_TITLE);
    },
  },
];
