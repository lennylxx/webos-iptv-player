import {
  dismissPlayerOsd,
  liveLoaded,
  test,
  expect,
  enterTab,
  fakePhoneSetup,
  isChromium53,
  neuterVideo,
  readUserDataStore,
  routeFakeAi,
  routeLiveManifest,
  routePlaylist,
  seedPlaylist,
  scrollAndRender,
  afterQueuedTasks,
  holdVideoReady,
  trackWorkerTasks,
  workerTasks,
} from './helpers';
import type { Page, Request } from '@playwright/test';
import { startFaultServer } from './fixtures/fault-server';
import { XtreamReferenceServer } from './fixtures/xtream-reference-server';

async function openManagerWithNewPin(page: Page): Promise<void> {
  await neuterVideo(page);
  await routePlaylist(page);
  await routeLiveManifest(page);
  await seedPlaylist(page);
  await page.goto('/');

  await enterTab(page, 'settings');
  await expect(page.locator('#manage-parental-controls')).toHaveText('Turn on');
  await expect(page.locator('.parental-entry-title .parental-entry-status')).toHaveText('Off');
  await page.locator('#manage-parental-controls').click();

  const prompt = page.locator('.parental-pin-prompt');
  await expect(prompt).toBeVisible();
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(prompt.locator('h2')).toContainText('Confirm');
  await prompt.locator('.parental-pin-input').fill('1234');

  await expect(page.locator('#view-parental-controls')).toBeVisible();
}

async function seedVodAccount(page: Page): Promise<void> {
  const streams = [
    { stream_id: 10, name: 'Movie One', stream_icon: '', container_extension: 'mp4', category_id: '1' },
    { stream_id: 20, name: 'Movie Two', stream_icon: '', container_extension: 'mp4', category_id: '2' },
  ];
  await page.route('**/get.php*', route =>
    route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: '#EXTM3U\n' }));
  await page.route('**/xmltv.php*', route =>
    route.fulfill({ status: 200, contentType: 'application/xml', body: '<tv></tv>' }));
  await page.route('**/player_api.php*', route => {
    const url = new URL(route.request().url());
    const action = url.searchParams.get('action');
    const category = url.searchParams.get('category_id');
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (action === 'get_vod_categories') {
      return json([{ category_id: '1', category_name: 'Cat A' }, { category_id: '2', category_name: 'Cat B' }]);
    }
    if (action === 'get_vod_streams') {
      return json(streams.filter(item => !category || item.category_id === category));
    }
    return json(action ? [] : {});
  });
  await page.addInitScript(() => {
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'x1', name: 'X Account', url: 'http://host.example.com:8080',
        source: 'xtream', xtream: { username: 'u', password: 'p' } },
    ]));
  });
}

async function routeVodCatalog(
  page: Page,
  categories: Array<{ category_id: string; category_name: string }>,
  streams: (category: string | null) => unknown[],
): Promise<void> {
  await page.route('**/get.php*', route =>
    route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: '#EXTM3U\n' }));
  await page.route('**/xmltv.php*', route =>
    route.fulfill({ status: 200, contentType: 'application/xml', body: '<tv></tv>' }));
  await page.route('**/player_api.php*', route => {
    const url = new URL(route.request().url());
    const action = url.searchParams.get('action');
    const body = action === 'get_vod_categories' ? categories
      : action === 'get_vod_streams' ? streams(url.searchParams.get('category_id'))
        : action ? [] : {};
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.addInitScript(() => {
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'x1', name: 'X Account', url: 'http://host.example.com:8080',
        source: 'xtream', xtream: { username: 'u', password: 'p' } },
    ]));
  });
}

async function createPinFromSettings(page: Page): Promise<void> {
  await enterTab(page, 'settings');
  await page.locator('#manage-parental-controls').click();
  const prompt = page.locator('.parental-pin-prompt');
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(prompt.locator('h2')).toContainText('Confirm');
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(page.locator('#view-parental-controls')).toBeVisible();
}

async function chooseOption(page: Page, id: string, value: string): Promise<void> {
  await page.locator('[data-parental-tab="options"]').click();
  await page.locator(`#${id} [data-value="${value}"]`).click();
  await expect(page.locator(`#${id} .active`)).toHaveAttribute('data-value', value);
}

// Leaving the manager starts an unlock session; "Once" leaves content locked.
// Hide mode disables "Once", so lock again from the tab bar instead.
async function leaveLocked(page: Page): Promise<void> {
  await page.locator('[data-parental-tab="options"]').click();
  if (await page.locator('#parental-duration [data-value="once"]').isDisabled()) {
    await page.locator('[data-parental-back]').click();
    await page.locator('.tab-bar [data-lock-now]').click();
    await expect(page.locator('.tab-bar [data-lock-now]')).toHaveCount(0);
    return;
  }
  await chooseOption(page, 'parental-duration', 'once');
  await page.locator('[data-parental-back]').click();
}

test('disables Turn on where the PIN cannot be stored', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window.crypto, 'subtle', { configurable: true, get: () => undefined });
  });
  await neuterVideo(page);
  await routePlaylist(page);
  await seedPlaylist(page);
  await page.goto('/');
  await enterTab(page, 'settings');

  const turnOn = page.locator('#manage-parental-controls');
  await expect(turnOn).toBeDisabled();
  await expect(turnOn).not.toHaveAttribute('data-focusable', /.*/);
  await expect(turnOn.locator('xpath=following-sibling::div[contains(@class,"settings-item-hint")]'))
    .toHaveText("Parental controls aren't available on this device.");
  await turnOn.click({ force: true });
  await expect(page.locator('.parental-pin-prompt')).toBeHidden();
});

test('protects a live group and unlocks deferred playback with the PIN', async ({ page }) => {
  await openManagerWithNewPin(page);
  const prompt = page.locator('.parental-pin-prompt');
  const news = page.locator('[data-parental-group]').filter({ hasText: 'News' });
  await expect(news).toBeVisible();
  await news.click();
  await expect(news).toContainText('Locked');

  await leaveLocked(page);
  await enterTab(page, 'live');
  await page.locator('.channel-main .channel-item').first().click();

  await expect(prompt).toBeVisible();
  await liveLoaded(page);
  await prompt.locator('.parental-pin-input').fill('0000');
  await expect(prompt.locator('.parental-pin-error')).toContainText('Incorrect');

  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(prompt).toBeHidden();
  await expect(page.locator('#view-player')).toBeVisible();
});

test('upload changes update parental sources without losing the browsed group and channel', async ({ page }) => {
  await fakePhoneSetup(page);
  await openManagerWithNewPin(page);
  await expect(page.locator('[data-parental-group="0"]')).toHaveClass(/\bfocused\b/);
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('[data-parental-item]')).toContainText('Channel Two');
  await page.keyboard.press('ArrowRight');
  const item = page.locator('[data-parental-item].focused');
  await expect(item).toContainText('Channel Two');

  const list = 'http://127.0.0.1:9999/uploads';
  const url = `${list}/ch3.m3u`;
  await page.route(url, route => route.fulfill({ body: '#EXTM3U\n#EXTINF:-1 group-title="Other",Charlie\nhttp://host/c' }));
  const sync = async (revision: number | null) => {
    await page.route(list, route => route.fulfill({ json: revision === null ? []
      : [{ id: 'ch3', name: 'Playlist 3', count: 1, createdAt: revision, url }] }));
    const loaded = page.waitForEvent('console', m => m.text().includes('[App] loadData:'));
    await page.evaluate(() => (window as unknown as { __phonePush__: (event: unknown) => void })
      .__phonePush__({ event: 'uploads-changed' }));
    await loaded;
  };
  await sync(1);
  await expect(item).toContainText('Channel Two');
  await expect(page.locator('[data-parental-group].active')).toContainText('Movies');
  const source = page.locator('[data-parental-source]').filter({ hasText: 'Playlist 3' });
  await expect(source).toBeVisible();
  await source.click();
  await expect(page.locator('[data-parental-item]')).toContainText('Charlie');
  // A failed replacement retains the old channels, not approval for the new file.
  await page.route(url, route => route.fulfill({ status: 503 }), { times: 1 });
  await sync(2);
  await expect(source.locator('strong')).toHaveText('Locked');
  await expect(page.locator('[data-parental-item]')).toContainText('Charlie');
  await sync(null);
  await expect(page.locator('[data-parental-source]')).toHaveCount(0);
  await expect(page.locator('[data-parental-group].active')).toContainText('News');
  await expect(page.locator('[data-parental-item]')).toContainText('Channel One');
});

test('a phone change that reloads the channels cancels a pending unlock', async ({ page }) => {
  const phone = await fakePhoneSetup(page);
  await openManagerWithNewPin(page);
  const prompt = page.locator('.parental-pin-prompt');
  const news = page.locator('[data-parental-group]').filter({ hasText: 'News' });
  await news.click();
  await expect(news).toContainText('Locked');
  await leaveLocked(page);
  await enterTab(page, 'live');
  await page.locator('.channel-main .channel-item').first().click();
  await expect(prompt).toBeVisible();

  await phone([{ id: 1, type: 'manual-epg-sources', sources: [{ url: 'http://host/e.xml', playlistIds: ['p1'] }] }]);
  await expect(prompt).toBeHidden();
  await liveLoaded(page);
  await expect(page.locator('#view-player')).toBeHidden();
});

test('a source added after turning on stays locked until the manager opens it', async ({ page }) => {
  await openManagerWithNewPin(page);
  await leaveLocked(page);
  await page.route('**/second.m3u', route => route.fulfill({
    status: 200,
    contentType: 'application/x-mpegurl',
    body: '#EXTM3U\n#EXTINF:-1 group-title="Kids",Channel Three\nhttp://streams.example.com/three.m3u8',
  }));

  await enterTab(page, 'settings');
  await page.locator('#add-playlist').click();
  // Clicked as a viewer would, so the ring moves with the caret: fill()
  // alone moves only the caret, leaving two rings on screen.
  await page.locator('.playlist-name').last().click();
  await page.locator('.playlist-name').last().fill('Second');
  await page.locator('.playlist-url').last().click();
  await page.locator('.playlist-url').last().fill('http://host.example.com/second.m3u');
  await page.locator('.playlist-url').last().blur();
  await page.evaluate(() => {
    document.getElementById('save-settings')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  });
  await page.keyboard.press('Enter');

  const prompt = page.locator('.parental-pin-prompt');
  const channel = (name: string) =>
    page.locator('.channel-main .channel-item').filter({ hasText: name });
  await expect(channel('Channel Three')).toBeVisible();
  await channel('Channel Three').click();
  await expect(prompt).toBeVisible();
  await prompt.locator('[data-pin-action="cancel"]').click();
  await expect(prompt).toBeHidden();
  await channel('Channel One').click();
  await expect(page.locator('#view-player')).toBeVisible();
  await dismissPlayerOsd(page);
  await page.keyboard.press('Escape');

  await enterTab(page, 'settings');
  await page.locator('#manage-parental-controls').click();
  await prompt.locator('.parental-pin-input').fill('1234');
  const view = page.locator('#view-parental-controls');
  const second = view.locator('[data-parental-source]').filter({ hasText: 'Second' });
  await expect(second).toContainText('1 locked');
  await second.click();
  const kids = view.locator('[data-parental-group]').filter({ hasText: 'Kids' });
  await expect(kids).toContainText('Locked');
  await kids.click();
  await expect(kids).toContainText('Not locked');
});

test('channels hidden from the list are locked with their source', async ({ page }) => {
  await neuterVideo(page);
  await routePlaylist(page);
  await routeLiveManifest(page);
  await seedPlaylist(page);
  await page.goto('/');
  const pressKey = (keyCode: number) => page.evaluate(
    k => document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: k, bubbles: true })),
    keyCode,
  );
  await expect(page.locator('.channel-main .channel-item')).toHaveCount(2);
  // Seed the pointer: before its first move, a mouseover can't be told
  // from content sliding under it, so it is ignored after a key.
  await page.mouse.move(1, 1);
  await pressKey(405);
  const second = page.locator('.channel-main .channel-item').nth(1);
  await second.hover();
  await expect(second).toHaveClass(/focused/);
  await pressKey(13);
  await pressKey(404);
  await pressKey(405);
  await expect(page.locator('.channel-main .channel-item')).toHaveCount(1);

  await enterTab(page, 'settings');
  await page.locator('#manage-parental-controls').click();
  const prompt = page.locator('.parental-pin-prompt');
  await prompt.locator('.parental-pin-input').fill('1234');
  await prompt.locator('.parental-pin-input').fill('1234');
  const movies = page.locator('[data-parental-group]').filter({ hasText: 'Movies' });
  await movies.click();
  await expect(movies).toHaveClass(/active/);
  await movies.click();
  await expect(movies).toContainText('Locked');
  await leaveLocked(page);

  await enterTab(page, 'settings');
  await page.locator('[data-settings-target="sources"]').click();
  await page.locator('#show-hidden [data-value="on"]').click();
  await page.locator('#save-settings').click();
  const hidden = page.locator('.channel-main .channel-item').filter({ hasText: 'Channel Two' });
  await expect(hidden).toBeVisible();
  await hidden.click();
  await expect(prompt).toBeVisible();
});

test('pointing a reviewed source at a new address locks it again', async ({ page }) => {
  await openManagerWithNewPin(page);
  await leaveLocked(page);
  await page.route('**/second.m3u', route => route.fulfill({
    status: 200,
    contentType: 'application/x-mpegurl',
    body: '#EXTM3U\n#EXTINF:-1 group-title="Kids",Channel Three\nhttp://streams.example.com/three.m3u8',
  }));

  await enterTab(page, 'settings');
  await page.locator('.playlist-url').first().fill('http://host.example.com/second.m3u');
  await page.locator('.playlist-url').first().blur();
  await page.evaluate(() => {
    document.getElementById('save-settings')!
      .dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  });
  await page.keyboard.press('Enter');

  const prompt = page.locator('.parental-pin-prompt');
  const channel = page.locator('.channel-main .channel-item').filter({ hasText: 'Channel Three' });
  await expect(channel).toBeVisible();
  await channel.click();
  await expect(prompt).toBeVisible();
});

test('selects a group with the first click and keeps it while the pointer moves on', async ({ page }) => {
  await openManagerWithNewPin(page);
  const view = page.locator('#view-parental-controls');
  const group = (name: string) => view.locator('[data-parental-group]').filter({ hasText: name });
  const itemColumn = view.locator('.parental-column-item');
  const item = itemColumn.locator('[data-parental-item]').filter({ hasText: 'Channel Two' });
  const clear = view.locator('[data-parental-action="blue"]');

  // Hover only highlights; the first click selects and the next one locks.
  await group('Movies').hover();
  await expect(group('Movies')).toHaveClass(/\bfocused\b/);
  await expect(group('News')).toHaveClass(/\bactive\b/);
  await expect(itemColumn.locator('h3')).toHaveText('News');

  await group('Movies').click();
  await expect(group('Movies')).toHaveClass(/\bactive\b/);
  await expect(itemColumn.locator('h3')).toHaveText('Movies');
  await expect(group('Movies').locator('.lock-badge')).not.toHaveClass(/is-locked/);
  await expect(item).toContainText('Not locked');
  await expect(clear).toHaveCount(0);

  await group('Movies').click();
  await expect(group('Movies').locator('.lock-badge')).toHaveClass(/is-locked/);
  await expect(group('News').locator('.lock-badge')).not.toHaveClass(/is-locked/);
  await expect(item).toContainText('Locked');

  // An item is either locked or not; unlocking it inside a locked group sets it separately.
  await item.click();
  await expect(item).toContainText('Not locked');
  await expect(item.locator('.parental-exception')).toHaveText('Set separately');
  await expect(itemColumn.locator('.parental-column-head')).toContainText('1 set separately');
  await expect(group('Movies')).toContainText(/\d+ of \d+ locked/);
  await expect(clear).toHaveText('Clear separate settings in "Movies"');
  // With focus in the items, the color keys act on the current group.
  await expect(view.locator('[data-parental-action="red"]')).toHaveText('Lock all in "Movies"');

  // A partial lock is a stored state, not a property of the group whose items are shown.
  await group('News').click();
  await expect(itemColumn.locator('h3')).toHaveText('News');
  await expect(view.locator('[data-parental-action="red"]')).toHaveText('Lock all groups');
  await expect(group('Movies')).toContainText(/\d+ of \d+ locked/);
  await group('Movies').click();
  await expect(clear).toHaveText('Clear separate settings in "Movies"');

  // Crossing another group on the way to the legend must not change the current group.
  await group('News').hover();
  await expect(group('Movies')).toHaveClass(/\bactive\b/);
  await clear.hover();
  await expect(group('Movies')).toHaveClass(/\bactive\b/);
  await clear.click();
  await expect(item).toContainText('Locked');
  await expect(group('Movies')).toContainText('Locked');
  await expect(clear).toHaveCount(0);

  await view.locator('[data-parental-action="green"]').click();
  await expect(view.locator('[data-parental-group] .lock-badge.is-locked')).toHaveCount(0);
  await view.locator('[data-parental-action="red"]').click();
  for (const name of ['News', 'Movies']) {
    await expect(group(name).locator('.lock-badge')).toHaveClass(/is-locked/);
  }
});

