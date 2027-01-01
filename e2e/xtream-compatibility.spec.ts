import { test, expect, type Page, enterTab, liveLoaded, pinClock, holdVideoReady, startClock, runTimers, CONFIG, readUserDataStore } from './helpers';
import { xtreamPlayerApi } from '../src/utils/xtream-url';
import { channelKey } from '../src/utils/channel-identity';
import type { Channel } from '../src/types';
import { routeFault } from './fixtures/fault-route';
import type { AppWorkerTasks } from '../src/workers/tasks';
import {
  XtreamReferenceServer,
} from './fixtures/xtream-reference-server';

const servers: XtreamReferenceServer[] = [];

async function startServer(profile: ConstructorParameters<typeof XtreamReferenceServer>[0]): Promise<XtreamReferenceServer> {
  const server = new XtreamReferenceServer(profile);
  await server.start();
  servers.push(server);
  return server;
}

async function seedAccount(
  page: Page,
  server: XtreamReferenceServer,
  liveOutput: 'ts' | 'm3u8' | 'auto' = 'ts',
): Promise<void> {
  await page.addInitScript(({ baseUrl, output }) => {
    localStorage.setItem('iptv_playlists', JSON.stringify([{
      id: 'x1',
      name: 'Account 1',
      url: baseUrl,
      source: 'xtream',
      xtream: { username: 'u1', password: 'p1', liveOutput: output },
    }]));
    localStorage.setItem('iptv_tz_mode', JSON.stringify('device'));
  }, { baseUrl: server.origin, output: liveOutput });
}

function key(page: Page, keyCode: number): Promise<void> {
  return page.evaluate(
    (code) => {
      document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: code, bubbles: true }));
    },
    keyCode,
  );
}

async function openEarlierProgramme(page: Page): Promise<void> {
  await key(page, 403);
  await expect(page.locator('#view-epg')).toBeVisible();
  await expect(page.locator('#epg-programmes [data-prog-idx="0"]'))
    .toContainText('Earlier Show');
  await key(page, 39);
  await key(page, 13);
}

test.afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.stop()));
});

test('skips short EPG on covered channels and loads only the focused non-archive stream', async ({ page }) => {
  const server = await startServer('full');
  await startClock(page);
  await seedAccount(page, server);
  await page.goto('/');
  const channels = page.locator('.channel-main .channel-item');
  await expect(channels.first().locator('.channel-now')).toHaveText('Live Show');
  await runTimers(page, CONFIG.XTREAM.EPG_SETTLE_MS * 2);
  expect(server.actions()).not.toContain('get_short_epg');
  server.respondOnce('get_short_epg', 200, JSON.stringify({ epg_listings: [{
    stream_id: 102, title: 'Second Show', start_timestamp: 1709982000, stop_timestamp: 1709989200,
  }] }));
  await page.keyboard.press('ArrowDown');
  await expect(channels.nth(1).locator('.channel-now')).toHaveText('Second Show');
  const request = await server.waitForRequest(r => r.searchParams.get('action') === 'get_short_epg');
  expect(request.searchParams.get('stream_id')).toBe('102');
  expect(server.actions()).not.toContain('get_simple_data_table');
});

test('renews the short guide of the channel in the Guide\'s window while the keys browse another', async ({ page }) => {
  const server = await startServer('full');
  await startClock(page);
  await holdVideoReady(page);
  await seedAccount(page, server);
  await page.addInitScript(() => localStorage.setItem('iptv_live_preview', 'true'));
  const respond = (title: string) => server.respondOnce('get_short_epg', 200, JSON.stringify({ epg_listings: [{
    stream_id: 102, title, start_timestamp: 1709982000, stop_timestamp: 1709989200,
  }] }));
  await page.goto('/');
  await expect(page.locator('.channel-main .channel-item').first().locator('.channel-now')).toHaveText('Live Show');
  respond('Second Show');
  await key(page, 403);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  const title = page.locator('.epg-preview-side .live-preview-title');
  await expect(title).toHaveText('Second Show');

  await page.keyboard.press('ArrowUp');
  respond('Renewed Show');
  await page.clock.fastForward(CONFIG.XTREAM.SHORT_EPG_TTL_MS + CONFIG.XTREAM.EPG_SETTLE_MS);
  await expect(title).toHaveText('Renewed Show');
  await page.keyboard.press('ArrowDown');
  const current = page.locator('#epg-programmes .state-live');
  await expect(current).toContainText('Renewed Show');
  respond('Latest Show');
  await page.clock.fastForward(CONFIG.XTREAM.SHORT_EPG_TTL_MS + CONFIG.XTREAM.EPG_SETTLE_MS);
  await expect(title).toHaveText('Latest Show');
  await expect(current).toContainText('Latest Show');
});

