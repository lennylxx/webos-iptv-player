import { dismissPlayerOsd, expect, liveLoaded, routeFakeAi, type Page } from '../helpers';
import { hover, playIntoUpNext, seedOsdPlayback, seedUpNext } from '../navigation-helpers';
import { type Screen, openTab } from './shared';

// The first channel's master: two audio renditions, two subtitles, and three
// variants, so the live menu lists every track page and Video Quality.
const MASTER = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Track 1",LANGUAGE="l1",DEFAULT=YES',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Track 2",LANGUAGE="l2"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="Sub 1",LANGUAGE="l1",URI="http://host/s1.m3u8"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="Sub 2",LANGUAGE="l2",URI="http://host/s2.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=854x480,AUDIO="a",SUBTITLES="s"',
  'http://host/v480.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,AUDIO="a",SUBTITLES="s"',
  'http://host/v720.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="a",SUBTITLES="s"',
  'http://host/v1080.m3u8',
  '',
].join('\n');

// A variant with no segment is an empty level to hls.js, which zaps away.
export const VARIANT = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:6,\nhttp://host/seg.ts\n';

async function seedTracks(page: Page): Promise<void> {
  const hls = (body: string) => ({ status: 200, contentType: 'application/vnd.apple.mpegurl', body });
  await page.route('http://host/1.m3u8', (r) => r.fulfill(hls(MASTER)));
  await page.route(/^http:\/\/host\/v\d+\.m3u8$/, (r) => r.fulfill(hls(VARIANT)));
}

const playerShown = (page: Page) => page.locator('#view-player').isVisible();

async function playLive(page: Page): Promise<void> {
  if (await playerShown(page)) return;
  await page.goto('/');
  await liveLoaded(page);
  await expect(page.locator('#view-channels .channel-item').first()).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.locator('#player-osd .osd-channel-name')).toBeVisible();
}

async function playVod(page: Page): Promise<void> {
  if (await playerShown(page)) return;
  await openTab(page, 'movies');
  await hover(page.locator('#view-movies .catalog-tile[data-item-id="10"]').first());
  await page.keyboard.press('Enter');
  await expect(page.locator('#view-movies .detail-plot')).toBeVisible();
  await hover(page.locator('#view-movies [data-action="play"]'));
  await page.keyboard.press('Enter');
  await expect(page.locator('#player-osd .osd-channel-name')).toBeVisible();
}

const menuClosed = (page: Page) => page.locator('#player-menu').evaluate((el) => !el.classList.contains('visible'));

// The menu at its main page, by the pointer at the right edge, which then
// rests over it and keeps it from hiding itself. Opened again until the
// stream's tracks list their rows.
async function openMenu(page: Page, rows: string[] = []): Promise<void> {
  const menu = page.locator('#player-menu');
  await expect.poll(async () => {
    await page.mouse.move(960, 540);
    await page.mouse.move(1900, 540);
    await expect(menu).toHaveClass(/\bvisible\b/);
    await expect(menu.locator('.menu-header h2')).toHaveText('Menu');
    for (const row of rows) if (!await menu.locator(`[data-menu-action="${row}"]`).count()) return false;
    return true;
  }, { timeout: 15_000 }).toBe(true);
}

async function menuPage(page: Page, action: string, row: string): Promise<void> {
  const menu = page.locator('#player-menu');
  // Clicked, as the pointer resting on another row would win a hover.
  await menu.locator(`[data-menu-action="${action}"]`).click();
  await expect(menu.locator(row).first()).toBeVisible();
}

// Done sliding in, so every row is where the probe measures it.
async function settledMenu(page: Page): Promise<void> {
  await expect.poll(() => page.locator('#player-menu').evaluate((el) => getComputedStyle(el).transform))
    .toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/);
}

// A subtitle on, so Subtitle Sync lists, and the menu back at its main page.
async function vodSubtitleOn(page: Page): Promise<void> {
  const menu = page.locator('#player-menu');
  await openMenu(page);
  await menuPage(page, '__subs_open__', '[data-menu-action="__subs_track__"]');
  const sub = menu.locator('.menu-item[data-menu-action="__subs_track__"]:not([data-track-index="-1"])').first();
  if (!(await sub.textContent())?.includes('✓')) await sub.click();
}

const LIVE_ROWS = ['__audio_open__', '__subs_open__', '__quality_open__', '__aspect_open__'];