test('a clicked group loads its items without the D-pad debounce', async ({ page }) => {
  await openManagerWithNewPin(page);
  const view = page.locator('#view-parental-controls');
  // Frozen timers: only a load that skips the debounce can show the items.
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  await view.locator('[data-parental-group]').filter({ hasText: 'Movies' }).click();
  await expect(view.locator('.parental-column-item [data-parental-item]').filter({ hasText: 'Channel Two' }))
    .toBeVisible();
});

test('logs how many items a group loaded for tv.sh diag', async ({ page }) => {
  const logs: string[] = [];
  page.on('console', message => logs.push(message.text()));
  await openManagerWithNewPin(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('[data-parental-group]').filter({ hasText: 'Movies' }).click();
  const rows = view.locator('.parental-column-item [data-parental-item]');
  await expect(rows.filter({ hasText: 'Channel Two' })).toBeVisible();
  const count = await rows.count();
  const event = new RegExp(`\\bevent=parental\\.manager\\.items source=\\S+ items=${count} elapsedMs=\\d+`);
  await expect.poll(() => logs.some(line => event.test(line))).toBe(true);
});

test('locks and unlocks everything in a group from the item column', async ({ page }) => {
  await openManagerWithNewPin(page);
  const view = page.locator('#view-parental-controls');
  const group = (name: string) => view.locator('[data-parental-group]').filter({ hasText: name });
  const items = view.locator('.parental-column-item [data-parental-item]');
  const red = view.locator('[data-parental-action="red"]');
  const green = view.locator('[data-parental-action="green"]');

  // M3U only: no content-type toggle, avatar, or playlist column.
  await expect(view.locator('#parental-kind')).toHaveCount(0);
  await expect(view.locator('.parental-account')).toBeHidden();
  await expect(view.locator('.parental-column-source')).toHaveCount(0);

  // Left/Right crosses columns even from a row below the shorter item list,
  // and the re-render that follows keeps the D-pad highlight.
  await group('Movies').click();
  await expect(items.first()).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(red).toHaveText('Lock all in "Movies"');
  await expect(items.first()).toHaveClass(/focused/);
  await page.keyboard.press('ArrowLeft');
  await expect(red).toHaveText('Lock all groups');
  await expect(group('Movies')).toHaveClass(/focused/);

  await group('Movies').hover();
  await items.first().click();
  await expect(items.first()).toContainText('Locked');
  await expect(red).toHaveText('Lock all in "Movies"');
  await red.click();
  await expect(group('Movies')).toContainText('Locked');
  await expect(items.locator('.parental-exception')).toHaveCount(0);
  await expect(items.filter({ hasText: 'Not locked' })).toHaveCount(0);
  await expect(group('News')).toContainText('Not locked');

  await items.first().click();
  await expect(items.first().locator('.parental-exception')).toHaveCount(1);
  await expect(green).toHaveText('Unlock all in "Movies"');
  await green.click();
  await expect(group('Movies')).toContainText('Not locked');
  await expect(items.locator('.lock-badge.is-locked')).toHaveCount(0);
  await expect(items.locator('.parental-exception')).toHaveCount(0);
});

test('shows only the selected account, and its avatar switches the whole app', async ({ page }) => {
  await seedVodAccount(page);
  const live = (name: string, group: string) =>
    `#EXTM3U\n#EXTINF:-1 group-title="${group}",${name}\nhttp://streams.example.com/${name.replace(/ /g, '')}.m3u8\n`;
  await page.route('**/get.php*', route => route.fulfill({
    status: 200,
    contentType: 'application/x-mpegurl',
    body: route.request().url().includes('username=v') ? live('Y One', 'Y Group') : live('X One', 'X Group'),
  }));
  await page.route('**/list.m3u', route =>
    route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: live('L One', 'L Group') }));
  // No live catalog: every channel the playlist lists stays.
  await page.route(url => url.pathname.endsWith('/player_api.php')
    && url.searchParams.get('action') === 'get_live_streams', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.addInitScript(() => {
    const playlists = JSON.parse(localStorage.getItem('iptv_playlists') ?? '[]');
    playlists.unshift({ id: 'm1', name: 'List', url: 'http://host.example.com/list.m3u', source: 'url' });
    playlists.push({ id: 'x2', name: 'Y Account', url: 'http://host.example.com:8080',
      source: 'xtream', xtream: { username: 'v', password: 'q' } });
    localStorage.setItem('iptv_playlists', JSON.stringify(playlists));
  });
  const events: string[] = [];
  page.on('console', msg => events.push(msg.text()));
  await page.goto('/');
  await liveLoaded(page);
  await createPinFromSettings(page);

  const view = page.locator('#view-parental-controls');
  const playlists = view.locator('.parental-column-source [data-parental-source]');
  const groups = view.locator('[data-parental-group]');
  await expect(playlists).toHaveText([/List/, /X Account/]);
  await expect(view.locator('.parental-account-name')).toHaveText('X Account');

  // The header rule ends on the groups column's divider, clear of the avatar.
  const edges = await view.evaluate((root) => ({
    rule: root.querySelector('.parental-heading')!.getBoundingClientRect().right,
    divider: root.querySelectorAll('.parental-column')[2]!.getBoundingClientRect().left,
  }));
  expect(Math.abs(edges.rule - edges.divider)).toBeLessThanOrEqual(1);

  await playlists.filter({ hasText: 'X Account' }).click();
  await expect(groups).toHaveText([/X Group/]);

  await view.locator('.account-avatar').click();
  // Only the manager's own switcher answers, not the tab bar's.
  await expect(page.locator('.tab-bar-account .account-menu')).toHaveCount(0);
  await view.locator('.account-menu-item[data-account-id="x2"]').click();
  await expect(view.locator('.account-menu')).toHaveCount(0);
  await expect(view.locator('.parental-account-name')).toHaveText('Y Account');
  await expect(playlists).toHaveText([/List/, /Y Account/]);
  await expect(playlists.filter({ hasText: 'Y Account' })).toHaveClass(/\bactive\b/);
  await expect(groups).toHaveText([/Y Group/]);
  await expect(page.locator('.tab-bar-account .account-avatar')).toHaveText('Y');
  await expect(view).toBeVisible();
  expect(events.filter(text => text.includes('event=xtream.account.switched')))
    .toEqual([expect.stringContaining('reload=true relock=false')]);

  // Movies has one source per account, so the playlist column goes away.
  await view.locator('#parental-kind [data-value="vod"]').click();
  await expect(view.locator('#parental-kind [data-value="vod"]')).toHaveClass(/\bactive\b/);
  await expect(view.locator('.parental-column-source')).toHaveCount(0);
  await expect(view.locator('.parental-column-group h3')).toHaveText('Categories');
  await expect(groups.filter({ hasText: 'Cat A' })).toBeVisible();

  // Back closes the menu without leaving the manager.
  await view.locator('.account-avatar').click();
  await expect(view.locator('.account-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(view.locator('.account-menu')).toHaveCount(0);
  await expect(view).toBeVisible();
});

test('lists a disabled account like a disabled playlist, without its catalogs', async ({ page }) => {
  await seedVodAccount(page);
  await page.addInitScript(() => {
    const playlists = JSON.parse(localStorage.getItem('iptv_playlists') ?? '[]');
    playlists.push({ id: 'x2', name: 'Y Account', url: 'http://host.example.com:8080',
      source: 'xtream', xtream: { username: 'v', password: 'q' } });
    playlists.push({ id: 'x3', name: 'Z Account', url: 'http://host.example.com:8080',
      source: 'xtream', xtream: { username: 'w', password: 'r' }, enabled: false });
    localStorage.setItem('iptv_playlists', JSON.stringify(playlists));
  });
  await page.goto('/');
  await liveLoaded(page);
  await createPinFromSettings(page);

  const view = page.locator('#view-parental-controls');
  const playlists = view.locator('.parental-column-source [data-parental-source]');
  await expect(playlists).toHaveText([/X Account/, /Z Account/]);
  await expect(playlists.filter({ hasText: 'Z Account' })).toContainText('Disabled');
  await expect(playlists.filter({ hasText: 'X Account' })).not.toContainText('Disabled');

  await view.locator('.account-avatar').click();
  await expect(view.locator('.account-menu-item')).toHaveCount(2);
  await expect(view.locator('.account-menu-item[data-account-id="x3"]')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Its playlist opens, but Movies stays the selected account's.
  await playlists.filter({ hasText: 'Z Account' }).click();
  await expect(playlists.filter({ hasText: 'Z Account' })).toHaveClass(/\bactive\b/);
  await view.locator('#parental-kind [data-value="vod"]').click();
  await expect(view.locator('.parental-account-name')).toHaveText('X Account');
  await expect(view.locator('[data-parental-group]').filter({ hasText: 'Cat A' })).toBeVisible();
});

// Regression: a switch superseded by another ended the wait for the latest
// one, and adopted its account from a half-loaded list, so a group that
// arrived later was never locked.
test('an account still loading after a superseded switch keeps late groups locked', async ({ page }) => {
  const head = '#EXTM3U\n' + Array.from({ length: 3000 }, (_, i) =>
    `#EXTINF:-1 group-title="Early",Early ${i}\nhttp://streams.example.com/e${i}.m3u8\n`).join('');
  const body = head + '#EXTINF:-1 group-title="Late",Late One\nhttp://streams.example.com/late.m3u8\n';
  const server = await startFaultServer((path) => {
    if (path === '/get.php') {
      return { headers: { 'content-type': 'application/x-mpegurl' }, body, stallAfterBytes: Buffer.byteLength(head) };
    }
    if (path === '/xmltv.php') return { headers: { 'content-type': 'application/xml' }, body: '<tv></tv>' };
    return { headers: { 'content-type': 'application/json' }, body: '{}' };
  });
  let bravoCatalogs = 0;
  let releaseBravo!: () => void;
  const bravoGate = new Promise<void>(resolve => { releaseBravo = resolve; });
  const live = (name: string, group: string) =>
    `#EXTM3U\n#EXTINF:-1 group-title="${group}",${name}\nhttp://streams.example.com/${name.replace(/ /g, '')}.m3u8\n`;
  // C's own server answers for it.
  const examples = (url: URL) => url.hostname.endsWith('.example.com');
  await page.route(url => examples(url) && url.pathname.endsWith('/get.php'), route => route.fulfill({
    status: 200,
    contentType: 'application/x-mpegurl',
    body: route.request().url().includes('host2.example.com') ? live('B One', 'B Group') : live('A One', 'A Group'),
  }));
  await page.route(url => examples(url) && url.pathname.endsWith('/xmltv.php'), route =>
    route.fulfill({ status: 200, contentType: 'application/xml', body: '<tv></tv>' }));
  await page.route(url => examples(url) && url.pathname.endsWith('/player_api.php'), async route => {
    const url = new URL(route.request().url());
    // Bravo's live catalog stalls, so its load is still running at the switch.
    if (url.hostname === 'host2.example.com' && url.searchParams.get('action') === 'get_live_streams') {
      bravoCatalogs++;
      await bravoGate;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }).catch(() => {});
  });
  await routeLiveManifest(page);
  await page.addInitScript(() => {
    if (localStorage.getItem('iptv_playlists')) return;
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'x1', name: 'A Account', url: 'http://host.example.com:8080',
        source: 'xtream', xtream: { username: 'u', password: 'p' } },
      { id: 'x2', name: 'B Account', url: 'http://host2.example.com:8080',
        source: 'xtream', xtream: { username: 'v', password: 'q' } },
    ]));
  });

  try {
    await page.goto('/');
    await liveLoaded(page);
    await createPinFromSettings(page);
    // Added after the PIN, so it waits for the parent's review.
    await page.evaluate((url) => {
      const playlists = JSON.parse(localStorage.getItem('iptv_playlists') ?? '[]') as unknown[];
      playlists.push({ id: 'x3', name: 'C Account', url, source: 'xtream', xtream: { username: 'w', password: 'r' } });
      localStorage.setItem('iptv_playlists', JSON.stringify(playlists));
    }, server.url(''));
    await page.reload();
    await liveLoaded(page);
    await enterTab(page, 'settings');
    await page.locator('#manage-parental-controls').click();
    await page.locator('.parental-pin-prompt .parental-pin-input').fill('1234');

    const view = page.locator('#view-parental-controls');
    const groups = view.locator('[data-parental-group]');
    await expect(groups).toHaveText([/A Group/]);
    const pick = async (id: string): Promise<void> => {
      await view.locator('.account-avatar').click();
      await view.locator(`.account-menu-item[data-account-id="${id}"]`).click();
      await expect(view.locator('.account-menu')).toHaveCount(0);
    };
    await pick('x2');
    await expect.poll(() => bravoCatalogs).toBe(1);
    // The switch stops Bravo's load, which ends while C's goes on.
    const bravoEnded = page.waitForEvent('console', msg => msg.text().includes('[App] loadData:'));
    await pick('x3');
    await bravoEnded;
    // The head of C's playlist has arrived.
    await expect.poll(() => page.locator('.tab-bar-progress-fill').evaluate(
      el => parseFloat((el as HTMLElement).style.transform.replace('scaleX(', '')) || 0)).toBeGreaterThan(0);
    await afterQueuedTasks(page);
    server.release();

    await expect(groups).toHaveText([/Early/, /Late/]);
    await expect(groups.filter({ hasText: 'Late' })).toContainText('Locked');
    await expect(groups.filter({ hasText: 'Early' })).toContainText('Locked');
  } finally {
    releaseBravo();
    await server.close();
  }
});

test('the account menu opened from the D-pad shows one ring and Back returns it to the avatar', async ({ page }) => {
  await seedVodAccount(page);
  await page.addInitScript(() => {
    const playlists = JSON.parse(localStorage.getItem('iptv_playlists') ?? '[]');
    playlists.push({ id: 'x2', name: 'Y Account', url: 'http://host.example.com:8080',
      source: 'xtream', xtream: { username: 'v', password: 'q' } });
    localStorage.setItem('iptv_playlists', JSON.stringify(playlists));
  });
  await page.goto('/');
  await createPinFromSettings(page);
  await page.mouse.move(0, 0);

  const view = page.locator('#view-parental-controls');
  const avatar = view.locator('.account-avatar');
  // Up from the group column to the header tabs, then Right to the account avatar.
  for (let step = 0; step < 8 && !(await avatar.evaluate(el => el.classList.contains('focused'))); step++) {
    await page.keyboard.press(step < 4 ? 'ArrowUp' : 'ArrowRight');
  }
  await expect(avatar).toHaveClass(/\bfocused\b/);

  await page.keyboard.press('Enter');
  await expect(view.locator('.account-menu')).toBeVisible();
  await expect(view.locator('.focused')).toHaveCount(1);
  await expect(view.locator('.account-menu-item.focused')).toHaveCount(1);

  await page.keyboard.press('Escape');
  await expect(view.locator('.account-menu')).toHaveCount(0);
  await expect(avatar).toHaveClass(/\bfocused\b/);
  await expect(view.locator('.focused')).toHaveCount(1);
});

test('closing the account menu with a click on the avatar lights the avatar under the pointer', async ({ page }) => {
  await seedVodAccount(page);
  await page.addInitScript(() => {
    const playlists = JSON.parse(localStorage.getItem('iptv_playlists') ?? '[]');
    playlists.push({ id: 'x2', name: 'Y Account', url: 'http://host.example.com:8080',
      source: 'xtream', xtream: { username: 'v', password: 'q' } });
    localStorage.setItem('iptv_playlists', JSON.stringify(playlists));
  });
  await page.goto('/');
  await createPinFromSettings(page);

  const view = page.locator('#view-parental-controls');
  const avatar = view.locator('.account-avatar');
  await avatar.click();
  await expect(view.locator('.account-menu')).toBeVisible();
  await avatar.click();
  await expect(view.locator('.account-menu')).toHaveCount(0);

  await expect(avatar).toHaveClass(/\bfocused\b/);
  await expect(view.locator('.focused')).toHaveCount(1);
});

test('sets options and removes all locks from the Options tab', async ({ page }) => {
  await openManagerWithNewPin(page);
  const news = page.locator('[data-parental-group]').filter({ hasText: 'News' });
  await news.click();
  await expect(news.locator('.lock-badge')).toHaveClass(/is-locked/);

  await page.locator('[data-parental-tab="options"]').click();
  await expect(page.locator('[data-parental-group]')).toHaveCount(0);
  await expect(page.locator('[data-parental-action]')).toHaveCount(0);

  const once = page.locator('#parental-duration [data-value="once"]');
  await expect(page.locator('#parental-duration .active')).toHaveAttribute('data-value', 'once');
  await page.locator('#parental-conceal [data-value="hide-locked"]').click();
  await expect(page.locator('#parental-conceal .active')).toHaveAttribute('data-value', 'hide-locked');
  await expect(page.locator('#parental-conceal [data-value="hide-locked"]')).toHaveClass(/active/);
  await expect(page.locator('#parental-conceal [data-value="hide-locked"]')).toHaveClass(/focused/);
  await expect(once).toBeDisabled();
  await expect(once).not.toHaveAttribute('data-focusable', '');
  await expect(page.locator('#parental-duration .active')).toHaveAttribute('data-value', '5-minutes');
  await page.locator('[data-parental-tab="rules"]').click();
  await page.locator('[data-parental-tab="options"]').click();
  await expect(page.locator('#parental-conceal .active')).toHaveAttribute('data-value', 'hide-locked');

  await expect(page.locator('[data-parental-remove-all]')).toHaveClass(/btn-danger/);
  await expect(page.locator('[data-parental-change-pin]')).not.toHaveClass(/btn-danger/);
  await page.locator('[data-parental-remove-all]').click();
  const confirm = page.locator('.confirmation-prompt');
  await expect(confirm).toContainText('Remove all locks?');
  await confirm.locator('[data-confirm-action="confirm"]').click();
  await expect(page.locator('.toast')).toContainText('All locks removed.');
  await expect(page.locator('.parental-pin-prompt')).toBeHidden();

  await page.locator('[data-parental-tab="rules"]').click();
  await expect(news.locator('.lock-badge')).not.toHaveClass(/is-locked/);
});