test('renews a delayed short guide at response expiry while staying on the player', async ({ page }) => {
  const server = await startServer({ profile: 'full', epg: { xmltv: false } });
  await startClock(page);
  await holdVideoReady(page);
  await seedAccount(page, server);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  await page.route('**/player_api.php*action=get_short_epg*', async route => {
    requests++;
    if (requests === 1) await held;
    await route.continue();
  });
  await page.goto('/');
  await page.locator('.channel-main .channel-item').first().click();
  await expect.poll(() => requests).toBe(1);
  await page.clock.fastForward(2000);
  release();
  await expect(page.locator('.osd-programme-title-text')).toHaveText('Live Show');
  await page.clock.fastForward(CONFIG.XTREAM.SHORT_EPG_TTL_MS - 1000);
  expect(requests).toBe(1);
  await runTimers(page, 1500);
  await expect.poll(() => requests).toBe(2);
});

test('fills Live and the OSD from one short guide when XMLTV is unavailable', async ({ page }) => {
  const server = await startServer({ profile: 'full', epg: { xmltv: false } });
  await pinClock(page);
  await holdVideoReady(page);
  await seedAccount(page, server);
  await page.goto('/');
  const first = page.locator('.channel-main .channel-item').first();
  await expect(first.locator('.channel-now')).toHaveText('Live Show');
  await first.click();
  await expect(page.locator('.osd-programme-title-text')).toHaveText('Live Show');
  await expect(page.locator('.osd-next-title')).toContainText('Next Show');
  expect(server.actions().filter(action => action === 'get_short_epg')).toHaveLength(1);
});

for (const layout of ['schedule', 'timeline']) {
  test('uses the shared archive in the ' + layout + ' without XMLTV', async ({ page }) => {
    const server = await startServer({ profile: 'full', epg: { xmltv: false, plainText: true } });
    await pinClock(page);
    await seedAccount(page, server);
    await page.addInitScript(value => localStorage.setItem('iptv_guide_layout', JSON.stringify(value)), layout);
    await page.goto('/');
    await liveLoaded(page);
    await key(page, 403);
    if (layout === 'timeline') {
      await expect(page.locator('.epg-tl-detail')).toContainText('Live Show');
    } else {
      const list = page.locator('#epg-programmes');
      await expect(list.locator('.epg-programme-item')).toHaveCount(3);
      await expect(list.locator('.state-live')).toContainText('Description 2');
      await expect(list.locator('.state-past')).toContainText('Earlier Show');
      await key(page, 39);
      await key(page, 13);
      await server.waitForRequest(r => r.pathname.startsWith('/timeshift/'));
    }
    expect(server.actions().filter(action => action === 'get_simple_data_table')).toHaveLength(1);
  });
}