const MENU: Omit<Screen, 'name' | 'scope' | 'open'> = {
  root: '#player-menu',
  focusables: '.menu-item',
  columns: [],
  tags: [],
  cross: [],
  // Left and Right close the player menu.
  closedBy: { keys: ['left', 'right'], closed: menuClosed },
};

const liveMenu = (name: string, scope: Screen['scope'], open?: [string, string]): Screen => ({
  ...MENU,
  name,
  scope,
  seed: seedTracks,
  async open(page) {
    await playLive(page);
    await openMenu(page, LIVE_ROWS);
    if (open) await menuPage(page, open[0], open[1]);
    await settledMenu(page);
  },
});

const vodMenu = (name: string, scope: Screen['scope'], open?: [string, string]): Screen => ({
  ...MENU,
  name,
  scope,
  async open(page) {
    await playVod(page);
    await openMenu(page);
    if (open) await menuPage(page, open[0], open[1]);
    await settledMenu(page);
  },
});

const CHANNEL_PANEL_WIDTH = 420;

const sidebarClosed = (page: Page) => page.locator('#player-sidebar').evaluate((el) => !el.classList.contains('visible'));

const SIDEBAR: Omit<Screen, 'name' | 'open'> = {
  scope: 'player.sidebar',
  root: '#player-sidebar',
  focusables: '[data-focusable], [data-hover-target]',
  columns: [['groups', '.sidebar-group-panel'], ['channels', '.sidebar-channel-panel']],
  tags: [],
  cross: [
    { from: 'channels', direction: 'left', to: 'groups', why: 'Left opens the group list beside the channels' },
    { from: 'groups', direction: 'right', to: 'channels', why: 'Right closes the group list back to the channels' },
  ],
  // Right from the channels closes the sidebar.
  closedBy: { keys: ['right'], closed: sidebarClosed },
  seed: seedTracks,
};

async function openSidebar(page: Page): Promise<void> {
  await playLive(page);
  const sidebar = page.locator('#player-sidebar');
  if (!await sidebar.evaluate((el) => el.classList.contains('visible'))) {
    await dismissPlayerOsd(page);
    await page.keyboard.press('ArrowLeft');
  }
  await expect(sidebar).toHaveClass(/\bvisible\b/);
  await expect(sidebar.locator('.sidebar-ch-item').first()).toBeVisible();
}

// Done sliding, so every row is where the probe measures it.
const sidebarRight = (page: Page) => page.locator('#player-sidebar').evaluate((el) => Math.round(el.getBoundingClientRect().right));