test('leaving the manager cancels its catalog loads', async ({ page }) => {
  test.skip(isChromium53(), 'the legacy AbortController rejects the fetch without cancelling it');
  await seedVodAccount(page);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/player_api.php*', async route => {
    if (new URL(route.request().url()).searchParams.get('action') !== 'get_vod_categories') {
      return route.fallback();
    }
    await held;
    await route.fallback().catch(() => {});
  });
  const aborted = page.waitForEvent('requestfailed', request =>
    request.url().includes('get_vod_categories'));
  await page.goto('/');
  await enterTab(page, 'settings');
  await page.locator('#manage-parental-controls').click();
  const prompt = page.locator('.parental-pin-prompt');
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(prompt.locator('h2')).toContainText('Confirm');
  await prompt.locator('.parental-pin-input').fill('1234');

  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  await expect(view.locator('#parental-kind [data-value="vod"]')).toHaveClass(/\bactive\b/);
  await view.locator('[data-parental-back]').click();
  await expect(view).toBeHidden();
  await aborted;
  release();
});

test('a reminder launch for a hidden locked channel asks for the PIN and plays', async ({ page }) => {
  await openManagerWithNewPin(page);
  await page.locator('[data-parental-group]').filter({ hasText: 'News' }).click();
  await chooseOption(page, 'parental-conceal', 'hide-locked');
  await leaveLocked(page);

  await page.evaluate(() => {
    const url = 'http://streams.example.com/one.m3u8';
    let h = 0x811c9dc5;
    for (let i = 0; i < url.length; i++) { h ^= url.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    const reminderChannelKey = (h >>> 0).toString(16).padStart(8, '0');
    document.dispatchEvent(new CustomEvent('webOSRelaunch', { detail: { reminderChannelKey } }));
  });
  const prompt = page.locator('.parental-pin-prompt');
  await expect(prompt).toBeVisible();
  await expect(prompt).toContainText('Enter PIN to watch a locked program');
  await expect(prompt).not.toContainText('Channel One');
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(page.locator('#view-player')).toBeVisible();
  await expect(page.locator('#view-player')).toContainText('Channel One');
});

// Regression: a movie waiting for its PIN kept its prompt when a reminder
// tuned a channel, and the PIN then went on with the movie over Live, whose
// Back led to a Movies view already let go.
test('a reminder tuning a channel drops a movie still waiting for its PIN', async ({ page }) => {
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, [{ category_id: '1', category_name: 'Cat A' }], () => [
    { stream_id: 10, name: 'Movie One', stream_icon: '', container_extension: 'mp4', category_id: '1' },
  ]);
  await page.route('**/get.php*', route => route.fulfill({
    status: 200, contentType: 'application/x-mpegurl',
    body: '#EXTM3U\n#EXTINF:-1 group-title="News",Channel One\nhttp://streams.example.com/one.m3u8\n',
  }));
  // No live API answer, so the channels come from the M3U above.
  await page.route('**/player_api.php*', route =>
    (new URL(route.request().url()).searchParams.get('action') ?? '').startsWith('get_live')
      ? route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
      : route.fallback());
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  const category = view.locator('[data-parental-group]').filter({ hasText: 'Cat A' });
  // Cat A starts selected, so one click locks it.
  await expect(category).toHaveClass(/\bactive\b/);
  await category.click();
  await expect(category).toContainText('Locked');
  await leaveLocked(page);

  await enterTab(page, 'movies');
  const tile = page.locator('#view-movies .catalog-tile[data-item-id="10"]');
  await expect(tile).toBeVisible();
  await tile.click();
  const play = page.locator('#view-movies [data-action="play"]');
  await expect(play).toBeVisible();
  await play.click();
  const prompt = page.locator('.parental-pin-prompt');
  await expect(prompt).toBeVisible();
  await expect(prompt.locator('h2')).toContainText('Movie One');

  await page.evaluate(() => {
    const url = 'http://streams.example.com/one.m3u8';
    let h = 0x811c9dc5;
    for (let i = 0; i < url.length; i++) { h ^= url.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    const reminderChannelKey = (h >>> 0).toString(16).padStart(8, '0');
    document.dispatchEvent(new CustomEvent('webOSRelaunch', { detail: { reminderChannelKey } }));
  });
  await expect(page.locator('#view-player')).toBeVisible();
  await expect(page.locator('#view-player')).toContainText('Channel One');
  await expect(prompt).toBeHidden();
});

test('removing a source with locks asks for the PIN', async ({ page }) => {
  await openManagerWithNewPin(page);
  await page.locator('[data-parental-group]').filter({ hasText: 'News' }).click();
  await leaveLocked(page);

  await enterTab(page, 'settings');
  const rows = page.locator('#playlist-entries [data-source-entry]');
  await expect(rows).toHaveCount(1);
  await rows.first().locator('.remove-playlist').click();
  const prompt = page.locator('.parental-pin-prompt');
  await expect(prompt).toContainText('Enter PIN to remove "Test"');
  await expect(rows).toHaveCount(1);
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(prompt).toBeHidden();
  await expect(rows).toHaveCount(0);
});

test('auto-play skips a locked last channel at startup', async ({ page }) => {
  await openManagerWithNewPin(page);
  await page.locator('[data-parental-group]').filter({ hasText: 'News' }).click();
  await leaveLocked(page);
  await page.evaluate(() => {
    const url = 'http://streams.example.com/one.m3u8';
    let h = 0x811c9dc5;
    for (let i = 0; i < url.length; i++) { h ^= url.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    localStorage.setItem('iptv_auto_play', 'true');
    localStorage.setItem('iptv_last_channel', JSON.stringify({ index: 0, key: (h >>> 0).toString(16).padStart(8, '0') }));
  });
  await page.reload();

  await liveLoaded(page);
  await expect(page.locator('.channel-item').first()).toBeVisible();
  await expect(page.locator('.parental-pin-prompt')).toBeHidden();
  await expect(page.locator('#view-player')).toBeHidden();
});

test('turns parental controls off and on from the Options tab', async ({ page }) => {
  await openManagerWithNewPin(page);
  await page.locator('[data-parental-tab="options"]').click();
  const power = page.locator('#view-parental-controls .source-toggle');
  await expect(power).toHaveAttribute('aria-pressed', 'true');

  await power.click();
  await expect(power).toHaveAttribute('aria-pressed', 'false');
  await expect(power).toHaveClass(/focused/);
  await expect(page.locator('.parental-options-pane')).toHaveClass(/parental-options-off/);

  await expect(page.locator('[data-parental-change-pin]')).toHaveCount(0);

  // Off clears the PIN, so turning back on asks for a new one.
  const prompt = page.locator('.parental-pin-prompt');
  await power.click();
  await expect(prompt.locator('h2')).toHaveText('Set a PIN to turn on parental controls');
  await prompt.locator('[data-pin-action="cancel"]').click();
  await expect(power).toHaveAttribute('aria-pressed', 'false');

  await power.click();
  await prompt.locator('.parental-pin-input').fill('5678');
  await prompt.locator('.parental-pin-input').fill('5678');
  await expect(power).toHaveAttribute('aria-pressed', 'true');
  await expect(power).toHaveClass(/focused/);
  await expect(page.locator('.parental-options-pane')).not.toHaveClass(/parental-options-off/);
  await expect(page.locator('[data-parental-change-pin]')).toBeVisible();
});

test('turning off clears the PIN so Settings offers to turn it on again', async ({ page }) => {
  await openManagerWithNewPin(page);
  const news = page.locator('[data-parental-group]').filter({ hasText: 'News' });
  await news.click();
  await page.locator('[data-parental-tab="options"]').click();
  await page.locator('#view-parental-controls .source-toggle').click();
  await page.locator('[data-parental-back]').click();

  const entry = page.locator('#manage-parental-controls');
  await expect(entry).toHaveText('Turn on');
  await expect(page.locator('.parental-entry-title .parental-entry-status')).toHaveText('Off');
  await entry.click();
  const prompt = page.locator('.parental-pin-prompt');
  await expect(prompt.locator('h2')).toHaveText('Set a PIN to turn on parental controls');
  await prompt.locator('.parental-pin-input').fill('5678');
  await prompt.locator('.parental-pin-input').fill('5678');
  await expect(page.locator('#view-parental-controls')).toBeVisible();
  await expect(news.locator('.lock-badge')).toHaveClass(/is-locked/);
});

test('relocking an earlier channel keeps the Guide on the browsed channel', async ({ page }) => {
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routePlaylist(page, ['#EXTM3U', ...[1, 2, 3].map(i =>
    `#EXTINF:-1 group-title="Group ${i}",Channel ${i}\nhttp://host/ch${i}.m3u8`)].join('\n'));
  await seedPlaylist(page);
  await page.addInitScript(() => localStorage.setItem('iptv_live_preview', 'true'));
  await page.goto('/');
  await liveLoaded(page);
  await createPinFromSettings(page);
  await page.locator('[data-parental-group]').filter({ hasText: 'Group 1' }).click();
  await chooseOption(page, 'parental-conceal', 'hide-locked');
  await page.locator('[data-parental-back]').click();
  await enterTab(page, 'epg');
  const rows = page.locator('#epg-channels .epg-channel-item');
  await rows.first().click();
  await expect(page.locator('.epg-preview-side .live-preview-channel')).toHaveText('Channel 1');
  await rows.nth(1).click();
  await page.locator('.tab-bar [data-lock-now]').click();
  await expect(rows).toHaveCount(2);
  await expect(page.locator('.epg-preview-side')).toHaveCount(0);
  await expect(page.locator('#epg-channels .selected')).toContainText('Channel 2');
});

test('hides locked content until the manager is left with an unlock session', async ({ page }) => {
  await openManagerWithNewPin(page);
  const view = page.locator('#view-parental-controls');
  const news = view.locator('[data-parental-group]').filter({ hasText: 'News' });
  await news.click();
  await expect(news).toContainText('Locked');
  await chooseOption(page, 'parental-conceal', 'hide-locked');
  await leaveLocked(page);

  await enterTab(page, 'live');
  const groups = page.locator('#view-channels .group-item');
  await expect(groups.filter({ hasText: 'Movies' })).toBeVisible();
  await expect(groups.filter({ hasText: 'News' })).toHaveCount(0);
  await expect(page.locator('#view-channels .channel-item')
    .filter({ hasText: 'Channel One' })).toHaveCount(0);

  await enterTab(page, 'settings');
  const status = page.locator('.parental-entry-title .parental-entry-status');
  await expect(status).toHaveText('On');
  await expect(status).toHaveClass(/is-on/);
  await page.locator('#manage-parental-controls').click();
  const prompt = page.locator('.parental-pin-prompt');
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(news).toBeVisible();

  await chooseOption(page, 'parental-duration', 'until-backgrounded');
  await page.locator('[data-parental-back]').click();
  await enterTab(page, 'live');
  await expect(groups.filter({ hasText: 'News' })).toBeVisible();
});

test('marks locked content with a lock that opens during an unlock session', async ({ page }) => {
  await openManagerWithNewPin(page);
  const news = page.locator('[data-parental-group]').filter({ hasText: 'News' });
  await news.click();
  await expect(news).toContainText('Locked');
  await leaveLocked(page);

  await enterTab(page, 'live');
  const groups = page.locator('#view-channels .group-item');
  const channels = page.locator('#view-channels .channel-main .channel-item');
  await expect(groups.filter({ hasText: 'News' }).locator('.lock-badge.is-locked')).toBeVisible();
  await expect(groups.filter({ hasText: 'Movies' }).locator('.lock-badge')).toHaveCount(0);
  await expect(channels.filter({ hasText: 'Channel One' })
    .locator('.lock-badge.is-locked')).toBeVisible();
  await expect(channels.filter({ hasText: 'Channel Two' }).locator('.lock-badge')).toHaveCount(0);

  await enterTab(page, 'settings');
  await page.locator('#manage-parental-controls').click();
  const prompt = page.locator('.parental-pin-prompt');
  await prompt.locator('.parental-pin-input').fill('1234');
  await chooseOption(page, 'parental-duration', 'until-backgrounded');
  await page.locator('[data-parental-back]').click();

  await enterTab(page, 'live');
  await expect(channels.filter({ hasText: 'Channel One' })
    .locator('.lock-badge.is-unlocked')).toBeVisible();
  await expect(groups.filter({ hasText: 'News' }).locator('.lock-badge.is-unlocked')).toBeVisible();

  const lockNow = page.locator('.tab-bar [data-lock-now]');
  await expect(lockNow).toHaveText('Lock now');
  await lockNow.click();
  await expect(lockNow).toHaveCount(0);
  await expect(groups.filter({ hasText: 'News' }).locator('.lock-badge.is-locked')).toBeVisible();
});

test('changes the PIN from the Options tab', async ({ page }) => {
  await openManagerWithNewPin(page);
  await page.locator('[data-parental-tab="options"]').click();
  await page.locator('[data-parental-change-pin]').click();
  const prompt = page.locator('.parental-pin-prompt');
  await expect(prompt.locator('h2')).toHaveText('Enter a new PIN');
  await prompt.locator('.parental-pin-input').fill('5678');
  await expect(prompt.locator('h2')).toHaveText('Confirm the new PIN');
  await prompt.locator('.parental-pin-input').fill('5678');
  await expect(prompt).toBeHidden();
  await expect(page.locator('.toast')).toContainText('PIN changed.');
  await expect(page.locator('#view-parental-controls')).toBeVisible();

  await page.locator('[data-parental-back]').click();
  await expect(page.locator('#manage-parental-controls')).toHaveText('Manage');
  await page.locator('#manage-parental-controls').click();
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(prompt.locator('.parental-pin-error')).toContainText('Incorrect');
  await prompt.locator('.parental-pin-input').fill('5678');
  await expect(page.locator('#view-parental-controls')).toBeVisible();
});

test('Xtream adult flags only suggest locks until the parent accepts them', async ({ page }) => {
  const server = new XtreamReferenceServer('full');
  await server.start();
  try {
    await neuterVideo(page);
    await page.addInitScript(url => localStorage.setItem('iptv_playlists', JSON.stringify([{
      id: 'x1', name: 'Account 1', source: 'xtream', url, xtream: { username: 'u1', password: 'p1' },
    }])), server.origin);
    await page.goto('/');
    await liveLoaded(page);
    await createPinFromSettings(page);
    const view = page.locator('#view-parental-controls');
    const group = (name: string) => view.locator('[data-parental-group]', { hasText: name });
    await expect(group('Group 3').locator('.parental-suggested')).toBeVisible();
    await expect(group('Group 3')).toContainText('Not locked');
    await view.locator('#parental-kind [data-value="vod"]').click();
    await expect(group('Group 3').locator('.parental-suggested')).toBeVisible();
    await expect(group('Group 3')).toContainText('Not locked');
    const movie = view.locator('[data-parental-item]', { hasText: 'Movie One' });
    await expect(movie).toContainText('Not locked');
    await view.locator('[data-parental-suggest]').click();
    const review = page.locator('.suggestion-review');
    await expect(review.locator('.suggestion-review-row')).toHaveCount(1);
    await page.keyboard.press('Enter');
    await expect(review.locator('.is-accepted')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(group('Group 3')).toContainText('Locked');
  } finally {
    await server.stop();
  }
});

test('a confirmed secondary category guards playback from the primary category', async ({ page }) => {
  const server = new XtreamReferenceServer('full');
  await server.start();
  try {
    await neuterVideo(page);
    await page.addInitScript(url => localStorage.setItem('iptv_playlists', JSON.stringify([{
      id: 'x1', name: 'Account 1', source: 'xtream', url, xtream: { username: 'u1', password: 'p1' },
    }])), server.origin);
    await page.goto('/');
    await liveLoaded(page);
    await createPinFromSettings(page);
    const view = page.locator('#view-parental-controls');
    const group = (name: string) => view.locator('[data-parental-group]', { hasText: name });
    await view.locator('#parental-kind [data-value="vod"]').click();
    await view.locator('[data-parental-suggest]').click();
    await page.locator('.suggestion-review [data-review-all]').click();
    await page.keyboard.press('Escape');
    const movie = view.locator('[data-parental-item]', { hasText: 'Movie One' });
    await expect(group('Group 1')).toContainText('Partly locked');
    await expect(movie).toContainText('Locked');
    await expect(movie.locator('.parental-exception')).toHaveCount(0);
    await expect(view.locator('[data-parental-action="blue"]')).toHaveCount(0);
    await leaveLocked(page);
    await enterTab(page, 'movies');
    const tile = page.locator('#view-movies [data-rail-key="cat:1"] [data-item-id="10"]');
    await expect(tile.locator('.lock-badge.is-locked')).toBeVisible();
    await tile.click();
    await page.locator('#view-movies [data-action="play"]').click();
    await expect(page.locator('.parental-pin-prompt')).toBeVisible();
    await expect(page.locator('#view-player')).toBeHidden();
  } finally {
    await server.stop();
  }
});

test('merges split catalog rows before opening old watchlist and resume entries', async ({ page }) => {
  const shared = { stream_id: 10, name: 'Movie Shared', container_extension: 'mp4' };
  const rows = ['1', '2'].map(category_id => ({ ...shared, category_id }));
  await neuterVideo(page);
  await routeVodCatalog(page, [
    { category_id: '1', category_name: 'Cat A' }, { category_id: '2', category_name: 'Cat B' },
  ], category => rows.filter(row => !category || row.category_id === category));
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  const group = (name: string) => view.locator('[data-parental-group]', { hasText: name });
  await group('Cat B').click();
  await group('Cat B').click();
  await group('Cat A').click();
  await expect(view.locator('[data-parental-item]')).toContainText('Locked');
  await leaveLocked(page);

  // Simulate records saved by an older version, then go straight to Movies.
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('iptv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(['watchlist', 'playback-progress'], 'readwrite');
      const item = { accountId: 'x1', kind: 'vod', itemId: '10', name: 'Movie Shared', poster: '', categoryId: '1' };
      tx.objectStore('watchlist').put({
        key: 'watch:x1|vod|10', scope: 'x1|vod', updatedAt: 1,
        value: { ...item, rating: '', addedAt: 1, containerExtension: 'mp4' },
      });
      tx.objectStore('playback-progress').put({
        key: 'resume:x1|vod|10', updatedAt: 1, value: { ...item, position: 120, duration: 600, updatedAt: 1, ext: 'mp4' },
      });
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
  }));
  await page.reload();
  await enterTab(page, 'movies');
  const movies = page.locator('#view-movies');
  const badge = (rail: string) => movies.locator(`[data-rail-key="${rail}"] [data-item-id="10"] .lock-badge.is-locked`);
  await expect(badge('continue')).toBeVisible();
  await expect(badge('watchlist')).toBeVisible();
  await scrollAndRender(movies.locator('.catalog-rails'), 2000);
  await expect(badge('cat:1')).toBeVisible();
  await expect(badge('cat:2')).toBeVisible();
  await page.locator('#view-movies [data-watchlist-item="10"]').click();
  await page.locator('#view-movies [data-action="play"]').click();
  await expect(page.locator('.parental-pin-prompt')).toBeVisible();
});

test('a saved title missing from the checked catalog still requires a PIN', async ({ page }) => {
  await neuterVideo(page);
  await seedVodAccount(page);
  await page.addInitScript(() => localStorage.setItem('iptv_watchlist', JSON.stringify({
    'x1|vod|99': {
      accountId: 'x1', kind: 'vod', itemId: '99', name: 'Saved Title', poster: '', rating: '',
      categoryId: '1', containerExtension: 'mp4', addedAt: 1,
    },
  })));
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  const group = view.locator('[data-parental-group]', { hasText: 'Cat B' });
  await group.click();
  await group.click();
  await leaveLocked(page);
  await enterTab(page, 'movies');
  const saved = page.locator('#view-movies [data-watchlist-item="99"]');
  await expect(saved.locator('.lock-badge.is-locked')).toBeVisible();
  await saved.click();
  await page.locator('#view-movies [data-action="play"]').click();
  await expect(page.locator('.parental-pin-prompt')).toBeVisible();
});

test('an explicit exception in one category follows the title into another in hide mode', async ({ page }) => {
  const shared = { name: 'Movie Shared', category_id: '1', category_ids: [1, 2], container_extension: 'mp4' };
  await routeVodCatalog(page, [
    { category_id: '1', category_name: 'Cat A' },
    { category_id: '2', category_name: 'Cat B' },
  ], () => [{ ...shared, stream_id: 10 }, { ...shared, name: 'Movie Other', stream_id: 11 }]);
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  const group = view.locator('[data-parental-group]', { hasText: 'Cat B' });
  await group.click();
  await group.click();
  const item = view.locator('[data-parental-item]', { hasText: 'Movie Shared' });
  await expect(item).toContainText('Locked');
  await item.click();
  await expect(item).toContainText('Not locked');
  await chooseOption(page, 'parental-conceal', 'hide-locked');
  await leaveLocked(page);
  await enterTab(page, 'movies');
  const rail = page.locator('#view-movies [data-rail-key="cat:1"]');
  await expect(rail.locator('[data-item-id="10"]')).toBeVisible();
  await expect(rail.locator('[data-item-id="11"]')).toHaveCount(0);
});

test('keeps a catalog category Partly locked after the manager is reopened', async ({ page }) => {
  await neuterVideo(page);
  await routeLiveManifest(page);
  await seedVodAccount(page);
  await page.goto('/');
  await enterTab(page, 'settings');
  const manage = page.locator('#manage-parental-controls');
  const prompt = page.locator('.parental-pin-prompt');
  await manage.click();
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(prompt.locator('h2')).toContainText('Confirm');
  await prompt.locator('.parental-pin-input').fill('1234');

  const view = page.locator('#view-parental-controls');
  const group = (name: string) => view.locator('[data-parental-group]').filter({ hasText: name });
  const openVod = async () => {
    await view.locator('#parental-kind [data-value="vod"]').click();
    await expect(group('Cat B')).toBeVisible();
  };
  await openVod();
  await group('Cat B').click();
  await group('Cat B').click();
  const item = view.locator('[data-parental-item]').filter({ hasText: 'Movie Two' });
  await expect(item).toContainText('Locked');
  await item.click();
  await expect(group('Cat B')).toContainText('Partly locked');

  await leaveLocked(page);
  await manage.click();
  await prompt.locator('.parental-pin-input').fill('1234');
  await openVod();
  // Cat A is current, so only the stored rules can tell that Cat B is Partly locked.
  await expect(group('Cat A')).toHaveClass(/\bactive\b/);
  await expect(group('Cat B')).toContainText('Partly locked');
});

test('the D-pad walks a long list while only nearby rows are mounted', async ({ page }) => {
  const streams = Array.from({ length: 200 }, (_, index) => ({
    stream_id: index + 1, name: `Movie ${index}`, stream_icon: '', container_extension: 'mp4', category_id: '1',
  }));
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, [{ category_id: '1', category_name: 'Cat A' }], () => streams);
  await page.goto('/');
  await createPinFromSettings(page);

  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  const category = view.locator('[data-parental-group]').filter({ hasText: 'Cat A' });
  await category.click();
  const items = view.locator('[data-parental-item]');
  await expect(items.first()).toContainText('Movie 0');
  await page.keyboard.press('ArrowRight');
  await expect(view.locator('[data-parental-item].focused')).toContainText('Movie 0');

  for (let step = 0; step < 40; step++) await page.keyboard.press('ArrowDown');
  const focused = view.locator('[data-parental-item].focused');
  await expect(focused).toHaveAttribute('data-parental-item', '40');
  await expect(focused).toBeInViewport();
  expect(await items.count()).toBeLessThan(60);
  await expect(items.filter({ hasText: /^Movie 0\b/ })).toHaveCount(0);

  await page.keyboard.press('Enter');
  await expect(focused).toContainText('Not locked');
  await expect(view.locator('.parental-column-item .parental-column-note'))
    .toContainText(['Locked', '1 set separately']);

  for (let step = 0; step < 40; step++) await page.keyboard.press('ArrowUp');
  await expect(view.locator('[data-parental-item].focused')).toHaveAttribute('data-parental-item', '0');
  await expect(items.first()).toContainText('Movie 0');
});