test('fills a gap before a later XMLTV program in the OSD and non-archive Guide', async ({ page }) => {
  const server = await startServer('full');
  await pinClock(page);
  await holdVideoReady(page);
  await seedAccount(page, server);
  server.respondOnce('get_live_streams', 200, JSON.stringify([
    { stream_id: 101, name: 'Alpha', epg_channel_id: 'ch1', category_id: '1', tv_archive: 0 },
  ]));
  await page.route('**/xmltv.php*', route => route.fulfill({
    contentType: 'application/xml',
    body: '<tv><channel id="ch1"><display-name>Alpha</display-name></channel>'
      + '<programme channel="ch1" start="20240309110000 +0000" stop="20240309130000 +0000">'
      + '<title>Preferred Show</title></programme>'
      + '<programme channel="ch1" start="20240309150000 +0000" stop="20240309160000 +0000">'
      + '<title>Later Show</title></programme></tv>',
  }));
  await page.goto('/');
  const first = page.locator('.channel-main .channel-item').first();
  await expect(first.locator('.channel-now')).toHaveText('Preferred Show');
  await first.click();
  await expect(page.locator('.osd-next-title')).toContainText('Next Show');
  await key(page, 403);
  await expect(page.locator('#epg-programmes .state-past')).toContainText('Earlier Show');
  await expect(page.locator('#epg-programmes .state-future')).toHaveCount(2);
});

test('keeps XMLTV over conflicting JSON and fills the uncovered next slot', async ({ page }) => {
  const server = await startServer('full');
  await startClock(page);
  await seedAccount(page, server);
  await page.route('**/xmltv.php*', route => route.fulfill({
    contentType: 'application/xml',
    body: '<tv><channel id="ch1"><display-name>Alpha</display-name></channel>'
      + '<programme channel="ch1" start="20240309110000 +0000" stop="20240309130000 +0000">'
      + '<title>Preferred Show</title></programme></tv>',
  }));
  await page.goto('/');
  await expect(page.locator('.channel-main .channel-now').first()).toHaveText('Preferred Show');
  await runTimers(page, CONFIG.XTREAM.EPG_SETTLE_MS * 2);
  expect(server.actions()).not.toContain('get_short_epg');
  await key(page, 403);
  const list = page.locator('#epg-programmes');
  await expect(list.locator('.state-future')).toContainText('Next Show');
  await expect(list.locator('.state-live')).toHaveCount(1);
  await expect(list.locator('.state-live')).toContainText('Preferred Show');
});

test('the panel filters secondary categories and serves the selected movie with byte ranges', async ({ request }) => {
  const server = await startServer({ profile: 'full', catalog: { ratings: 'five-based' } });
  const api = server.origin + '/player_api.php?username=u1&password=p1&action=';
  const movies = await (await request.get(api + 'get_vod_streams&category_id=3')).json();
  expect(movies.map((m: { stream_id: number }) => m.stream_id)).toEqual([10, 13, 14, 15]);
  expect(movies[0]).not.toHaveProperty('rating');
  expect(movies[0]).toHaveProperty('rating_5based');
  const detail = await (await request.get(api + 'get_vod_info&vod_id=12')).json();
  expect(detail.info).not.toHaveProperty('rating');
  expect(detail.info.rating_5based).toBe(detail.movie_data.rating_5based);
  expect(detail).toMatchObject({
    movie_data: { stream_id: 12, container_extension: 'mp4' },
    info: { video: { width: 3840, color_transfer: 'smpte2084' }, audio: { channels: 8 } },
  });
  const path = server.origin + '/movie/u1/p1/12.mp4';
  const partial = await request.get(path, { headers: { Range: 'bytes=4-7' } });
  expect(partial.status()).toBe(206);
  expect((await partial.body()).toString()).toBe('ftyp');
  expect((await request.get(path, { headers: { Range: 'bytes=999999-' } })).status()).toBe(416);
  expect((await request.get(api + 'get_vod_info&vod_id=99')).status()).toBe(404);
  expect((await request.get(server.origin + '/movie/u1/p1/99.mp4')).status()).toBe(404);
});

test('the short guide starts on air and shares its listings with both archive spellings', async ({ request }) => {
  const server = await startServer({ profile: 'full', epg: { xmltv: false } });
  const api = server.origin + '/player_api.php?username=u1&password=p1&stream_id=101&action=';
  const full = await (await request.get(api + 'get_simple_data_table')).json();
  const legacy = await (await request.get(api + 'get_simple_date_table')).json();
  const short = await (await request.get(api + 'get_short_epg&limit=1')).json();
  expect(legacy).toEqual(full);
  expect(full.epg_listings[0].has_archive).toBe(1);
  expect(short.epg_listings).toEqual([full.epg_listings[1]]);
  expect(short.epg_listings[0].now_playing).toBe(1);
  expect(Buffer.from(short.epg_listings[0].title, 'base64').toString()).toBe('Live Show');
  expect((await request.get(server.origin + '/xmltv.php?username=u1&password=p1')).status()).toBe(404);
});

