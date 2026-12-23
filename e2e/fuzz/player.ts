import { dismissPlayerOsd, routeFakeAi, type Page } from '../helpers';
import { hover, playIntoUpNext, seedOsdPlayback, seedUpNext } from '../navigation-helpers';
import { TAB_BAR, type Surface, clickAt, clickStill, enterDetail, openTab, pressRemote, waitShown } from './shared';

// Every channel's master: two audio renditions, two subtitles, and three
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
const VARIANT = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:6,\nhttp://host/seg.ts\n';

// Registered after the shared seed's manifest route, so these win.
async function seedTracks(page: Page): Promise<void> {
  const hls = (body: string) => ({ status: 200, contentType: 'application/vnd.apple.mpegurl', body });
  await page.route(/^http:\/\/host\/\d+\.m3u8$/, (r) => r.fulfill(hls(MASTER)));
  await page.route(/^http:\/\/host\/v\d+\.m3u8$/, (r) => r.fulfill(hls(VARIANT)));
}

const PLAYER = '#view-player';
const MENU = '#player-menu.visible';
const SIDEBAR = '#player-sidebar.visible';
const OSD = '#player-osd .osd-channel-name';
const FROM = `${PLAYER}, ${TAB_BAR}`;
const row = (action: string) => `${MENU} [data-menu-action="${action}"]`;

const shown = (page: Page, selector: string) => page.locator(selector).first().isVisible();

// Backs out of the player, so the next enter starts playback afresh.
async function leavePlayer(page: Page): Promise<void> {
  for (let i = 0; i < 4 && await shown(page, PLAYER); i++) await page.keyboard.press('Escape');
}

async function playLive(page: Page): Promise<boolean> {
  if (await shown(page, PLAYER)) return true;
  if (!await shown(page, '#view-channels') && !await openTab(page, 'live')) return false;
  await page.locator('#view-channels .channel-main').evaluate((el) => { el.scrollTop = 0; }).catch(() => undefined);
  const first = '#view-channels .channel-main [data-list-position="0"]';
  if (!await shown(page, first)) {
    await clickAt(page, '#view-channels .group-item[data-key="g:builtin:all"]', 1000);
    await page.locator('#view-channels .channel-main').evaluate((el) => { el.scrollTop = 0; }).catch(() => undefined);
  }
  if (!await clickAt(page, first)) return false;
  if (!await waitShown(page, OSD, 1500)) {
    await hover(page.locator(first).first());
    await page.keyboard.press('Enter');
  }
  return waitShown(page, OSD);
}

async function playVod(page: Page): Promise<boolean> {
  if (await shown(page, PLAYER)) return true;
  await enterDetail(page, 'movies');
  // Played before its info loads, a movie has no sidecar subtitles.
  await waitShown(page, '#view-movies .detail-plot');
  const play = page.locator('#view-movies [data-action="play"]').first();
  if (!await play.waitFor({ timeout: 5000 }).then(() => true, () => false)) return false;
  await hover(play);
  await page.keyboard.press('Enter');
  return waitShown(page, OSD);
}

// Closes the menu, the sidebar, and its group list, leaving the bare player.
async function closeOverlays(page: Page): Promise<void> {
  await page.mouse.move(960, 540);
  for (let i = 0; i < 3 && (await shown(page, MENU) || await shown(page, SIDEBAR)); i++) {
    await page.keyboard.press('ArrowRight');
  }
  for (const overlay of ['#subtitle-search .subs-overlay', '#subtitle-offset:not(.hidden)']) {
    if (await shown(page, overlay)) await page.keyboard.press('Escape');
  }
}

// The menu at its main page, by the pointer at the right edge, which then
// rests over it and keeps it from hiding itself.
async function openMainMenu(page: Page): Promise<boolean> {
  if (await shown(page, SIDEBAR)) await closeOverlays(page);
  if (!await shown(page, MENU)) {
    await page.mouse.move(1700, 540);
    await page.mouse.move(1900, 540);
    if (!await waitShown(page, MENU)) return false;
  }
  for (let i = 0; i < 3 && await page.locator(row('__menu_back__')).count(); i++) {
    await clickStill(page, row('__menu_back__'));
  }
  return !await page.locator(row('__menu_back__')).count();
}