for (const key of ['ArrowLeft', 'Enter'] as const) {
  test(`${key} acts from a focused row that a wheel scroll unmounted`, async ({ page }) => {
    const streams = Array.from({ length: 200 }, (_, index) => ({
      stream_id: index + 1, name: `Movie ${index}`, stream_icon: '', container_extension: 'mp4', category_id: '1',
    }));
    await neuterVideo(page);
    await routeLiveManifest(page);
    await routeVodCatalog(page, [{ category_id: '1', category_name: 'Cat A' }], () => streams);
    await page.goto('/');
    await createPinFromSettings(page);

    const view = page.locator('#view-parental-controls');
    await view.locator('#parental-kind [data-value="vod"]').click();
    await view.locator('[data-parental-group]').filter({ hasText: 'Cat A' }).click();
    await expect(view.locator('[data-parental-item]').first()).toContainText('Movie 0');
    await page.mouse.move(0, 0);
    // First key unconceals the clicked group; second Right enters the items column.
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    for (let step = 0; step < 5; step++) await page.keyboard.press('ArrowDown');
    await expect(view.locator('[data-parental-item].focused')).toHaveAttribute('data-parental-item', '5');

    await expect(async () => {
      await view.locator('[data-parental-list="item"]').evaluate(list => { list.scrollTop = 8000; });
      await expect(view.locator('[data-parental-item="5"]')).toHaveCount(0, { timeout: 200 });
    }).toPass();
    await page.keyboard.press(key);
    if (key === 'ArrowLeft') {
      await expect(view.locator('[data-parental-group].focused')).toContainText('Cat A');
    } else {
      await expect(view.locator('[data-parental-item="5"] .parental-exception')).toHaveText('Set separately');
    }
  });
}

test('the D-pad resumes from a row that a wheel scroll unmounted', async ({ page }) => {
  const streams = Array.from({ length: 200 }, (_, index) => ({
    stream_id: index + 1, name: `Movie ${index}`, stream_icon: '', container_extension: 'mp4', category_id: '1',
  }));
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, [{ category_id: '1', category_name: 'Cat A' }], () => streams);
  await page.goto('/');
  await createPinFromSettings(page);

  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  await view.locator('[data-parental-group]').filter({ hasText: 'Cat A' }).click();
  await expect(view.locator('[data-parental-item]').first()).toContainText('Movie 0');
  await page.keyboard.press('ArrowRight');
  for (let step = 0; step < 5; step++) await page.keyboard.press('ArrowDown');
  await expect(view.locator('[data-parental-item].focused')).toHaveAttribute('data-parental-item', '5');

  await expect(async () => {
    await view.locator('[data-parental-list="item"]').evaluate(list => { list.scrollTop = 8000; });
    await expect(view.locator('[data-parental-item="5"]')).toHaveCount(0, { timeout: 200 });
  }).toPass();
  await page.keyboard.press('ArrowDown');
  const focused = view.locator('[data-parental-item].focused');
  await expect(focused).toHaveAttribute('data-parental-item', '6');
  await expect(focused).toBeInViewport();
});

test('a focused row scrolled away and back by the wheel still shows its ring', async ({ page }) => {
  const streams = Array.from({ length: 200 }, (_, index) => ({
    stream_id: index + 1, name: `Movie ${index}`, stream_icon: '', container_extension: 'mp4', category_id: '1',
  }));
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, [{ category_id: '1', category_name: 'Cat A' }], () => streams);
  await page.goto('/');
  await createPinFromSettings(page);

  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  await view.locator('[data-parental-group]').filter({ hasText: 'Cat A' }).click();
  await expect(view.locator('[data-parental-item]').first()).toContainText('Movie 0');
  await page.mouse.move(0, 0);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  for (let step = 0; step < 5; step++) await page.keyboard.press('ArrowDown');
  const row = view.locator('[data-parental-item="5"]');
  await expect(row).toHaveClass(/\bfocused\b/);

  const list = view.locator('[data-parental-list="item"]');
  await expect(async () => {
    await list.evaluate(node => { node.scrollTop = 8000; });
    await expect(row).toHaveCount(0, { timeout: 200 });
  }).toPass();
  await list.evaluate(node => { node.scrollTop = 0; });

  await expect(row).toHaveClass(/\bfocused\b/);
  await expect(view.locator('.focused')).toHaveCount(1);
  await page.keyboard.press('ArrowDown');
  await expect(view.locator('[data-parental-item="6"]')).toHaveClass(/\bfocused\b/);
});

test('a scrolled-away first group still leads Up to Lock suggested', async ({ page }) => {
  const categories = [{ category_id: '1', category_name: 'Adult' }].concat(Array.from(
    { length: 60 }, (_, index) => ({ category_id: String(index + 2), category_name: `Cat ${index + 1}` })));
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, categories, () => []);
  await page.goto('/');
  await createPinFromSettings(page);

  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  await view.locator('[data-parental-group="1"]').click();
  // A resting cursor would hover-focus whatever row scrolls under it.
  await page.mouse.move(0, 0);
  // The pointer left the clicked group, so the first key only shows it.
  await page.keyboard.press('ArrowUp');
  await expect(view.locator('[data-parental-group].focused')).toHaveAttribute('data-parental-group', '1');
  await page.keyboard.press('ArrowUp');
  await expect(view.locator('[data-parental-group].focused')).toHaveAttribute('data-parental-group', '0');

  await expect(async () => {
    await view.locator('[data-parental-list="group"]').evaluate(list => { list.scrollTop = 3000; });
    await expect(view.locator('[data-parental-group="0"]')).toHaveCount(0, { timeout: 200 });
  }).toPass();
  await page.keyboard.press('ArrowUp');
  await expect(view.locator('[data-parental-suggest]')).toHaveClass(/\bfocused\b/);
});

test('Down from a scrolled-away last item leaves the list as it would in view', async ({ page }) => {
  const streams = Array.from({ length: 40 }, (_, index) => ({
    stream_id: index + 1, name: `Movie ${index}`, stream_icon: '', container_extension: 'mp4', category_id: '1',
  }));
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, [{ category_id: '1', category_name: 'Cat A' }], () => streams);
  await page.goto('/');
  await createPinFromSettings(page);

  const view = page.locator('#view-parental-controls');
  const list = view.locator('[data-parental-list="item"]');
  const last = view.locator('[data-parental-item="39"]');
  await view.locator('#parental-kind [data-value="vod"]').click();
  await view.locator('[data-parental-group]').filter({ hasText: 'Cat A' }).click();
  await page.mouse.move(0, 0);
  await expect(view.locator('[data-parental-item]').first()).toContainText('Movie 0');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  for (let step = 0; step < 39; step++) await page.keyboard.press('ArrowDown');
  await expect(last).toHaveClass(/\bfocused\b/);
  const focusedKey = () => page.evaluate(() =>
    document.querySelector('#view-parental-controls .focused')?.getAttribute('data-key') ?? null);

  await page.keyboard.press('ArrowDown');
  const inView = await focusedKey();
  expect(inView).toBe('parental:back');
  await page.keyboard.press('ArrowUp');
  await expect(last).toHaveClass(/\bfocused\b/);

  // The scroll guard reverts a scroll that lands while it holds the D-pad's offset.
  await expect(async () => {
    await list.evaluate(element => { element.scrollTop = 0; });
    await expect(last).toHaveCount(0, { timeout: 200 });
  }).toPass();
  await page.keyboard.press('ArrowDown');
  await expect.poll(focusedKey).toBe(inView);
});

test('an item listed in two categories marks the one it was last loaded in Partly locked', async ({ page }) => {
  const shared = { stream_id: 10, name: 'Movie Shared', stream_icon: '', container_extension: 'mp4', category_id: '1' };
  const byCategory: Record<string, unknown[]> = {
    1: [shared, { ...shared, stream_id: 20, name: 'Movie One' }],
    // Only the shared item, so reassigning it is the sole change to the item map.
    2: [{ ...shared, category_id: '2' }],
  };
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, [
    { category_id: '1', category_name: 'Cat A' },
    { category_id: '2', category_name: 'Cat B' },
  ], category => (category ? byCategory[category] ?? [] : byCategory[1]));
  await page.goto('/');
  await createPinFromSettings(page);

  const view = page.locator('#view-parental-controls');
  const group = (name: string) => view.locator('[data-parental-group]').filter({ hasText: name });
  await view.locator('#parental-kind [data-value="vod"]').click();
  await expect(group('Cat A')).toHaveClass(/\bactive\b/);
  const item = view.locator('[data-parental-item]').filter({ hasText: 'Movie Shared' });
  await expect(item).toContainText('Not locked');
  await item.click();
  await expect(item).toContainText('Locked');
  await expect(group('Cat A')).toContainText('Partly locked');

  await group('Cat B').click();
  await expect(view.locator('.parental-column-item h3')).toHaveText('Cat B');
  await expect(view.locator('[data-parental-item]')).toHaveCount(1);
  await expect(group('Cat B')).toContainText('Partly locked');
  await expect(group('Cat A')).not.toContainText('Partly locked');
});

test('Reset App clears a forgotten PIN', async ({ page }) => {
  await openManagerWithNewPin(page);
  await page.locator('[data-parental-group]').filter({ hasText: 'News' }).click();
  await page.locator('[data-parental-back]').click();
  await expect(page.locator('#manage-parental-controls')).toHaveText('Manage');
  expect(await readUserDataStore(page, 'parental-control')).toHaveLength(1);

  await page.locator('#reset-app').click();
  await page.locator('[data-confirm-action="confirm"]').click();
  await page.waitForEvent('load');

  expect(await readUserDataStore(page, 'parental-control')).toHaveLength(0);
  await enterTab(page, 'settings');
  await expect(page.locator('#manage-parental-controls')).toHaveText('Turn on');
  await expect(page.locator('.parental-entry-title .parental-entry-status')).toHaveText('Off');
});

