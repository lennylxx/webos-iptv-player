import { expect } from '../helpers';
import { channelPlaylist } from '../fixtures/live';
import { hover } from '../navigation-helpers';
import { openTab, REPLAY_START, REPLAY_TITLE, RESUME_PROMPT, type Screen } from './shared';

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