// The main page with `action` listed; a live stream's tracks list theirs
// only once parsed, so the menu reopens until they do.
async function openMenuWith(page: Page, action: string): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    if (!await openMainMenu(page)) return false;
    if (await waitShown(page, row(action), 2000)) return true;
    await page.mouse.move(960, 540);
    await page.keyboard.press('ArrowRight');
  }
  return false;
}

async function openMenuPage(page: Page, open: string, rowAction: string): Promise<boolean> {
  if (!await openMenuWith(page, open) || !await clickStill(page, row(open))) return false;
  return waitShown(page, row(rowAction));
}

const LIVE_PAGES: Record<string, [string, string] | null> = {
  main: null,
  audio: ['__audio_open__', '__audio_track__'],
  subtitles: ['__subs_open__', '__subs_track__'],
  aspect: ['__aspect_open__', '__aspect_ratio__'],
  quality: ['__quality_open__', '__quality_pick__'],
};

async function enterLiveMenu(page: Page, variant: string | undefined): Promise<void> {
  if (!await playLive(page)) return;
  const target = LIVE_PAGES[variant ?? 'main'];
  const ok = target ? await openMenuPage(page, target[0], target[1]) : await openMenuWith(page, '__audio_open__');
  // A player without the stream's tracks (a movie, say): play the live one again.
  if (!ok) await leavePlayer(page);
}

async function enterSpeed(page: Page): Promise<void> {
  if (!await playVod(page)) return;
  if (!await openMenuPage(page, '__speed_open__', '__speed_rate__')) await leavePlayer(page);
}

// Translation lists only once a subtitle is on: pick one, then reopen.
async function enterTranslate(page: Page): Promise<void> {
  if (!await playVod(page)) return;
  if (!await openMenuPage(page, '__subs_open__', '__subs_track__')) {
    await leavePlayer(page);
    return;
  }
  if (!await page.locator(row('__subs_translate_open__')).count()) {
    if (!await clickStill(page, `${row('__subs_track__')}:not([data-track-index="-1"])`)
      || !await openMenuPage(page, '__subs_open__', '__subs_track__')) {
      await leavePlayer(page);
      return;
    }
  }
  if (!await clickStill(page, row('__subs_translate_open__'))
    || !await waitShown(page, row('__subs_translate_pick__'))) await leavePlayer(page);
}

// Opens the VOD menu's Subtitles pane, playing a movie first unless one
// plays. False when the player shows something else.
async function openSubtitleMenu(page: Page): Promise<boolean> {
  if (!await page.locator('#view-player').isVisible()) {
    await enterDetail(page, 'movies');
    // Played before its info loads, a movie has no sidecar subtitles to sync.
    await waitShown(page, '#view-movies .detail-plot');
    const play = page.locator('#view-movies [data-action="play"]').first();
    if (!await play.waitFor({ timeout: 5000 }).then(() => true, () => false)) return false;
    await hover(play);
    await page.keyboard.press('Enter');
    if (!await waitShown(page, '#player-osd .osd-channel-name')) return false;
  }
  await page.mouse.move(1700, 540);
  await page.mouse.move(1900, 540);
  if (!await waitShown(page, '#player-menu.visible')) return false;
  if (!await page.locator('#player-menu [data-menu-action="__subs_open__"]').count()) {
    await clickStill(page, '#player-menu [data-menu-action="__menu_back__"]');
  }
  if (!await clickStill(page, '#player-menu [data-menu-action="__subs_open__"]')) return false;
  return waitShown(page, '#player-menu [data-menu-action="__subs_search__"]', 1000);
}

// From a live channel's player, Back to where a movie can start.
async function openVodSubtitleMenu(page: Page): Promise<boolean> {
  if (await openSubtitleMenu(page)) return true;
  if (!await page.locator('#view-player').isVisible()) return false;
  await leavePlayer(page);
  if (!await waitShown(page, '.tab-bar-item[data-section="movies"]')) return false;
  return openSubtitleMenu(page);
}