test('backgrounding closes an open PIN challenge', async ({ page }) => {
  await openManagerWithNewPin(page);
  await page.locator('[data-parental-group]').filter({ hasText: 'News' }).click();
  await leaveLocked(page);
  await enterTab(page, 'live');
  await page.locator('.channel-main .channel-item').first().click();
  const prompt = page.locator('.parental-pin-prompt');
  await expect(prompt).toBeVisible();

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(prompt).toBeHidden();
});

test('backgrounding closes an open Change PIN prompt', async ({ page }) => {
  await openManagerWithNewPin(page);
  await page.locator('[data-parental-tab="options"]').click();
  await page.locator('[data-parental-change-pin]').click();
  const prompt = page.locator('.parental-pin-prompt');
  await expect(prompt).toBeVisible();

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(prompt).toBeHidden();
  await expect(page.locator('#view-settings')).toBeVisible();
});

test('relocking drops hidden channels from open search results', async ({ page }) => {
  await openManagerWithNewPin(page);
  const news = page.locator('[data-parental-group]').filter({ hasText: 'News' });
  await news.click();
  await expect(news).toContainText('Locked');
  await chooseOption(page, 'parental-conceal', 'hide-locked');
  await chooseOption(page, 'parental-duration', '5-minutes');
  await page.locator('[data-parental-back]').click();

  await enterTab(page, 'search');
  await page.locator('.tab-bar-search-input').fill('channel');
  const rows = page.locator('#view-search .search-channel-tile');
  await expect(rows.filter({ hasText: 'Channel One' })).toHaveCount(1);
  await expect(rows.filter({ hasText: 'Channel Two' })).toHaveCount(1);

  await page.locator('[data-lock-now]').click();
  await expect(rows.filter({ hasText: 'Channel One' })).toHaveCount(0);
  await expect(rows.filter({ hasText: 'Channel Two' })).toHaveCount(1);
});

test('relocking while recent searches are open keeps movies in the next search', async ({ page }) => {
  await seedVodAccount(page);
  await page.addInitScript(() => {
    localStorage.setItem('iptv_search_history', JSON.stringify(['Movie']));
  });
  await page.goto('/');
  await createPinFromSettings(page);
  await chooseOption(page, 'parental-conceal', 'hide-locked');
  await chooseOption(page, 'parental-duration', '5-minutes');
  await page.locator('[data-parental-back]').click();

  await enterTab(page, 'live');
  await enterTab(page, 'search');
  await liveLoaded(page);
  const tile = page.locator('.search-history-dropdown .search-history-tile');
  await expect(tile).toHaveText(['Movie']);
  await page.locator('.tab-bar [data-lock-now]').click();
  await expect(page.locator('.tab-bar [data-lock-now]')).toHaveCount(0);

  // The Lock button left, shifting the box; the panel still hangs under it.
  const panel = page.locator('.search-history-panel');
  await expect(panel).toBeVisible();
  await expect.poll(async () => {
    const [box, hung] = await Promise.all([
      page.locator('.tab-bar-search-input').boundingBox(), panel.boundingBox(),
    ]);
    return Math.abs(box!.x + box!.width - (hung!.x + hung!.width));
  }).toBeLessThanOrEqual(1);
  // The click took focus from the box; the remote gets it back, and its
  // first press never lands on the clear button.
  await expect(page.locator('.tab-bar-search-input')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(tile.first()).toHaveClass(/focused/);
  await expect(page.locator('[data-history-clear]')).not.toHaveClass(/focused/);

  await page.locator('.tab-bar-search-input').fill('Movie');
  await expect(page.locator('#view-search .catalog-tile[data-stream-id="20"]')).toContainText('Movie Two');
});

test('a search that opened locked content stays out of recent searches', async ({ page }) => {
  await seedVodAccount(page);
  await page.goto('/');
  await createPinFromSettings(page);
  await page.locator('#parental-kind [data-value="vod"]').click();
  const catB = page.locator('[data-parental-group]').filter({ hasText: 'Cat B' });
  await catB.click();
  await catB.click();
  await expect(catB.locator('.lock-badge')).toHaveClass(/is-locked/);
  await chooseOption(page, 'parental-conceal', 'hide-locked');
  await chooseOption(page, 'parental-duration', '5-minutes');
  await page.locator('[data-parental-back]').click();

  // The unlock session shows the locked movie; opening it records nothing.
  await enterTab(page, 'live');
  await enterTab(page, 'search');
  const input = page.locator('.tab-bar-search-input');
  await input.fill('Two');
  const locked = page.locator('#view-search .catalog-tile[data-stream-id="20"]');
  await expect(locked).toContainText('Movie Two');
  await locked.click();
  await expect(page.locator('#view-movies')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('iptv_search_history'))).toBeNull();

  await page.keyboard.press('Escape');
  await expect(page.locator('#view-search')).toBeVisible();
  await input.fill('One');
  const open = page.locator('#view-search .catalog-tile[data-stream-id="10"]');
  await expect(open).toContainText('Movie One');
  await open.click();
  await expect(page.locator('#view-movies')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('iptv_search_history'))).toBe('["One"]');
});

test('channel editing and Reset Customization ask for the PIN while live locks apply', async ({ page }) => {
  await openManagerWithNewPin(page);
  await page.locator('[data-parental-group]').filter({ hasText: 'News' }).click();
  await leaveLocked(page);
  const prompt = page.locator('.parental-pin-prompt');

  await enterTab(page, 'live');
  await page.locator('[data-edit-channels]').click();
  await expect(prompt).toBeVisible();
  await expect(prompt.locator('h2')).toContainText('Edit Channel List');
  await expect(page.locator('.channel-view.editing')).toHaveCount(0);
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(page.locator('.channel-view.editing .edit-hints')).toBeVisible();
  await page.keyboard.press('Escape');

  await enterTab(page, 'settings');
  await page.locator('#reset-customization').click();
  await expect(prompt).toBeVisible();
  await expect(prompt.locator('h2')).toContainText('Reset Customization');
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(page.locator('[data-confirm-action="confirm"]')).toBeVisible();
});

test('lists copies that differ only by a token as one channel row', async ({ page }) => {
  await neuterVideo(page);
  await routePlaylist(page, [
    '#EXTM3U',
    '#EXTINF:-1 group-title="Kids",Channel One',
    'http://streams.example.com/one.m3u8?token=t1',
    '#EXTINF:-1 group-title="Kids",Channel One',
    'http://streams.example.com/one.m3u8?token=t2',
    '#EXTINF:-1 group-title="Kids",Channel Two',
    'http://streams.example.com/two.m3u8',
  ].join('\n'));
  await routeLiveManifest(page);
  await seedPlaylist(page);
  await page.goto('/');
  await enterTab(page, 'settings');
  await page.locator('#manage-parental-controls').click();
  const prompt = page.locator('.parental-pin-prompt');
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(prompt.locator('h2')).toContainText('Confirm');
  await prompt.locator('.parental-pin-input').fill('1234');

  const view = page.locator('#view-parental-controls');
  const kids = view.locator('[data-parental-group]').filter({ hasText: 'Kids' });
  await kids.click();
  const items = view.locator('.parental-column-item [data-parental-item]');
  await expect(items.filter({ hasText: 'Channel Two' })).toHaveCount(1);
  await expect(items.filter({ hasText: 'Channel One' })).toHaveCount(1);
  const keys = await view.locator('.parental-column-item [data-key]')
    .evaluateAll(rows => rows.map(row => row.getAttribute('data-key')));
  expect(new Set(keys).size).toBe(keys.length);
});

test('shows a merged channel locked by its group in another playlist', async ({ page }) => {
  await neuterVideo(page);
  await routePlaylist(page);
  await routeLiveManifest(page);
  await page.addInitScript(() => {
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'p1', name: 'Alpha', url: 'http://host.example.com/a/playlist.m3u' },
      { id: 'p2', name: 'Bravo', url: 'http://host.example.com/b/playlist.m3u' },
    ]));
  });
  await page.goto('/');
  await enterTab(page, 'settings');
  await page.locator('#manage-parental-controls').click();
  const prompt = page.locator('.parental-pin-prompt');
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(prompt.locator('h2')).toContainText('Confirm');
  await prompt.locator('.parental-pin-input').fill('1234');

  const view = page.locator('#view-parental-controls');
  const playlists = view.locator('.parental-column-source [data-parental-source]');
  const news = view.locator('[data-parental-group]').filter({ hasText: 'News' });
  const item = view.locator('.parental-column-item [data-parental-item]')
    .filter({ hasText: 'Channel One' });
  await playlists.filter({ hasText: 'Bravo' }).click();
  await news.click();
  await expect(news.locator('.lock-badge')).toHaveClass(/is-locked/);

  await playlists.filter({ hasText: 'Alpha' }).click();
  await expect(news.locator('.lock-badge')).not.toHaveClass(/is-locked/);
  await expect(item).toContainText('Locked');
  await expect(item).not.toContainText('Not locked');

  // Unlocking it here records an exception that also overrides the other playlist's lock.
  await item.click();
  await expect(item).toContainText('Not locked');
});

function remoteKey(page: Page, keyCode: number): Promise<void> {
  return page.evaluate(
    (k) => { document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: k, bubbles: true })); },
    keyCode,
  );
}

test('the Red and Blue keys act inside the manager instead of leaving it', async ({ page }) => {
  await openManagerWithNewPin(page);
  const view = page.locator('#view-parental-controls');
  await remoteKey(page, 403);
  for (const name of ['News', 'Movies']) {
    await expect(view.locator('[data-parental-group]').filter({ hasText: name })
      .locator('.lock-badge')).toHaveClass(/is-locked/);
  }
  await remoteKey(page, 406);
  await expect(view).toBeVisible();
  await expect(page.locator('#view-epg')).toBeHidden();
});

test('backgrounding closes the manager and restores concealment', async ({ page }) => {
  await openManagerWithNewPin(page);
  await page.locator('[data-parental-group]').filter({ hasText: 'News' }).click();
  await chooseOption(page, 'parental-conceal', 'hide-locked');
  await chooseOption(page, 'parental-duration', '5-minutes');

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.locator('#view-parental-controls')).toBeHidden();
  await expect(page.locator('#view-settings')).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });

  await enterTab(page, 'live');
  await expect(page.locator('.channel-main .channel-item').filter({ hasText: 'Channel Two' }))
    .toHaveCount(1);
  await expect(page.locator('.channel-main .channel-item').filter({ hasText: 'Channel One' }))
    .toHaveCount(0);

  await enterTab(page, 'settings');
  await page.locator('#manage-parental-controls').click();
  await expect(page.locator('.parental-pin-prompt')).toBeVisible();
});

test('Up in the PIN field does not enter a digit', async ({ page }) => {
  await openManagerWithNewPin(page);
  await page.locator('[data-parental-back]').click();
  await page.locator('#manage-parental-controls').click();
  const prompt = page.locator('.parental-pin-prompt');
  const input = prompt.locator('.parental-pin-input');
  await expect(input).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(input).toHaveValue('');
  await expect(prompt.locator('.parental-pin-slots .filled')).toHaveCount(0);
});

// Hover a row, then let the pointer leave it: the highlight hides but focus stays.
async function hoverThenLeave(el: import('@playwright/test').Locator): Promise<void> {
  await el.evaluate((node) => {
    node.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    node.dispatchEvent(new CustomEvent('nav:unhover', { bubbles: true }));
  });
}

test('a re-render keeps a pointer-hidden highlight hidden until the next key shows it', async ({ page }) => {
  const streams = Array.from({ length: 200 }, (_, index) => ({
    stream_id: index + 1, name: `Movie ${index}`, stream_icon: '', container_extension: 'mp4', category_id: '1',
  }));
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, [{ category_id: '1', category_name: 'Cat A' }], () => streams);
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  await view.locator('[data-parental-group]').filter({ hasText: 'Cat A' }).click();
  const item = (index: number) => view.locator(`[data-parental-item="${String(index)}"]`);
  await expect(item(2)).toContainText('Movie 2');
  // Park the real cursor the clicks left over the lists, or it hovers a row.
  await page.mouse.move(0, 0);

  await hoverThenLeave(item(2));
  // A small scroll re-renders the virtual list with the row still mounted.
  await scrollAndRender(view.locator('[data-parental-list="item"]'), 20);
  await expect(view.locator('.focused')).toHaveCount(0);

  await page.keyboard.press('ArrowDown');
  await expect(item(2)).toHaveClass(/\bfocused\b/);
  await page.keyboard.press('ArrowDown');
  await expect(item(3)).toHaveClass(/\bfocused\b/);
});

test('the remove-all prompt owns the remote ring, not the manager behind it', async ({ page }) => {
  await openManagerWithNewPin(page);
  await page.locator('[data-parental-tab="options"]').click();
  await page.locator('[data-parental-remove-all]').click();
  const confirm = page.locator('.confirmation-prompt');
  await expect(confirm).toBeVisible();

  await page.keyboard.press('ArrowRight');
  await expect(confirm.locator('[data-confirm-action="cancel"]')).toHaveClass(/\bfocused\b/);
  await expect(page.locator('#view-parental-controls .focused')).toHaveCount(0);
  await page.keyboard.press('ArrowLeft');
  await expect(confirm.locator('[data-confirm-action="confirm"]')).toHaveClass(/\bfocused\b/);
  await expect(page.locator('#view-parental-controls .focused')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  await expect(page.locator('[data-parental-remove-all]')).toHaveClass(/\bfocused\b/);
  await expect(page.locator('.focused:visible')).toHaveCount(1);
});

test('Unlock in the bar brings hidden channels back on the same screen', async ({ page }) => {
  await openManagerWithNewPin(page);
  const news = page.locator('#view-parental-controls [data-parental-group]').filter({ hasText: 'News' });
  await news.click();
  await expect(news).toContainText('Locked');
  await chooseOption(page, 'parental-conceal', 'hide-locked');
  await leaveLocked(page);
  await enterTab(page, 'live');
  const group = page.locator('#view-channels .group-item').filter({ hasText: 'News' });
  const unlock = page.locator('.tab-bar [data-unlock]');
  const lockNow = page.locator('.tab-bar [data-lock-now]');
  await expect(group).toHaveCount(0);
  await expect(unlock).toHaveText('Unlock');

  // Offered from the start after a restart, too.
  await page.reload();
  await liveLoaded(page);
  await expect(unlock).toBeVisible();
  await expect(group).toHaveCount(0);

  // After a pointer tab click the first key only shows the content's ring.
  await enterTab(page, 'live');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('#view-channels .focused')).toHaveCount(1);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowLeft');
  await expect(unlock).toHaveClass(/\bfocused\b/);
  await page.keyboard.press('Enter');
  const prompt = page.locator('.parental-pin-prompt');
  await expect(prompt.locator('h2')).toHaveText('Enter PIN to show locked content');
  await prompt.locator('.parental-pin-input').fill('9999');
  await expect(prompt.locator('.parental-pin-error')).toHaveText('Incorrect PIN. Try again.');
  await expect(group).toHaveCount(0);
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(prompt).toBeHidden();
  await expect(group).toBeVisible();
  await expect(page.locator('#view-channels')).toBeVisible();
  await expect(unlock).toHaveCount(0);

  // OK pressed out of habit after the last digit keeps the content unlocked.
  await page.keyboard.press('Enter');
  await expect(lockNow).toBeVisible();
  await expect(group).toBeVisible();

  await lockNow.click();
  await expect(group).toHaveCount(0);
  await unlock.click();
  await expect(prompt).toBeVisible();
  await prompt.locator('[data-pin-action="cancel"]').click();
  await expect(prompt).toBeHidden();
  await expect(group).toHaveCount(0);
});

test('Unlock over an open search box refreshes its results and gives the keys back', async ({ page }) => {
  await openManagerWithNewPin(page);
  const news = page.locator('#view-parental-controls [data-parental-group]').filter({ hasText: 'News' });
  await news.click();
  await expect(news).toContainText('Locked');
  await chooseOption(page, 'parental-conceal', 'hide-locked');
  await leaveLocked(page);
  await enterTab(page, 'search');
  const input = page.locator('.tab-bar-search-input');
  await input.fill('channel');
  const rows = page.locator('#view-search .search-channel-tile');
  await expect(rows.filter({ hasText: 'Channel Two' })).toHaveCount(1);
  await expect(rows.filter({ hasText: 'Channel One' })).toHaveCount(0);

  await page.locator('.tab-bar [data-unlock]').click();
  await page.locator('.parental-pin-input').fill('1234');
  await expect(rows.filter({ hasText: 'Channel One' })).toHaveCount(1);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('channel');
});

// Movies with Cat B locked and hidden; Cat A and its title stay in sight.
async function openMoviesWithHiddenCategory(page: Page): Promise<void> {
  await neuterVideo(page);
  await routeVodCatalog(page, [
    { category_id: '1', category_name: 'Cat A' },
    { category_id: '2', category_name: 'Cat B' },
  ], category => [
    { name: 'Movie One', category_id: '1', container_extension: 'mp4', stream_id: 10 },
    { name: 'Movie Two', category_id: '2', container_extension: 'mp4', stream_id: 20 },
    { name: 'Movie Three', category_id: '1', container_extension: 'mp4', stream_id: 30 },
  ].filter(movie => !category || movie.category_id === category));
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  const group = view.locator('[data-parental-group]', { hasText: 'Cat B' });
  await group.click();
  await group.click();
  await expect(group).toContainText('Locked');
  await chooseOption(page, 'parental-conceal', 'hide-locked');
  await leaveLocked(page);
  await enterTab(page, 'movies');
  await expect(page.locator('#view-movies [data-rail-key="cat:1"] [data-item-id="10"]')).toBeVisible();
  await expect(page.locator('#view-movies [data-rail-key="cat:2"]')).toHaveCount(0);
}