test('a live channel lock survives a stream format change and reload', async ({ page }) => {
  const server = await startServer({ profile: 'full' });
  const legacy = channelKey({ url: server.origin + '/live/u1/p1/101.ts' } as Channel);
  await page.addInitScript(({ url, key, version }) => {
    if (localStorage.getItem('iptv_playlists')) return;
    localStorage.setItem('iptv_playlists', JSON.stringify([{
      id: 'x1', name: 'Account 1', source: 'xtream', url, xtream: { username: 'u1', password: 'p1' },
    }]));
    localStorage.setItem('iptv_parental_control', JSON.stringify({
      version, enabled: true, pin: { algorithm: 'sha256', salt: 's1', digest: 'd1' },
      approvedSources: ['live|x1', 'vod|x1', 'series|x1'], concealMode: 'show-locked',
      unlockDuration: 'once', groupRules: {}, itemRules: { ['live-channel|' + key]: 'protect' },
    }));
  }, { url: server.origin, key: legacy, version: CONFIG.PARENTAL_CONTROL_VERSION });
  await page.goto('/');
  const row = page.locator('.channel-main .channel-item').first();
  await expect(row.locator('.lock-badge.is-locked')).toBeVisible();
  await enterTab(page, 'settings');
  const password = page.locator('.xtream-password');
  await password.fill('');
  await page.click('#save-settings');
  await expect(password).toBeFocused({ timeout: 2000 });
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('iptv_playlists')!)[0]?.id)).toBe('x1');
  await password.fill('p1');
  await page.locator('.xtream-output .dropdown-trigger').click();
  await page.locator('[data-dropdown-value="m3u8"]').click();
  await page.click('#save-settings');
  await server.waitForRequest(r => r.pathname === '/get.php' && r.searchParams.get('output') === 'm3u8');
  await liveLoaded(page);
  await page.reload();
  await expect(row).toHaveAttribute('data-channel-key', 'xc:x1:101');
  await row.click();
  await expect(page.locator('.parental-pin-prompt')).toBeVisible();
  await page.keyboard.press('Escape');
  await enterTab(page, 'settings');
  await page.locator('.xtream-username').fill('u2');
  await page.click('#save-settings');
  await page.locator('.confirmation-prompt [data-confirm-action="cancel"]').click();
  await expect(page.locator('.parental-pin-prompt')).toBeVisible();
  await page.keyboard.press('Escape');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('iptv_playlists')!)[0].id)).toBe('x1');
});