export const playerScreens: Screen[] = [
  {
    name: 'Player Up Next',
    scope: 'player.up_next',
    root: '.up-next-prompt',
    focusables: '[data-focusable]',
    columns: [], tags: [], cross: [],
    seed: seedUpNext,
    async open(page) {
      await openTab(page, 'series');
      await hover(page.locator('#view-series .catalog-tile[data-item-id="20"]').first());
      await page.keyboard.press('Enter');
      await playIntoUpNext(page);
    },
  },
  {
    name: 'Player OSD controls',
    scope: 'view.player',
    root: '#player-osd .osd-controls',
    focusables: 'button:enabled',
    columns: [], tags: [], cross: [],
    placeByKeys: true,
    seed: seedOsdPlayback,
    async open(page) {
      await playVod(page);
      const osd = page.locator('#player-osd');
      await expect(osd.locator('[data-step]:enabled')).toHaveCount(2);
      await page.keyboard.press('ArrowDown');
      await expect(osd.locator('[data-playpause]')).toHaveClass(/focused/);
    },
    closedBy: {
      keys: ['up'],
      closed: async page => await page.locator('#player-osd').isVisible()
        && !await page.locator('#player-osd .focused').count(),
    },
  },
  liveMenu('Player menu', 'player.menu:main'),
  vodMenu('Player menu VOD', 'player.menu:main'),
  liveMenu('Player menu audio', 'player.menu:audio', ['__audio_open__', '[data-menu-action="__audio_track__"]']),
  liveMenu('Player menu subtitles', 'player.menu:subtitles', ['__subs_open__', '[data-menu-action="__subs_track__"]']),
  vodMenu('Player menu VOD subtitles', 'player.menu:subtitles', ['__subs_open__', '[data-menu-action="__subs_search__"]']),
  vodMenu('Player menu speed', 'player.menu:speed', ['__speed_open__', '[data-menu-action="__speed_rate__"]']),
  liveMenu('Player menu aspect ratio', 'player.menu:aspect', ['__aspect_open__', '[data-menu-action="__aspect_ratio__"]']),
  liveMenu('Player menu quality', 'player.menu:quality', ['__quality_open__', '[data-menu-action="__quality_pick__"]']),
  {
    ...SIDEBAR,
    name: 'Player sidebar',
    async open(page) {
      await openSidebar(page);
      await expect.poll(() => sidebarRight(page)).toBe(CHANNEL_PANEL_WIDTH);
    },
  },
  {
    ...SIDEBAR,
    name: 'Player sidebar groups',
    // The group list alone: the channels beside it are the screen above.
    focusables: '.sidebar-group-panel [data-hover-target]',
    columns: [],
    cross: [],
    // Right closes the group list.
    closedBy: {
      keys: ['right'],
      closed: (page) => page.locator('#player-sidebar').evaluate((el) => !el.classList.contains('groups-expanded')),
    },
    async open(page) {
      await openSidebar(page);
      const sidebar = page.locator('#player-sidebar');
      if (!await sidebar.evaluate((el) => el.classList.contains('groups-expanded'))) await page.keyboard.press('ArrowLeft');
      await expect(sidebar).toHaveClass(/\bgroups-expanded\b/);
      await expect.poll(() => sidebar.evaluate((el) => getComputedStyle(el).transform))
        .toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/);
      await expect(sidebar.locator('.sidebar-group-panel .focused')).toHaveCount(1);
    },
  },
  {
    name: 'Player subtitle sync',
    scope: 'player.subtitle_offset',
    root: '#subtitle-offset',
    focusables: '[data-focusable]',
    columns: [],
    tags: [],
    cross: [],
    async open(page) {
      await playVod(page);
      await vodSubtitleOn(page);
      await openMenu(page);
      await menuPage(page, '__subs_open__', '[data-menu-action="__subs_offset__"]');
      await page.locator('#player-menu [data-menu-action="__subs_offset__"]').click();
      await expect(page.locator('#subtitle-offset .subs-offset-reset')).toBeVisible();
    },
  },
  {
    name: 'Player translation language',
    scope: 'player.menu:translate',
    root: '#player-menu',
    focusables: '.menu-item',
    columns: [],
    tags: [],
    cross: [],
    // Left and Right close the player menu.
    closedBy: {
      keys: ['left', 'right'],
      closed: (page) => page.locator('#player-menu').evaluate((el) => !el.classList.contains('visible')),
    },
    async seed(page) {
      await routeFakeAi(page, () => ({}));
    },
    async open(page) {
      const menu = page.locator('#player-menu');
      if (!await page.locator('#view-player').isVisible()) {
        await openTab(page, 'movies');
        await hover(page.locator('#view-movies .catalog-tile[data-item-id="10"]').first());
        await page.keyboard.press('Enter');
        await expect(page.locator('#view-movies .detail-plot')).toBeVisible();
        await hover(page.locator('#view-movies [data-action="play"]'));
        await page.keyboard.press('Enter');
        await expect(page.locator('#player-osd .osd-channel-name')).toBeVisible();
      }
      const openSubtitles = async () => {
        await page.mouse.move(960, 540);
        await page.mouse.move(1900, 540);
        await expect(menu).toBeVisible();
        await hover(menu.locator('[data-menu-action="__subs_open__"]'));
        await page.keyboard.press('Enter');
      };
      await openSubtitles();
      const sub = menu.locator('.menu-item[data-menu-action="__subs_track__"]:not([data-track-index="-1"])').first();
      if (!(await sub.textContent())?.includes('✓')) {
        await hover(sub);
        await page.keyboard.press('Enter');
        await openSubtitles();
      }
      await hover(menu.locator('[data-menu-action="__subs_translate_open__"]'));
      await page.keyboard.press('Enter');
      await expect(menu.locator('[data-menu-action="__subs_translate_pick__"]').first()).toBeVisible();
      // Done sliding in, so every row is where the probe measures it.
      await expect.poll(() => menu.evaluate((el) => getComputedStyle(el).transform))
        .toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/);
    },
  },
  {
    name: 'Player online subtitles',
    scope: 'player.subtitle_search',
    root: '#subtitle-search',
    focusables: '[data-focusable], .subs-search-input',
    columns: [],
    tags: [],
    cross: [],
    async open(page) {
      await playVod(page);
      await openMenu(page);
      await menuPage(page, '__subs_open__', '[data-menu-action="__subs_search__"]');
      await page.locator('#player-menu [data-menu-action="__subs_search__"]').click();
      await expect(page.locator('#subtitle-search .subs-row')).toHaveCount(2);
    },
  },
];