async function unlockFromBar(page: Page): Promise<void> {
  await page.locator('.tab-bar [data-unlock]').click();
  await page.locator('.parental-pin-input').fill('1234');
  await expect(page.locator('.tab-bar [data-lock-now]')).toBeVisible();
}

test('Unlock keeps an open movie, and Back shows the category it brought back', async ({ page }) => {
  await openMoviesWithHiddenCategory(page);
  await page.locator('#view-movies [data-rail-key="cat:1"] [data-item-id="10"]').click();
  const detail = page.locator('#view-movies .catalog-layer-detail');
  await expect(detail).toContainText('Movie One');
  await unlockFromBar(page);
  await expect(detail).toBeVisible();
  await expect(detail).toContainText('Movie One');
  await remoteKey(page, 461);
  await expect(page.locator('#view-movies [data-rail-key="cat:2"] [data-item-id="20"]')).toBeVisible();
});

test('Unlock keeps an open category and adds the hidden one beside it', async ({ page }) => {
  await openMoviesWithHiddenCategory(page);
  await page.locator('#view-movies [data-all-categories]').click();
  const grid = page.locator('#view-movies .catalog-layer-grid');
  await expect(grid.locator('[data-item-id="10"]')).toBeVisible();
  await expect(grid.locator('[data-sidebar-key="side:c:2"]')).toHaveCount(0);
  await unlockFromBar(page);
  await expect(grid.locator('[data-sidebar-key="side:c:2"]')).toBeVisible();
  await expect(grid.locator('[data-item-id="10"]')).toBeVisible();

  // Locking again never leaves the category listed.
  await page.locator('.tab-bar [data-lock-now]').click();
  await expect(page.locator('#view-movies [data-rail-key="cat:1"]')).toBeVisible();
  await expect(page.locator('#view-movies [data-category-id="2"], #view-movies [data-sidebar-key="side:c:2"]')).toHaveCount(0);
});

test('Movies under Search follows an unlock and a relock once Search closes', async ({ page }) => {
  await openMoviesWithHiddenCategory(page);
  const hidden = page.locator('#view-movies [data-rail-key="cat:2"] [data-item-id="20"]');
  const shown = page.locator('#view-movies [data-rail-key="cat:1"] [data-item-id="10"]');
  const magnifier = page.locator('.tab-bar-item[data-section="search"]');
  const input = page.locator('.tab-bar-search-input');
  await enterTab(page, 'search');
  await input.fill('Movie');
  await expect(page.locator('#view-search')).toBeVisible();
  await unlockFromBar(page);
  await magnifier.click();
  await expect(shown).toBeVisible();
  await expect(hidden).toBeVisible();

  await enterTab(page, 'search');
  await input.fill('Movie');
  await expect(page.locator('#view-search')).toBeVisible();
  await page.locator('.tab-bar [data-lock-now]').click();
  await magnifier.click();
  await expect(shown).toBeVisible();
  await expect(hidden).toHaveCount(0);
});

test('Movies under Search hides locked titles after a relock over a series result', async ({ page }) => {
  await openMoviesWithHiddenCategory(page);
  await page.route(/player_api\.php.*action=get_series/, route => {
    const url = route.request().url();
    const body = url.includes('get_series_categories') ? [{ category_id: '5', category_name: 'Cat S' }]
      : url.includes('get_series_info') ? { info: {}, episodes: {} }
        : [{ series_id: 50, name: 'Movie Series', category_id: '5' }];
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await unlockFromBar(page);
  await expect(page.locator('#view-movies [data-rail-key="cat:2"] [data-item-id="20"]')).toBeVisible();

  await enterTab(page, 'search');
  await page.locator('.tab-bar-search-input').fill('Movie');
  const results = page.locator('#view-search .catalog-tile');
  await results.filter({ hasText: 'Movie One' }).click();
  await expect(page.locator('#view-movies .catalog-layer-detail')).toContainText('Movie One');
  await remoteKey(page, 461);
  await results.filter({ hasText: 'Movie Series' }).click();
  await expect(page.locator('#view-series .catalog-layer-detail')).toContainText('Movie Series');
  await page.locator('.tab-bar [data-lock-now]').click();
  await expect(page.locator('.tab-bar [data-unlock]')).toBeVisible();
  await page.locator('.tab-bar-item[data-section="search"]').click();
  await expect(page.locator('#view-movies [data-rail-key="cat:1"] [data-item-id="10"]')).toBeVisible();
  await expect(page.locator('#view-movies')).not.toContainText('Cat B');
});

test('Unlock clicked over the account menu brings recent searches back', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('iptv_search_history', JSON.stringify(['Movie']));
  });
  await openMoviesWithHiddenCategory(page);
  await enterTab(page, 'search');
  const panel = page.locator('.search-history-panel');
  await expect(panel).toBeVisible();
  await page.locator('.account-avatar').click();
  await expect(page.locator('.account-menu')).toBeVisible();
  await expect(panel).toBeHidden();
  await page.locator('.tab-bar [data-unlock]').click();
  await page.locator('[data-pin-action="cancel"]').click();
  await expect(page.locator('.parental-pin-prompt')).toBeHidden();
  await expect(panel).toBeVisible();
  await expect(page.locator('.tab-bar-search-input')).toBeFocused();
});

test('Lock now under Search hides Live channels once Search closes', async ({ page }) => {
  await openManagerWithNewPin(page);
  const news = page.locator('#view-parental-controls [data-parental-group]').filter({ hasText: 'News' });
  await news.click();
  await expect(news).toContainText('Locked');
  await chooseOption(page, 'parental-conceal', 'hide-locked');
  await page.locator('[data-parental-back]').click();
  await enterTab(page, 'live');
  const live = page.locator('#view-channels');
  await expect(live.locator('.group-item').filter({ hasText: 'News' })).toBeVisible();

  await enterTab(page, 'search');
  await page.locator('.tab-bar-search-input').fill('channel');
  await expect(page.locator('#view-search')).toBeVisible();
  await page.locator('.tab-bar [data-lock-now]').click();
  await page.locator('.tab-bar-item[data-section="search"]').click();
  await expect(live).toBeVisible();
  await expect(live.locator('.group-item').filter({ hasText: 'Movies' })).toBeVisible();
  await expect(live.locator('.group-item').filter({ hasText: 'News' })).toHaveCount(0);
  await expect(live.locator('.channel-item').filter({ hasText: 'Channel One' })).toHaveCount(0);
});

// Unlocks with a clock the test moves, so the session can expire on cue.
async function unlockOnClock(page: Page): Promise<void> {
  await page.clock.install();
  await unlockFromBar(page);
  await expect(page.locator('#view-movies [data-rail-key="cat:2"] [data-item-id="20"]')).toBeVisible();
}

async function playUntilExpiry(page: Page, category: string, item: string): Promise<void> {
  await page.locator(`#view-movies [data-rail-key="cat:${category}"] [data-item-id="${item}"]`).click();
  await page.locator('#view-movies [data-action="play"]').click();
  await expect(page.locator('#view-player')).toBeVisible();
  await page.clock.fastForward(5 * 60 * 1000 + 1);
  await dismissPlayerOsd(page);
  await remoteKey(page, 461);
  await expect(page.locator('#view-movies')).toBeVisible();
}

test('a locked movie is gone after playback once the unlock session expired', async ({ page }) => {
  await openMoviesWithHiddenCategory(page);
  await unlockOnClock(page);
  await playUntilExpiry(page, '2', '20');
  await expect(page.locator('#view-movies [data-rail-key="cat:1"] [data-item-id="10"]')).toBeVisible();
  await expect(page.locator('#view-movies')).not.toContainText('Movie Two');
  await expect(page.locator('#view-movies')).not.toContainText('Cat B');
});

test('an unlocked movie keeps its detail after the session expired, over a list without the locked one', async ({ page }) => {
  await openMoviesWithHiddenCategory(page);
  await unlockOnClock(page);
  await playUntilExpiry(page, '1', '10');
  await expect(page.locator('#view-movies .catalog-layer-detail')).toContainText('Movie One');
  await remoteKey(page, 461);
  await expect(page.locator('#view-movies [data-rail-key="cat:1"] [data-item-id="10"]')).toBeVisible();
  await expect(page.locator('#view-movies')).not.toContainText('Cat B');
});

// Movie One plays from the Watchlist, unlocked, with Movie Two offered next.
async function playToLockedUpNext(page: Page, queueThree: boolean): Promise<void> {
  await page.addInitScript(three => {
    localStorage.setItem('iptv_up_next_timing', JSON.stringify('180'));
    const entry = (itemId: string, name: string, categoryId: string, addedAt: number) =>
      ({ accountId: 'x1', kind: 'vod', itemId, name, poster: '', rating: '', categoryId, ext: 'mp4', addedAt });
    localStorage.setItem('iptv_watchlist', JSON.stringify({
      'x1|vod|10': entry('10', 'Movie One', '1', 2000),
      'x1|vod|20': entry('20', 'Movie Two', '2', 1000),
      ...(three ? { 'x1|vod|30': entry('30', 'Movie Three', '1', 500) } : {}),
    }));
  }, queueThree);
  await openMoviesWithHiddenCategory(page);
  await page.clock.install();
  await unlockFromBar(page);
  await expect(page.locator('#view-movies [data-watchlist-item="20"]')).toBeVisible();
  await page.locator('#view-movies [data-watchlist-item="10"]').click();
  await page.locator('#view-movies [data-action="play"]').click();
  await expect(page.locator('#view-player')).toBeVisible();
  await dismissPlayerOsd(page);
  await page.locator('#video-player').evaluate(el => {
    Object.defineProperty(el, 'duration', { configurable: true, value: 5400 });
    Object.defineProperty(el, 'currentTime', { configurable: true, value: 5230 });
    el.dispatchEvent(new Event('timeupdate'));
  });
  await expect(page.locator('.up-next-prompt')).toContainText('Movie Two');
}

test('Up next changes to an allowed movie on expiry and keeps Cancel selected', async ({ page }) => {
  await playToLockedUpNext(page, true);
  const prompt = page.locator('.up-next-prompt');
  const cancel = prompt.locator('[data-next-cancel]');
  await page.keyboard.press('ArrowRight');
  await expect(cancel).toHaveClass(/\bfocused\b/);
  await page.clock.fastForward(5 * 60 * 1000 + 1);
  await expect(prompt).toContainText('Movie Three');
  await expect(prompt).not.toContainText('Movie Two');
  await expect(cancel).toHaveClass(/\bfocused\b/);
  await page.keyboard.press('Enter');
  await expect(prompt).toHaveCount(0);
  await expect(page.locator('#view-player')).toBeVisible();
  await expect(page.locator('#player-osd')).not.toContainText('Movie Three');
});

test('Up next drops a locked Watchlist movie once the session expired', async ({ page }) => {
  await playToLockedUpNext(page, false);
  const prompt = page.locator('.up-next-prompt');
  // Nothing plays on, so only the expiry itself can take the prompt down.
  await page.clock.fastForward(5 * 60 * 1000 + 1);
  await expect(prompt).toHaveCount(0);
  await page.locator('#video-player').evaluate(el => el.dispatchEvent(new Event('ended')));
  await expect(page.locator('#view-movies')).toBeVisible();
  await expect(page.locator('#view-movies .catalog-layer-detail')).toContainText('Movie One');
  await expect(page.locator('#view-player')).toBeHidden();
  await expect(page.locator('body')).not.toContainText('Movie Two');
});

test('Movies reached from Search by its tab still has a list after the session expired', async ({ page }) => {
  await openMoviesWithHiddenCategory(page);
  await enterTab(page, 'search');
  await page.locator('.tab-bar-search-input').fill('Movie');
  await expect(page.locator('#view-search')).toBeVisible();
  await page.locator('.tab-bar-item[data-section="movies"]').click();
  await unlockOnClock(page);
  await playUntilExpiry(page, '1', '10');
  await expect(page.locator('#view-movies .catalog-layer-detail')).toContainText('Movie One');
  await remoteKey(page, 461);
  await expect(page.locator('#view-movies [data-rail-key="cat:1"] [data-item-id="10"]')).toBeVisible();
});

test('Lock now from the bar resumes Live on a row still shown', async ({ page }) => {
  await openManagerWithNewPin(page);
  const view = page.locator('#view-parental-controls');
  const news = view.locator('[data-parental-group]').filter({ hasText: 'News' });
  await news.click();
  await expect(news).toContainText('Locked');
  await chooseOption(page, 'parental-conceal', 'hide-locked');
  await chooseOption(page, 'parental-duration', 'until-backgrounded');
  await page.locator('[data-parental-back]').click();

  await enterTab(page, 'live');
  const rows = page.locator('#view-channels .channel-main .channel-item');
  const one = rows.filter({ hasText: 'Channel One' });
  await expect(one).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(rows.first()).toHaveClass(/\bfocused\b/);
  await expect(rows.first()).toHaveText(/Channel One/);

  // Up onto the bar, Left onto Lock now, and lock with OK.
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowLeft');
  const lockNow = page.locator('.tab-bar [data-lock-now]');
  await expect(lockNow).toHaveClass(/\bfocused\b/);
  await page.keyboard.press('Enter');
  await expect(lockNow).toHaveCount(0);
  await expect(one).toHaveCount(0);

  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.tab-bar .focused')).toHaveCount(0);
  await expect(page.locator('#view-channels .focused')).toHaveCount(1);
  await expect(page.locator('#view-channels .focused')).toBeInViewport();
});

test('the pointer on the account menu keeps one ring, and Back returns to the avatar', async ({ page }) => {
  await seedVodAccount(page);
  await page.route('**/list.m3u', route => route.fulfill({
    status: 200,
    contentType: 'application/x-mpegurl',
    body: '#EXTM3U\n#EXTINF:-1 group-title="L Group",L One\nhttp://streams.example.com/l.m3u8\n',
  }));
  await page.addInitScript(() => {
    const playlists = JSON.parse(localStorage.getItem('iptv_playlists') ?? '[]');
    // Only the selected account shows, so the playlist column needs an M3U.
    playlists.unshift({ id: 'm1', name: 'List', url: 'http://host.example.com/list.m3u', source: 'url' });
    playlists.push({ id: 'x2', name: 'Y Account', url: 'http://host.example.com:8080',
      source: 'xtream', xtream: { username: 'v', password: 'q' } });
    localStorage.setItem('iptv_playlists', JSON.stringify(playlists));
  });
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  const playlist = view.locator('.parental-column-source [data-parental-source]').first();
  await expect(playlist).toBeVisible();
  const hover = async (target: typeof playlist) => {
    const box = (await target.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2 + 2, box.y + box.height / 2);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  };

  await view.locator('.account-avatar').click();
  await expect(view.locator('.account-menu')).toBeVisible();
  // The pointer crosses the list on its way back to the menu, which keeps
  // the hover outside it dark.
  await hover(playlist);
  await expect(playlist).not.toHaveClass(/\bfocused\b/);
  const bravo = view.locator('.account-menu-item[data-account-id="x2"]');
  await hover(bravo);
  await expect(bravo).toHaveClass(/\bfocused\b/);
  await expect(playlist).not.toHaveClass(/\bfocused\b/);
  await page.keyboard.press('ArrowUp');
  await expect(view.locator('.account-menu-item[data-account-id="x1"]')).toHaveClass(/\bfocused\b/);
  await expect(view.locator('.focused:not(.parental-account-slot)')).toHaveCount(1);

  await page.keyboard.press('Escape');
  await expect(view.locator('.account-menu')).toHaveCount(0);
  await expect(view).toBeVisible();
  await expect(view.locator('.account-avatar')).toHaveClass(/\bfocused\b/);
  await expect(view.locator('.focused:not(.parental-account-slot)')).toHaveCount(1);
});

// Find with AI always asks first, showing the request estimate.
async function findWithAi(page: Page): Promise<void> {
  await page.locator('#view-parental-controls [data-parental-ai]').click();
  const prompt = page.locator('.confirmation-prompt');
  await expect(prompt).toContainText('request');
  await prompt.locator('[data-confirm-action="confirm"]').click();
}

// Flags by the item names it is sent: "Bravo" adult and sure, "Charlie" mature and unsure.
function flagByName(user: string): unknown {
  const { items } = JSON.parse(user) as { items: Array<{ i: number; name: string }> };
  return {
    flagged: items.flatMap(item => item.name.includes('Bravo') ? [{ i: item.i, verdict: 'adult', confidence: 'high' }]
      : item.name.includes('Charlie') ? [{ i: item.i, verdict: 'mature', confidence: 'low' }] : []),
  };
}

// The next request to the fake AI server.
function nextAiRequest(page: Page): Promise<Request> {
  return page.waitForRequest(request => request.url() === 'http://ai.test/v1/chat/completions'
    && request.method() === 'POST');
}