test('a legacy channel keeps its records only when the viewer keeps the account', async ({ page }) => {
  const first = await startServer({ profile: 'full' });
  const second = await startServer({ profile: 'full' });
  const legacy = channelKey({ url: first.origin + '/live/u1/p1/101.ts' } as Channel);
  await page.addInitScript(({ url, key, version }) => {
    if (localStorage.getItem('iptv_playlists')) return;
    localStorage.setItem('iptv_playlists', JSON.stringify([{
      id: 'x1', name: 'Account 1', source: 'xtream', url, xtream: { username: 'u1', password: 'p1' },
    }]));
    localStorage.setItem('iptv_favorites', JSON.stringify([key]));
    localStorage.setItem('iptv_reminders', JSON.stringify([{
      channelKey: key, channelName: 'Alpha', title: 'Show One',
      startMs: Date.now() + 3600000, stopMs: Date.now() + 7200000,
    }]));
    localStorage.setItem('iptv_channel_custom', JSON.stringify({
      version, overrides: { [key]: { name: 'Charlie' } }, groupOverrides: {}, order: [], groupOrder: [], customGroups: [],
    }));
  }, { url: first.origin, key: legacy, version: CONFIG.CHANNEL_CUSTOMIZATION_VERSION });
  await page.goto('/');
  const row = page.locator('.channel-main .channel-item').first();
  await expect(row).toContainText('Charlie');
  const change = async (url: string) => {
    await enterTab(page, 'settings');
    await page.locator('.xtream-url').fill(url);
    await page.click('#save-settings');
    const prompt = page.locator('.confirmation-prompt:not(.hidden)');
    await expect(prompt.locator('.confirmation-title')).toContainText('Account 1');
    await expect(prompt.getByRole('button', { name: 'Keep saved data' })).toBeVisible();
    await expect(prompt.locator('.focused')).toHaveText('Use as new account');
  };
  await change(second.origin);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Enter');
  await second.waitForRequest(r => r.pathname === '/get.php');
  await liveLoaded(page);
  await page.reload();
  await expect(row).toContainText('Charlie');
  await expect(row).toHaveAttribute('data-channel-key', 'xc:x1:101');
  await expect(row.locator('.favorite-glyph.set')).toBeVisible();
  expect(await readUserDataStore(page, 'favorites')).toEqual([{ key: 'favorite:xc:x1:101', value: 'xc:x1:101' }]);
  expect(await readUserDataStore(page, 'reminders')).toMatchObject([{ value: { channelKey: 'xc:x1:101' } }]);
  await change(first.origin);
  await page.keyboard.press('Enter');
  await expect(row).toContainText('Alpha');
  await expect(row).not.toHaveAttribute('data-channel-key', 'xc:x1:101');
  await expect(row.locator('.favorite-glyph.set')).toHaveCount(0);
});

test('a legacy channel keeps its own choices and one history row while a playlist is off', async ({ page }) => {
  const server = await startServer({ profile: 'full' });
  const legacy = channelKey({ url: server.origin + '/live/u1/p1/101.ts' } as Channel);
  await page.addInitScript(({ url, key }) => {
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'x1', name: 'Account 1', source: 'xtream', url, xtream: { username: 'u1', password: 'p1' } },
      { id: 'm1', name: 'Playlist 1', url: 'http://host/playlist.m3u', enabled: false },
    ]));
    localStorage.setItem('iptv_aspect_ratios', JSON.stringify({ [key]: 'zoom' }));
    localStorage.setItem('iptv_recently_watched_live', JSON.stringify(
      ['xc:x1:101', key].map((channelKey, i) => ({ channelKey, updatedAt: Date.now() - i }))));
  }, { url: server.origin, key: legacy });
  await page.goto('/');
  await liveLoaded(page);
  await expect(page.locator('[data-group="builtin:recently-watched"] .group-count')).toHaveText('1');
  const row = page.locator('.channel-main .channel-item').first();
  await expect(row).toHaveAttribute('data-channel-key', 'xc:x1:101');
  await row.click();
  await expect(page.locator('#view-player')).toBeVisible();
  await expect(page.locator('#video-player')).toHaveCSS('object-fit', 'cover');
});

test('checks and saves a new account, then tunes its only advertised format after reload', async ({ page }) => {
  const server = await startServer({
    profile: 'full', account: { allowed_output_formats: ' M3U8, ', auth: 'true', exp_date: '1893456000000' },
    playback: { redirect: true },
  });
  await page.goto('/');
  await enterTab(page, 'settings');
  await page.click('#add-xtream');
  const card = page.locator('#xtream-entries .xtream-card');
  await card.locator('.xtream-url').fill(server.origin);
  await card.locator('.xtream-username').fill('u1');
  await card.locator('.xtream-password').fill('p1');
  await card.locator('.check-xtream').click();
  await expect(card.locator('.xtream-status.ok')).toContainText('Connections: 1/3');
  await expect(card.locator('.xtream-status.ok')).toContainText('2030-01-01');
  await card.locator('.xtream-output .dropdown-trigger').click();
  await card.locator('[data-dropdown-value="auto"]').click();
  await page.click('#save-settings');
  await liveLoaded(page);
  await page.reload();
  const first = page.locator('.channel-main .channel-item').first();
  await expect(first).toContainText('Alpha');
  await first.click();
  await server.waitForRequest(r => r.pathname === '/media/live/u1/p1/101.m3u8');
});