async function enterSubtitleSearch(page: Page): Promise<void> {
  if (!await openVodSubtitleMenu(page)) return;
  if (await clickStill(page, '#player-menu [data-menu-action="__subs_search__"]')) {
    await waitShown(page, '#subtitle-search .subs-overlay');
  }
}

// Sync lists only once a shiftable subtitle is on: pick the sidecar, reopen.
async function enterSubtitleOffset(page: Page): Promise<void> {
  if (!await openVodSubtitleMenu(page)) return;
  const offset = '#player-menu [data-menu-action="__subs_offset__"]';
  if (!await page.locator(offset).count()) {
    // Without its sidecar, back out, so the next enter plays the movie again.
    if (!await clickStill(page, '#player-menu [data-menu-action="__subs_track__"][data-track-index="2000"]')) {
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      return;
    }
    await clickStill(page, '#player-menu [data-menu-action="__subs_open__"]');
  }
  if (await clickStill(page, offset)) await waitShown(page, '#subtitle-offset:not(.hidden)');
}

export const playerFuzzSurfaces: Record<string, Surface> = {
  'subtitle-search': {
    scope: 'player.subtitle_search',
    shows: '#subtitle-search .subs-overlay',
    from: FROM, player: true, needs: [], enter: enterSubtitleSearch, avoid: [],
    text: { kind: 'fill', values: ['Movie', 'one', ''] },
  },
  'subtitle-offset': {
    scope: 'player.subtitle_offset',
    shows: '#subtitle-offset:not(.hidden)',
    from: FROM, player: true, needs: [], enter: enterSubtitleOffset, avoid: [],
  },
  player: {
    scope: 'view.player',
    shows: PLAYER,
    from: TAB_BAR, player: true, needs: [], seed: seedTracks, avoid: [],
    async enter(page) {
      if (await playLive(page)) await closeOverlays(page);
    },
  },
  'player-up-next': {
    scope: 'player.up_next',
    shows: '.up-next-prompt',
    from: FROM, player: true, needs: [], seed: seedUpNext, avoid: [],
    async enter(page) {
      await leavePlayer(page);
      if (!await shown(page, '#view-series .episode-row')) await enterDetail(page, 'series');
      await playIntoUpNext(page);
    },
  },
  'player-osd': {
    scope: 'view.player',
    shows: '#player-osd .osd-controls .focused',
    from: FROM, player: true, needs: [], seed: seedOsdPlayback, avoid: [],
    async enter(page) {
      if (!await playVod(page)) return;
      await closeOverlays(page);
      if (!await shown(page, OSD)) await pressRemote(page, 'Yellow');
      await page.keyboard.press('ArrowDown');
    },
  },
  'player-sidebar': {
    scope: 'player.sidebar',
    shows: SIDEBAR,
    from: FROM, player: true, needs: [], seed: seedTracks, avoid: [],
    async enter(page) {
      if (!await playLive(page)) return;
      await closeOverlays(page);
      await dismissPlayerOsd(page);
      await page.keyboard.press('ArrowLeft');
      await waitShown(page, `${SIDEBAR} .sidebar-ch-item`);
    },
  },
  'player-menu': {
    scope: {
      main: 'player.menu:main',
      audio: 'player.menu:audio',
      subtitles: 'player.menu:subtitles',
      aspect: 'player.menu:aspect',
      quality: 'player.menu:quality',
    },
    variants: Object.keys(LIVE_PAGES),
    shows: MENU,
    from: FROM, player: true, needs: [], seed: seedTracks, enter: enterLiveMenu, avoid: [],
  },
  'player-speed': {
    scope: 'player.menu:speed',
    shows: row('__speed_rate__'),
    from: FROM, player: true, needs: [], enter: enterSpeed, avoid: [],
  },
  'player-translate': {
    scope: 'player.menu:translate',
    shows: row('__subs_translate_pick__'),
    from: FROM, player: true, needs: [],
    async seed(page) {
      await routeFakeAi(page, () => ({}));
    },
    enter: enterTranslate, avoid: [],
  },
};