// Returns once a released reply has reached the page and the tasks it queued
// have run, or once the page has dropped the request, so no reply can arrive.
async function afterReply(page: Page, request: Request): Promise<void> {
  const response = await request.response();
  if (response) await response.finished();
  await afterQueuedTasks(page);
}

const AI_CATEGORIES = [
  { category_id: '1', category_name: 'Adult' },
  { category_id: '2', category_name: 'Cat Bravo' },
  { category_id: '3', category_name: 'Cat Charlie' },
  { category_id: '4', category_name: 'Cat Delta' },
];

async function openVodRules(page: Page): Promise<void> {
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, AI_CATEGORIES, () => []);
  await page.goto('/');
  await createPinFromSettings(page);
  await page.locator('#view-parental-controls #parental-kind [data-value="vod"]').click();
  await expect(page.locator('#view-parental-controls [data-parental-group]')).toHaveCount(4);
}

test('Find with AI suggests groups to review, and locks only what the parent picks', async ({ page }) => {
  const ai = await routeFakeAi(page, flagByName);
  await openVodRules(page);
  const view = page.locator('#view-parental-controls');
  await expect(view.locator('[data-parental-suggest]')).toContainText('(1)');
  await expect(view.locator('[data-parental-ai] .ai-icon svg')).toHaveCount(1);
  await findWithAi(page);

  const review = page.locator('.suggestion-review');
  await expect(review).toBeVisible();
  await expect(review.locator('.suggestion-review-row')).toHaveCount(3);
  // Rule matches are suggested already, so only the other names are sent.
  expect(ai.sent).toHaveLength(1);
  expect(JSON.parse(ai.sent[0]).items.map((item: { name: string }) => item.name))
    .toEqual(['Cat Bravo', 'Cat Charlie', 'Cat Delta']);
  await expect(review.locator('.suggestion-review-notice')).toBeVisible();
  await expect(review.locator('.focused')).toHaveCount(1);
  // Built-in matches first, then the AI's, each under its caption, in list order.
  const lines = await review.locator('.suggestion-review-caption, .suggestion-review-name').evaluateAll(els => els
    .sort((x, y) => parseFloat((x.closest('[style]') as HTMLElement).style.top)
      - parseFloat((y.closest('[style]') as HTMLElement).style.top))
    .map(el => el.textContent!.trim()));
  expect(lines).toEqual(['Built-in suggestions', 'Adult', 'AI suggestions', 'Cat Bravo', 'Cat Charlie']);
  await expect(review.locator('.suggestion-review-caption', { hasText: 'AI suggestions' }).locator('.ai-icon svg'))
    .toHaveCount(1);
  await expect(review.locator('.suggestion-review-caption', { hasText: 'Built-in' }).locator('.ai-icon')).toHaveCount(0);
  // The section says who found it; a row keeps what was found and how sure.
  await expect(review.locator('.suggestion-review-row', { hasText: 'Cat Bravo' }).locator('em'))
    .toHaveText(['Adult', 'Likely']);
  await expect(review.locator('.suggestion-review-row', { hasText: 'Cat Charlie' }).locator('em'))
    .toHaveText(['Mature', 'Possible']);
  // A likely AI pick wears the EPG picker's AI-suggestion badge look.
  const badge = await review.locator('em.is-accent').evaluate(el => {
    const style = getComputedStyle(el);
    return [style.color, style.borderTopColor, style.borderTopLeftRadius, style.fontSize];
  });
  const accent = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--accent)';
    document.body.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  expect(badge).toEqual([accent, accent, '4px', '14px']);

  // High confidence: the rule match and Bravo, not the unsure Charlie.
  await review.locator('[data-review-all]').click();
  await expect(review.locator('.suggestion-review-row.is-accepted')).toHaveCount(2);
  // Dismiss Charlie with the D-pad.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await expect(review.locator('.suggestion-review-row.is-rejected')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(review).toBeHidden();

  await expect(view.locator('[data-parental-suggest]')).toHaveCount(0);
  await expect(view.locator('[data-parental-group]', { hasText: 'Cat Bravo' }).locator('strong.is-locked')).toHaveCount(1);
  await expect(view.locator('[data-parental-group]', { hasText: 'Cat Charlie' }).locator('strong.is-locked')).toHaveCount(0);

  // A dismissed suggestion stays dismissed after the manager reopens. The
  // reload waits for the write, which a reload would otherwise abort.
  await expect.poll(async () => (await readUserDataStore<{ dismissedSuggestions: string[] }>(
    page, 'parental-control'))[0]?.value.dismissedSuggestions.length).toBe(1);
  await page.reload();
  await enterTab(page, 'settings');
  await page.locator('#manage-parental-controls').click();
  await page.locator('.parental-pin-prompt .parental-pin-input').fill('1234');
  await page.locator('#view-parental-controls #parental-kind [data-value="vod"]').click();
  await expect(view.locator('[data-parental-group]')).toHaveCount(4);
  await expect(view.locator('[data-parental-suggest]')).toHaveCount(0);
  await expect(view.locator('[data-parental-group]', { hasText: 'Cat Charlie' }).locator('.parental-suggested')).toHaveCount(0);
});

test('a failed AI request keeps the built-in suggestions', async ({ page }) => {
  await routeFakeAi(page, () => 401);
  await openVodRules(page);
  await findWithAi(page);
  // The dialog would cover a toast, so it says why itself.
  await expect(page.locator('.suggestion-review-notice'))
    .toHaveText('AI unavailable. Showing built-in suggestions.');
  await expect(page.locator('.suggestion-review-row')).toHaveCount(1);
  // Read once: a retrying check would pass once the toast times out.
  expect(await page.locator('.toast.visible').allTextContents()).not.toContain('AI unavailable. Showing built-in suggestions.');
});

test('without AI the suggestion row opens the review and nothing is sent', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => { if (request.url().includes('ai.test')) requests.push(request.url()); });
  await openVodRules(page);
  const view = page.locator('#view-parental-controls');
  await expect(view.locator('[data-parental-ai]')).toHaveCount(0);
  await view.locator('[data-parental-suggest]').click();
  const review = page.locator('.suggestion-review');
  await expect(review.locator('.suggestion-review-row')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(review.locator('.suggestion-review-row.is-accepted')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(review.locator('.suggestion-review-row.is-accepted')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(view.locator('[data-parental-group]', { hasText: 'Adult' }).locator('strong.is-locked')).toHaveCount(0);
  expect(requests).toEqual([]);
});

test('Find with AI skips locked and dismissed groups', async ({ page }) => {
  const ai = await routeFakeAi(page, flagByName);
  await openVodRules(page);
  const view = page.locator('#view-parental-controls');
  await findWithAi(page);
  const review = page.locator('.suggestion-review');
  await review.locator('.suggestion-review-row', { hasText: 'Cat Charlie' }).locator('[data-key^="r|"]').click();
  await page.keyboard.press('Escape');
  // The first click selects the group, the second locks it.
  const delta = view.locator('[data-parental-group]', { hasText: 'Cat Delta' });
  await delta.click();
  await delta.click();
  await expect(delta.locator('strong.is-locked')).toHaveCount(1);

  await findWithAi(page);
  await expect(review).toBeVisible();
  expect(ai.sent).toHaveLength(2);
  expect(JSON.parse(ai.sent[1]).items.map((item: { name: string }) => item.name)).toEqual(['Cat Bravo']);
});

test('a run that ends behind the Remove all prompt waits, and Remove all drops it', async ({ page }) => {
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await routeFakeAi(page, async (user) => {
    await held;
    return flagByName(user);
  });
  await openVodRules(page);
  const view = page.locator('#view-parental-controls');
  await findWithAi(page);
  await expect(view.locator('[data-parental-ai]')).toContainText('0/1');

  await view.locator('[data-parental-tab="options"]').click();
  await view.locator('[data-parental-remove-all]').click();
  const prompt = page.locator('.confirmation-prompt');
  await expect(prompt).toBeVisible();
  release();
  await expect(page.locator('.toast')).toContainText('Review groups to lock (3)');
  await expect(page.locator('.suggestion-review')).toBeHidden();
  await expect(prompt.locator('.focused')).toHaveCount(1);
  await prompt.locator('[data-confirm-action="cancel"]').click();

  // A run still going when Remove all is confirmed writes nothing back.
  let releaseAgain: () => void = () => {};
  const heldAgain = new Promise<void>(resolve => { releaseAgain = resolve; });
  await page.unroute('http://ai.test/v1/chat/completions');
  const ai = await routeFakeAi(page, async (user) => {
    await heldAgain;
    return { flagged: (JSON.parse(user) as { items: Array<{ i: number }> }).items
      .map(item => ({ i: item.i, verdict: 'adult', confidence: 'high' })) };
  });
  await view.locator('[data-parental-tab="rules"]').click();
  await view.locator('[data-parental-suggest]').click();
  await page.locator('.suggestion-review [data-review-all]').click();
  await page.keyboard.press('Escape');
  const request = nextAiRequest(page);
  await findWithAi(page);
  await expect.poll(() => ai.sent.length).toBe(1);
  await view.locator('[data-parental-tab="options"]').click();
  await view.locator('[data-parental-remove-all]').click();
  await prompt.locator('[data-confirm-action="confirm"]').click();
  releaseAgain();
  await afterReply(page, await request);
  await view.locator('[data-parental-tab="rules"]').click();
  await expect(view.locator('[data-parental-suggest]')).toContainText('(1)');
});

test('Live samples skip locked and hidden channels', async ({ page }) => {
  const m3u = ['#EXTM3U', ...[1, 2, 3, 4, 5].flatMap(n =>
    [`#EXTINF:-1 group-title="Group Echo",ch${n}`, `http://host/s${n}.m3u8`])].join('\n');
  const ai = await routeFakeAi(page, () => ({ flagged: [] }));
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routePlaylist(page, m3u);
  await seedPlaylist(page);
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  const key = (await view.locator('[data-parental-item]', { hasText: 'ch2' }).getAttribute('data-key'))!.slice('live:'.length);
  await page.addInitScript((hidden) => {
    localStorage.setItem('iptv_channel_custom', JSON.stringify({
      version: 1, overrides: { [hidden]: { hidden: true } }, order: [], groupOrder: [], groupOverrides: {}, customGroups: [],
    }));
  }, key);
  await page.reload();
  await enterTab(page, 'settings');
  await page.locator('#manage-parental-controls').click();
  await page.locator('.parental-pin-prompt .parental-pin-input').fill('1234');
  // The only group is already selected, so its channels list beside it.
  const ch1 = view.locator('[data-parental-item]', { hasText: 'ch1' });
  await ch1.click();
  await expect(ch1.locator('strong.is-locked')).toHaveCount(1);
  await findWithAi(page);
  await expect.poll(() => ai.sent.length).toBe(1);
  expect(JSON.parse(ai.sent[0]).items).toEqual([{ i: 0, name: 'Group Echo', samples: ['ch3', 'ch4', 'ch5'] }]);
});

test('the request estimate opens on its action', async ({ page }) => {
  const categories = Array.from({ length: 900 }, (_, index) => ({
    category_id: String(index + 1), category_name: `Category ${index + 1000}` }));
  await routeFakeAi(page, () => ({ flagged: [] }));
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, categories, () => []);
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  await view.locator('[data-parental-ai]').click();
  const prompt = page.locator('.confirmation-prompt');
  await expect(prompt).toContainText('About 5 requests');
  await page.keyboard.press('Enter');
  await expect(prompt).toBeHidden();
  await expect(view.locator('[data-parental-ai]')).toContainText(/\/5/);
});

test('a failed run says only what it can show', async ({ page }) => {
  await routeFakeAi(page, () => 400);
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, AI_CATEGORIES.slice(1), () => []);
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  await findWithAi(page);
  // No built-in suggestion to fall back on.
  await expect(page.locator('.toast')).toHaveText('AI unavailable.');
  await expect(page.locator('.suggestion-review')).toBeHidden();
});

test('the daily AI limit has its own message', async ({ page }) => {
  await routeFakeAi(page, flagByName);
  await page.addInitScript(() => {
    const config = JSON.parse(localStorage.getItem('iptv_llm')!) as Record<string, unknown>;
    localStorage.setItem('iptv_llm', JSON.stringify({ ...config, dailyRequestCap: 1 }));
    const d = new Date();
    const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
    localStorage.setItem('iptv_llm_usage', JSON.stringify({
      day: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      features: { 'subtitle-title': { requests: 5, inputTokens: 0, outputTokens: 0 } },
    }));
  });
  await openVodRules(page);
  await findWithAi(page);
  await expect(page.locator('.suggestion-review-notice'))
    .toHaveText('Daily AI limit reached. Showing built-in suggestions.');
  await expect(page.locator('.suggestion-review-row')).toHaveCount(1);
});

test('hidden Live groups are not sent', async ({ page }) => {
  const m3u = ['#EXTM3U',
    '#EXTINF:-1 group-title="Group Echo",ch1', 'http://host/s1.m3u8',
    '#EXTINF:-1 group-title="Group Foxtrot",ch2', 'http://host/s2.m3u8',
    '#EXTINF:-1 group-title="Group Golf",ch3', 'http://host/s3.m3u8'].join('\n');
  const ai = await routeFakeAi(page, () => ({ flagged: [] }));
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routePlaylist(page, m3u);
  await seedPlaylist(page);
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('[data-parental-group]', { hasText: 'Group Golf' }).click();
  const key = (await view.locator('[data-parental-item]', { hasText: 'ch3' }).getAttribute('data-key'))!.slice('live:'.length);
  // Foxtrot is hidden as a group, Golf by its only channel.
  await page.addInitScript((hidden) => {
    localStorage.setItem('iptv_channel_custom', JSON.stringify({
      version: 1, overrides: { [hidden]: { hidden: true } }, order: [], groupOrder: [],
      groupOverrides: { 'Group Foxtrot': { hidden: true } }, customGroups: [],
    }));
  }, key);
  await page.reload();
  await enterTab(page, 'settings');
  await page.locator('#manage-parental-controls').click();
  await page.locator('.parental-pin-prompt .parental-pin-input').fill('1234');
  await expect(view.locator('[data-parental-group]')).toHaveCount(3);
  await findWithAi(page);
  await expect.poll(() => ai.sent.length).toBe(1);
  expect(JSON.parse(ai.sent[0]).items.map((item: { name: string }) => item.name)).toEqual(['Group Echo']);
});

test('samples skip a channel locked through another playlist', async ({ page }) => {
  // A merged channel joins the same-named group of each playlist.
  const a = ['#EXTM3U', '#EXTINF:-1 group-title="Misc",Hot TV', 'http://host/hot.m3u8'].join('\n');
  const b = ['#EXTM3U', '#EXTINF:-1 group-title="Misc",Hot TV', 'http://host/hot.m3u8',
    '#EXTINF:-1 group-title="Misc",ch9', 'http://host/s9.m3u8'].join('\n');
  const ai = await routeFakeAi(page, () => ({ flagged: [] }));
  await neuterVideo(page);
  await routeLiveManifest(page);
  await page.route('**/a/playlist.m3u', route => route.fulfill({ status: 200, body: a }));
  await page.route('**/b/playlist.m3u', route => route.fulfill({ status: 200, body: b }));
  await page.addInitScript(() => {
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'p1', name: 'Alpha', url: 'http://host.example.com/a/playlist.m3u' },
      { id: 'p2', name: 'Bravo', url: 'http://host.example.com/b/playlist.m3u' },
    ]));
  });
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  const playlists = view.locator('.parental-column-source [data-parental-source]');
  await playlists.filter({ hasText: 'Alpha' }).click();
  const misc = view.locator('[data-parental-group]', { hasText: 'Misc' });
  await misc.click();
  await expect(misc.locator('strong.is-locked')).toHaveCount(1);
  await playlists.filter({ hasText: 'Bravo' }).click();
  await expect(misc.locator('strong.is-locked')).toHaveCount(0);
  await expect(view.locator('[data-parental-item]', { hasText: 'Hot TV' })).toContainText('Locked');
  await findWithAi(page);
  await expect.poll(() => ai.sent.length).toBe(1);
  expect(JSON.parse(ai.sent[0]).items).toEqual([{ i: 0, name: 'Misc', samples: ['ch9'] }]);
});

const MANY_CATEGORIES = Array.from({ length: 450 }, (_, index) => ({
  category_id: String(index + 1), category_name: `Category ${index + 1000}` }));

test('OK on a running check stops it and keeps what finished', async ({ page }) => {
  let calls = 0;
  await routeFakeAi(page, async () => {
    calls++;
    if (calls === 1) return { flagged: [{ i: 0, verdict: 'adult', confidence: 'high' }] };
    return new Promise(() => {});
  });
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, MANY_CATEGORIES, () => []);
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  await findWithAi(page);
  const row = view.locator('[data-parental-ai]');
  await expect(row).toContainText('1/3');
  await expect(row).toContainText('Stop');
  await row.click();
  const review = page.locator('.suggestion-review');
  await expect(review).toBeVisible();
  await expect(review.locator('.suggestion-review-row')).toHaveText([/Category 1000/]);
});