for (const failure of ['malformed', 'stalled']) {
  test('keeps live TV usable after a ' + failure + ' catalog and retries on refresh', async ({ page }) => {
    await checkCatalogRecovery(page, failure);
  });
}

async function checkCatalogRecovery(page: Page, failure: string): Promise<void> {
  const server = await startServer({ profile: 'full', account: { allowed_output_formats: ['ts'] } });
  const catalog = /player_api\.php\?.*action=get_live_streams\b/;
  if (failure === 'stalled') {
    test.slow();
    await routeFault(page, catalog, { hang: true });
  } else {
    server.respondOnce('get_live_streams', 200, '[{');
  }
  await seedAccount(page, server, 'auto');
  const outcomes: string[] = [];
  page.on('console', message => {
    if (message.text().includes('event=xtream.live_catalog.completed')) outcomes.push(message.text());
  });
  await page.goto('/');
  await expect(page.locator('.channel-main .channel-item')).toHaveCount(2, {
    timeout: CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS,
  });
  expect(outcomes[0]).toContain('available=0');
  if (failure === 'stalled') await page.unroute(catalog);
  await server.waitForRequest(r => r.pathname === '/get.php' && r.searchParams.get('output') === 'ts');
  await enterTab(page, 'settings');
  const refreshed = page.waitForResponse(r => r.url().includes('action=get_live_streams'));
  await page.click('#refresh-data');
  expect(await (await refreshed).json()).toMatchObject([{ stream_id: 101 }, { stream_id: 102 }]);
  await expect.poll(() => outcomes.some(line => line.includes('available=1'))).toBe(true);
  await enterTab(page, 'live');
  await liveLoaded(page);
  await expect(page.locator('.channel-main .channel-item').first()).toContainText('Alpha');
}

test('shows movie_data when the panel omits the info block', async ({ page }) => {
  const server = await startServer({ profile: 'full', catalog: { movieDataOnly: true } });
  await seedAccount(page, server);
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'movies');
  const view = page.locator('#view-movies');
  await view.locator('.catalog-tile[data-item-id="10"]').first().click();
  await expect(view.locator('.detail-plot')).toContainText('Alternate movie plot 10');
});

for (const section of ['movies', 'series'] as const) {
  test('opens ' + section + ' details and follows the local media redirect', async ({ page }) => {
    const server = await startServer({
      profile: 'full', catalog: { ratings: 'five-based' }, playback: { redirect: true },
    });
    await seedAccount(page, server);
    await page.goto('/');
    await liveLoaded(page);
    await enterTab(page, section);
    const view = page.locator('#view-' + section);
    const movie = section === 'movies';
    const id = movie ? '10' : '20';
    await view.locator('.catalog-tile[data-item-id="' + id + '"]').first().click();
    await expect(view.locator('.detail-meta')).toContainText('8.4');
    if (movie) {
      await expect(view.locator('.detail-plot')).toContainText('Full movie plot 10');
      await view.locator('[data-action="play"]').click();
    } else {
      await view.locator('.series-season-btn[data-season="2"]').click();
      await view.locator('.episode-row[data-episode-id="21"]').click();
    }
    const path = movie ? '/movie/u1/p1/10.mp4' : '/series/u1/p1/21.mp4';
    await server.waitForRequest(r => r.pathname === path);
    await server.waitForRequest(r => r.pathname === '/media' + path);
  });
}