test('a daily limit hit partway names the limit and shows what finished', async ({ page }) => {
  await routeFakeAi(page, () => ({ flagged: [{ i: 0, verdict: 'adult', confidence: 'high' }] }));
  await page.addInitScript(() => {
    const config = JSON.parse(localStorage.getItem('iptv_llm')!) as Record<string, unknown>;
    localStorage.setItem('iptv_llm', JSON.stringify({ ...config, dailyRequestCap: 1 }));
  });
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, MANY_CATEGORIES, () => []);
  await page.goto('/');
  await createPinFromSettings(page);
  await page.locator('#view-parental-controls #parental-kind [data-value="vod"]').click();
  await findWithAi(page);
  await expect(page.locator('.suggestion-review-notice'))
    .toHaveText('Daily AI limit reached. AI can make mistakes. Nothing is locked until you choose Lock.');
  await expect(page.locator('.suggestion-review-row')).toHaveCount(1);
});

test('a daily limit with nothing to fall back on says only that', async ({ page }) => {
  await routeFakeAi(page, flagByName);
  await page.addInitScript(() => {
    const config = JSON.parse(localStorage.getItem('iptv_llm')!) as Record<string, unknown>;
    localStorage.setItem('iptv_llm', JSON.stringify({ ...config, dailyRequestCap: 1 }));
    const d = new Date();
    const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
    localStorage.setItem('iptv_llm_usage', JSON.stringify({
      day: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      features: { 'subtitle-title': { requests: 5, inputTokens: 0, outputTokens: 0 } },
    }));
  });
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, AI_CATEGORIES.slice(1), () => []);
  await page.goto('/');
  await createPinFromSettings(page);
  await page.locator('#view-parental-controls #parental-kind [data-value="vod"]').click();
  await findWithAi(page);
  await expect(page.locator('.toast')).toHaveText('Daily AI limit reached.');
});

test('a failure behind the Options tab says suggestions wait', async ({ page }) => {
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await routeFakeAi(page, async () => {
    await held;
    return 400;
  });
  await openVodRules(page);
  const view = page.locator('#view-parental-controls');
  await findWithAi(page);
  await expect(view.locator('[data-parental-ai]')).toContainText('0/1');
  await view.locator('[data-parental-tab="options"]').click();
  release();
  await expect(page.locator('.toast')).toHaveText('AI unavailable. Review groups to lock (1)');
  await expect(page.locator('.suggestion-review')).toBeHidden();
});

// Holds every AI request until `release()`, answering with `reply`.
function heldAi(reply: (user: string) => unknown = () => ({ flagged: [] })) {
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  return { release: () => release(), answer: async (user: string) => { await held; return reply(user); } };
}

test('stopping before any batch finished claims nothing', async ({ page }) => {
  await routeFakeAi(page, () => new Promise(() => {}));
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, AI_CATEGORIES.slice(1), () => []);
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  await findWithAi(page);
  await expect(view.locator('[data-parental-ai]')).toContainText('Stop');
  await view.locator('[data-parental-ai]').click();
  // The label returns as the run ends, right after it picks its toast.
  await expect(view.locator('[data-parental-ai]')).toHaveText('Find with AI');
  await afterQueuedTasks(page);
  // Read once: a retrying check would pass once the toast times out.
  expect(await page.locator('.toast.visible').allTextContents()).not.toContain('No suggestions');
  await expect(page.locator('.suggestion-review')).toHaveCount(0);
});

test('groups locked during a run are not sent in later batches', async ({ page }) => {
  const ai = heldAi();
  const server = await routeFakeAi(page, ai.answer);
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, MANY_CATEGORIES, () => []);
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  await findWithAi(page);
  await expect.poll(() => server.sent.length).toBe(1);
  await view.locator('[data-parental-action="red"]').click();
  ai.release();
  await expect(view.locator('[data-parental-ai]')).toHaveCount(0);
  expect(server.sent).toHaveLength(1);
});

test('a run ending leaves focus where the parent moved it', async ({ page }) => {
  const ai = heldAi();
  await routeFakeAi(page, ai.answer);
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, AI_CATEGORIES.slice(1), () => []);
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  await findWithAi(page);
  await expect(view.locator('[data-parental-ai]')).toHaveClass(/\bfocused\b/);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const second = view.locator('[data-parental-group="1"]');
  await expect(second).toHaveClass(/\bfocused\b/);
  ai.release();
  await expect(page.locator('.toast')).toHaveText('No suggestions');
  await expect(second).toHaveClass(/\bfocused\b/);
});

test('a review that opens on its own starts on Done', async ({ page }) => {
  await routeFakeAi(page, flagByName);
  await openVodRules(page);
  await findWithAi(page);
  const review = page.locator('.suggestion-review');
  await expect(review.locator('.suggestion-review-row')).toHaveCount(3);
  // A key meant to stop the check lands on Done, which locks nothing.
  await page.keyboard.press('Enter');
  await expect(review).toBeHidden();
  await expect(page.locator('#view-parental-controls strong.is-locked')).toHaveCount(0);
});

test('switching source during a run drops it quietly', async ({ page }) => {
  const ai = heldAi(flagByName);
  await routeFakeAi(page, ai.answer);
  await openVodRules(page);
  const view = page.locator('#view-parental-controls');
  const request = nextAiRequest(page);
  await findWithAi(page);
  await expect(view.locator('[data-parental-ai]')).toContainText('0/1');
  await view.locator('#parental-kind [data-value="live"]').click();
  ai.release();
  await afterReply(page, await request);
  // Read once: a retrying check would pass once the toast times out.
  expect((await page.locator('.toast.visible').allTextContents()).join()).not.toMatch(/suggestions/i);
  await expect(page.locator('.suggestion-review')).toHaveCount(0);
  await view.locator('#parental-kind [data-value="vod"]').click();
  await expect(view.locator('[data-parental-suggest]')).toContainText('(1)');
});

test('a run ending under an open review leaves it as it is', async ({ page }) => {
  const ai = heldAi(flagByName);
  await routeFakeAi(page, ai.answer);
  await openVodRules(page);
  const view = page.locator('#view-parental-controls');
  await findWithAi(page);
  await expect(view.locator('[data-parental-ai]')).toContainText('0/1');
  await view.locator('[data-parental-suggest]').click();
  const review = page.locator('.suggestion-review');
  await expect(review.locator('.suggestion-review-row')).toHaveCount(1);
  ai.release();
  await expect(page.locator('.toast')).toHaveText('Review groups to lock (3)');
  await expect(review.locator('.suggestion-review-row')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(view.locator('[data-parental-suggest]')).toContainText('(3)');
});

// A review of 8 built-in and 40 AI suggestions, opened from its row so focus
// starts on the first Lock.
async function openLongReview(page: Page, init?: () => void): Promise<void> {
  const builtIn = Array.from({ length: 8 }, (_, i) => `Adult ${i + 10}`);
  const ai = Array.from({ length: 40 }, (_, i) => `Cat ${i + 1000}`);
  await routeFakeAi(page, (user) => ({
    flagged: (JSON.parse(user) as { items: Array<{ i: number; name: string }> }).items
      .map(item => ({ i: item.i, verdict: 'mature', confidence: item.i % 2 ? 'low' : 'high' })),
  }));
  if (init) await page.addInitScript(init);
  await neuterVideo(page);
  await routeLiveManifest(page);
  await routeVodCatalog(page, builtIn.concat(ai)
    .map((name, i) => ({ category_id: String(i + 1), category_name: name })), () => []);
  await page.goto('/');
  await createPinFromSettings(page);
  const view = page.locator('#view-parental-controls');
  await view.locator('#parental-kind [data-value="vod"]').click();
  await findWithAi(page);
  const review = page.locator('.suggestion-review');
  await expect(review.locator('.suggestion-review-caption').first()).toBeVisible();
  // Reopened by key, so no resting cursor can hover a row.
  await page.mouse.move(1, 1);
  await page.keyboard.press('Escape');
  await expect(view.locator('[data-parental-suggest]')).toHaveClass(/\bfocused\b/);
  await page.keyboard.press('Enter');
  await expect(review.locator('.focused')).toHaveAttribute('data-key', /^a\|/);
}

// Lines of the review list, top to bottom, against the list's own box.
function reviewLayout(page: Page) {
  return page.locator('.suggestion-review-list').evaluate((list) => {
    const box = list.getBoundingClientRect();
    const lines = Array.from(list.querySelectorAll<HTMLElement>('.suggestion-review-row, .suggestion-review-caption'))
      .map(el => ({ text: el.textContent!.trim(), top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom }))
      .filter(line => line.bottom > box.top + 1 && line.top < box.bottom - 1)
      .sort((a, b) => a.top - b.top);
    return { top: box.top, bottom: box.bottom, scrollTop: list.scrollTop, lines };
  });
}

function reviewThumb(page: Page) {
  return page.locator('.suggestion-review-thumb').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, width: r.width, height: r.height };
  });
}

// Waits for a wheel scroll of `delta` from `from` to land: the list moves by
// the delta, up to its end.
async function wheelLanded(page: Page, from: number, delta: number): Promise<void> {
  await expect.poll(() => page.locator('.suggestion-review-list').evaluate((list, target) =>
    list.scrollTop === Math.min(target, list.scrollHeight - list.clientHeight), from + delta)).toBe(true);
}

test('a long review shows a scrollbar, starts on whole lines, and shows the next caption', async ({ page }) => {
  await openLongReview(page);
  const review = page.locator('.suggestion-review');
  const thumb = () => reviewThumb(page);
  const layout = () => reviewLayout(page);
  const start = await thumb();
  expect(start.width).toBe(6);
  expect(start.height).toBeGreaterThanOrEqual(40);

  // Down to the last built-in row: the AI caption below it shows too.
  for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowDown');
  await expect(review.locator('.focused')).toHaveAttribute('data-key', 'a|vod-category|x1|8');
  const boundary = await layout();
  const caption = boundary.lines.find(line => line.text === 'AI suggestions');
  expect(caption, 'next caption on screen').toBeTruthy();
  expect(caption!.bottom).toBeLessThanOrEqual(boundary.bottom);

  // Deep in the list, the first line starts whole under the pinned buttons.
  for (let i = 0; i < 20; i++) await page.keyboard.press('ArrowDown');
  // Keys scroll the list at once; the frame after them has drawn it.
  await afterQueuedTasks(page);
  const deep = await layout();
  expect(deep.lines[0].top).toBeGreaterThanOrEqual(deep.top);
  const moved = await thumb();
  expect(moved.top).toBeGreaterThan(start.top + 100);
});

test('a short review has no scrollbar', async ({ page }) => {
  await routeFakeAi(page, flagByName);
  await openVodRules(page);
  await findWithAi(page);
  await expect(page.locator('.suggestion-review-row')).toHaveCount(3);
  await expect(page.locator('.suggestion-review-scrollbar')).toBeHidden();
});

test('a click decides its own row without moving the list', async ({ page }) => {
  await openLongReview(page);
  const list = page.locator('.suggestion-review-list');
  const box = (await list.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const from = (await reviewLayout(page)).scrollTop;
  await page.mouse.wheel(0, 300);
  await wheelLanded(page, from, 300);
  await afterQueuedTasks(page);
  const before = await reviewLayout(page);
  expect(before.scrollTop).toBeGreaterThan(200);
  // A Lock fully in view, partway down the list.
  const row = page.locator('.suggestion-review-row').filter({ has: page.locator('[data-key^="a|"]') })
    .filter({ hasText: before.lines[3].text.split(/\s+/).slice(0, 2).join(' ') }).first();
  const key = (await row.getAttribute('data-key'))!.slice('row|'.length);
  await row.locator('[data-key^="a|"]').click();
  await expect(page.locator(`.suggestion-review [data-key="u|${key}"]`)).toHaveClass(/\bfocused\b/);
  await afterQueuedTasks(page);
  expect((await reviewLayout(page)).scrollTop).toBe(before.scrollTop);
});

test('a wheel scroll moves the thumb, and the next key starts the list on a whole line', async ({ page }) => {
  await openLongReview(page);
  const start = await reviewThumb(page);
  const list = page.locator('.suggestion-review-list');
  const box = (await list.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const from = (await reviewLayout(page)).scrollTop;
  await page.mouse.wheel(0, 1000);
  await wheelLanded(page, from, 1000);
  await expect.poll(async () => (await reviewThumb(page)).top).toBeGreaterThan(start.top + 50);
  // Off the rows, so hover doesn't pick the line the key moves from.
  await page.mouse.move(1, 1);
  await page.keyboard.press('ArrowDown');
  await afterQueuedTasks(page);
  const after = await reviewLayout(page);
  expect(after.lines[0].top).toBeCloseTo(after.top + 4, 0);
});

test('at text size 150 the scrolled list still starts on a whole line', async ({ page }) => {
  await openLongReview(page, () => localStorage.setItem('iptv_text_size', JSON.stringify('150')));
  for (let i = 0; i < 20; i++) await page.keyboard.press('ArrowDown');
  await afterQueuedTasks(page);
  const layout = await reviewLayout(page);
  expect(layout.scrollTop).toBeGreaterThan(0);
  expect(layout.lines[0].top).toBeCloseTo(layout.top + 4, 0);
});

test('the review thumb stands out in every light theme', async ({ page }) => {
  await openLongReview(page);
  const ratios = await page.evaluate(() => {
    const lum = (c: string) => {
      const m = c.match(/\d+(\.\d+)?/g)!.slice(0, 3).map(Number)
        .map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
      return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
    };
    const thumb = document.querySelector('.suggestion-review-thumb')!;
    const panel = document.querySelector('.suggestion-review-dialog')!;
    return ['daylight', 'pastel-latte', 'paper-light'].map((id) => {
      document.documentElement.setAttribute('data-theme', id);
      const a = lum(getComputedStyle(thumb).backgroundColor);
      const b = lum(getComputedStyle(panel).backgroundColor);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
  });
  for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(3);
});

test('a likely tag keeps its spacing whatever the stylesheet order', async ({ page }) => {
  await routeFakeAi(page, flagByName);
  await openVodRules(page);
  await findWithAi(page);
  const tag = page.locator('.suggestion-review-tags em.is-accent').first();
  await expect(tag).toBeVisible();
  // The shared badge rule, loaded again after this dialog's stylesheet.
  await page.addStyleTag({ content: '.epg-mapping-ai, .suggestion-review-tags em.is-accent { margin-right: 10px; }' });
  expect(await tag.evaluate(el => getComputedStyle(el).marginRight)).toBe('0px');
});

// Regression: relocking on a detail a resumed Search opened (its box closed by
// playback) left that Search's tiles showing the title unlocked on Back.
test('relocking on a detail Search opened shows the title locked back in Search', async ({ page }) => {
  await holdVideoReady(page);
  await routeLiveManifest(page);
  await seedVodAccount(page);
  await trackWorkerTasks(page);
  await page.goto('/');
  await createPinFromSettings(page);
  await page.locator('#view-parental-controls #parental-kind [data-value="vod"]').click();
  const group = page.locator('#view-parental-controls [data-parental-group]').filter({ hasText: 'Cat A' });
  await group.click();
  await expect(group).toContainText('Locked');
  await chooseOption(page, 'parental-duration', '5-minutes');
  await page.locator('[data-parental-back]').click();

  await enterTab(page, 'search');
  const input = page.locator('.tab-bar-search-input');
  // A query without other spellings: no settled expansion reruns it later.
  await input.fill('one');
  const tile = page.locator('#view-search .catalog-tile[data-stream-id="10"]');
  await expect(tile.locator('.lock-badge.is-unlocked')).toHaveCount(1);
  const open = async (): Promise<void> => {
    await tile.evaluate((el) => el.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true })));
    await page.keyboard.press('Enter');
  };
  await input.press('ArrowDown');
  await open();
  const play = page.locator('#view-movies .detail-btn-primary');
  await expect(play).toBeVisible();
  const ended: string[] = [];
  page.on('console', (msg) => { if (msg.text().includes('event=worker.lifecycle.terminated')) ended.push(msg.text()); });
  await play.click();
  await expect(page.locator('#view-player')).toBeVisible();
  // Playback let the worker go, so the resumed Search rebuilds its index
  // and then posts its query once more.
  await expect.poll(() => ended.length).toBeGreaterThan(0);
  await dismissPlayerOsd(page);
  await remoteKey(page, 461);
  await expect(play).toBeVisible();
  const before = (await workerTasks(page)).posted.length;
  await remoteKey(page, 461);
  await expect(page.locator('#view-search')).toBeVisible();
  // That query answered and its results rendered: a lock change finds
  // nothing else about to repaint the tiles.
  await expect.poll(async () => (await workerTasks(page)).posted.slice(before)).toContain('search.query');
  await expect.poll(async () => (await workerTasks(page)).openSearch).toBe(0);
  await expect(page.locator('#view-search .search-view[data-search-partial="false"]')).toHaveCount(1);
  await expect(tile.locator('.lock-badge.is-unlocked')).toHaveCount(1);
  await open();
  await expect(play).toBeVisible();
  await expect(page.locator('.tab-bar-search.expanded')).toHaveCount(0);

  await page.locator('[data-lock-now]').click();
  await expect(page.locator('[data-lock-now]')).toHaveCount(0);
  await remoteKey(page, 40);
  await remoteKey(page, 461);
  await expect(page.locator('#view-search')).toBeVisible();
  // Read at once: a later repaint must not be what shows the lock.
  expect(await tile.locator('.lock-badge.is-locked').count()).toBe(1);
});