test('the app worker parses the live catalog without a page fallback', async ({ page }) => {
  const server = await startServer('player-api-only');
  const payload: AppWorkerTasks['xtream.live-streams']['request'] = {
    url: xtreamPlayerApi({ baseUrl: server.origin, username: 'u1', password: 'p1' }, 'get_live_streams'),
    timeout: CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS,
    maxBytes: CONFIG.XTREAM.CATALOG_MAX_BYTES,
  };
  await page.goto('/');
  const reply = await page.evaluate(async request => {
    const worker = new Worker('/js/app-worker.js');
    try {
      return await new Promise<unknown>((resolve, reject) => {
        worker.onmessage = event => resolve(event.data);
        worker.onerror = event => reject(new Error(event.message));
        worker.onmessageerror = () => reject(new Error('Unreadable worker reply'));
        worker.postMessage({ kind: 'request', id: 1, task: 'xtream.live-streams', payload: request });
      });
    } finally {
      worker.terminate();
    }
  }, payload);
  expect(reply).toMatchObject({
    kind: 'success', id: 1,
    result: {
      available: true,
      streams: [
        {
          streamId: '201', name: 'Alpha', epgChannelId: 'ch1', categoryIds: ['1'],
          directSource: `${server.origin}/direct/201.m3u8`,
        },
        { streamId: '202', name: 'Bravo', epgChannelId: 'ch2', categoryIds: ['9'], directSource: '' },
      ],
    },
  });
});

test('loads live channels from Player API when get.php is unavailable', async ({ page }) => {
  const server = await startServer('player-api-only');
  await seedAccount(page, server);

  await page.goto('/');

  const channels = page.locator('.channel-main .channel-item');
  await expect(channels).toHaveCount(2);
  await expect(channels.nth(0)).toContainText('Alpha');
  await expect(channels.nth(1)).toContainText('Bravo');
  await expect(page.locator('[data-group="source:Group 1"]')).toBeVisible();
  expect(server.actions()).toEqual(expect.arrayContaining([
    'get_live_categories',
    'get_live_streams',
  ]));

  const directRequest = server.waitForRequest(
    request => request.pathname === '/direct/201.m3u8',
  );
  await channels.nth(0).click();
  await directRequest;
});

test('constructs an HLS live URL when categories are unsupported', async ({ page }) => {
  const server = await startServer('uncategorized-hls');
  await seedAccount(page, server, 'm3u8');

  await page.goto('/');

  const channel = page.locator('.channel-main .channel-item').first();
  await expect(channel).toContainText('Alpha');
  const liveRequest = server.waitForRequest(
    request => request.pathname === '/live/u1/p1/201.m3u8',
  );
  await channel.click();
  await liveRequest;
});

test('supports XC M3U catch-up and the legacy action spelling', async ({ page }) => {
  const server = await startServer('legacy-xc');
  await seedAccount(page, server, 'm3u8');
  await pinClock(page);

  await page.goto('/');
  await liveLoaded(page);

  const legacyAction = server.waitForRequest(
    request => request.searchParams.get('action') === 'get_simple_date_table',
  );
  const catchupRequest = server.waitForRequest(
    request => request.pathname.endsWith('/101.m3u8'),
  );
  await openEarlierProgramme(page);

  await legacyAction;
  expect((await catchupRequest).pathname).toBe(
    '/timeshift/u1/p1/60/2024-03-09:12-00/101.m3u8',
  );
  const actions = server.actions();
  expect(actions.indexOf('get_simple_data_table'))
    .toBeLessThan(actions.indexOf('get_simple_date_table'));
});

test('falls through failed timeshift path variants in order', async ({ page }) => {
  const server = await startServer('catchup-variants');
  await seedAccount(page, server);
  await pinClock(page);

  await page.goto('/');
  await liveLoaded(page);

  await openEarlierProgramme(page);
  const candidates = [
    '/timeshift/u1/p1/60/2024-03-09:12-00/101.ts',
    '/timeshift/u1/p1/60/2024-03-09:12-00/101',
    '/timeshift/u1/p1/60/2024-03-09:12-00/101.m3u8',
  ];
  for (const candidate of candidates.slice(0, 2)) {
    await server.waitForRequest(request => request.pathname === candidate);
    await page.locator('#video-player').dispatchEvent('error');
  }
  await server.waitForRequest(request => request.pathname === candidates[2]);

  expect(server.timeshiftPaths().slice(0, 3)).toEqual(candidates);
});
