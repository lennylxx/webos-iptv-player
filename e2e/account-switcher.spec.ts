import {
  dismissPlayerOsd,
  test, expect, routeLiveManifest, SAMPLE_M3U, enterTab, type Page, liveLoaded, afterQueuedTasks, ageCachedPlaylist,
  xmltvTime, holdVideoReady, trackWorkerTasks, holdSearchReplies, releaseSearchReplies, workerTasks,
} from './helpers';

// Two Xtream accounts on distinct hosts so player_api.php can serve a different
// catalog per account: Alpha (a1) -> "Alpha Movie" under "Cat Alpha"; Bravo (a2)
// -> "Bravo Movie" under "Cat Bravo". Both get.php serve the sample M3U so the
// channels view loads normally for either.
async function seedTwoAccounts(page: Page): Promise<void> {
  await page.route('**/get.php*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: SAMPLE_M3U }));
  await page.route('**/xmltv.php*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/xml', body: '<tv></tv>' }));
  await page.route('**/player_api.php*', (route) => {
    const url = route.request().url();
    const bravo = url.includes('host2.example.com');
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.includes('get_vod_categories')) {
      return json([{ category_id: '1', category_name: bravo ? 'Cat Bravo' : 'Cat Alpha' }]);
    }
    if (url.includes('get_vod_streams')) {
      return json([{ stream_id: bravo ? 20 : 10, name: bravo ? 'Bravo Movie' : 'Alpha Movie',
        stream_icon: '', container_extension: 'mp4', category_id: '1' }]);
    }
    return json({});
  });
  await page.route('**/movie/**', (route) =>
    route.fulfill({ status: 200, contentType: 'video/mp4', body: '' }));
  await page.addInitScript(() => {
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'a1', name: 'Alpha', url: 'http://host.example.com:8080',
        source: 'xtream', xtream: { username: 'u1', password: 'p' } },
      { id: 'a2', name: 'Bravo', url: 'http://host2.example.com:8080',
        source: 'xtream', xtream: { username: 'u2', password: 'p' } },
    ]));
  });
}

// Open the avatar dropdown with a coordinate mouse press (the switcher activates
// on a click hit-test), then wait for the menu.
async function openAccountMenu(page: Page): Promise<void> {
  const avatar = page.locator('.account-avatar');
  await expect(avatar).toBeVisible();
  const box = await avatar.boundingBox();
  if (!box) throw new Error('account avatar has no bounding box');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.up();
  await expect(page.locator('.account-menu')).toBeVisible();
}

// Choose an account row by id with a coordinate mouse press (same reason as above).
async function pickAccount(page: Page, id: string): Promise<void> {
  const row = page.locator(`.account-menu-item[data-account-id="${id}"]`);
  await expect(row).toBeVisible();
  const box = await row.boundingBox();
  if (!box) throw new Error(`account row ${id} has no bounding box`);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.up();
}

test('a renamed account shows its new name in the menu without another download', async ({ page }) => {
  await seedTwoAccounts(page);
  let downloads = 0;
  page.on('request', request => { if (request.url().includes('/get.php')) downloads++; });
  await page.goto('/');
  await expect(page.locator('.channel-main .channel-name')).toHaveCount(2);
  await liveLoaded(page);
  downloads = 0;

  await enterTab(page, 'settings');
  await page.locator('[data-settings-target="sources"]').click();
  const name = page.locator('.xtream-name').first();
  await name.click();
  await name.fill('Charlie');
  await name.blur();
  await page.evaluate(() => {
    document.getElementById('save-settings')!.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  });
  await page.keyboard.press('Enter');

  await expect(page.locator('#view-channels')).toBeVisible();
  await expect(page.locator('.account-avatar')).toHaveText('C');
  await openAccountMenu(page);
  await expect(page.locator('.account-menu-item[data-account-id="a1"]')).toContainText('Charlie');
  await expect(page.locator('.channel-main .channel-name')).toHaveCount(2);
  expect(downloads).toBe(0);
});

test('the account avatar shows the active account initial, to the right of Search', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.goto('/');
  await liveLoaded(page);

  // Default active account is the first (Alpha) -> initial "A".
  const avatar = page.locator('.account-avatar');
  await expect(avatar).toBeVisible();
  await expect(avatar).toHaveText('A');
  await avatar.hover();
  await expect(avatar).toHaveCSS('transform', 'matrix(1.06, 0, 0, 1.06, 0, 0)');

  // It sits to the right of the Search magnifier.
  const avatarBox = await avatar.boundingBox();
  const searchBox = await page.locator('.tab-bar-search .search-icon').boundingBox();
  if (!avatarBox || !searchBox) throw new Error('missing bounding box');
  expect(avatarBox.x).toBeGreaterThan(searchBox.x);
});

test('no account avatar for an M3U-only setup', async ({ page }) => {
  await page.route('**/playlist.m3u', (route) =>
    route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: SAMPLE_M3U }));
  await routeLiveManifest(page);
  await page.addInitScript(() => {
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'p1', name: 'Test', url: 'http://host.example.com/playlist.m3u' },
    ]));
  });
  await page.goto('/');
  await liveLoaded(page);
  await expect(page.locator('.tab-bar')).toBeVisible();
  await expect(page.locator('.account-avatar')).toHaveCount(0);
});

test('the dropdown lists every account with the active one marked', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.goto('/');
  await liveLoaded(page);

  await openAccountMenu(page);
  await expect(page.locator('.account-menu-item .account-menu-name')).toHaveText(['Alpha', 'Bravo']);
  // Alpha (the active account) carries the current marker.
  await expect(page.locator('.account-menu-item.current .account-menu-name')).toHaveText('Alpha');
});

test('an open account menu holds the only ring, which returns to the avatar on close', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.goto('/');
  await liveLoaded(page);

  await openAccountMenu(page);
  await expect(page.locator('.account-menu-item.focused')).toHaveCount(1);
  await expect(page.locator('.account-avatar')).not.toHaveClass(/\bfocused\b/);
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.account-menu-item.focused .account-menu-name')).toHaveText('Bravo');
  await expect(page.locator('.focused:visible')).toHaveCount(1);

  await page.keyboard.press('Escape');
  await expect(page.locator('.account-menu')).toHaveCount(0);
  await expect(page.locator('.account-avatar')).toHaveClass(/\bfocused\b/);
  await expect(page.locator('.focused:visible')).toHaveCount(1);
});

test('a menu opened with the remote holds the only ring, which returns to the avatar on Back', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.goto('/');
  await liveLoaded(page);

  const avatar = page.locator('.account-avatar');
  for (let i = 0; i < 4 && !(await page.locator('.tab-bar-item.focused').count()); i++) {
    await page.keyboard.press('ArrowUp');
  }
  for (let i = 0; i < 10 && !(await avatar.evaluate((el) => el.classList.contains('focused'))); i++) {
    await page.keyboard.press('ArrowRight');
  }
  await expect(avatar).toHaveClass(/\bfocused\b/);
  await page.keyboard.press('Enter');
  await expect(page.locator('.account-menu')).toBeVisible();
  await expect(page.locator('.account-menu-item.focused')).toHaveCount(1);
  await expect(avatar).not.toHaveClass(/\bfocused\b/);

  await page.keyboard.press('Escape');
  await expect(page.locator('.account-menu')).toHaveCount(0);
  await expect(avatar).toHaveClass(/\bfocused\b/);
  await expect(page.locator('.focused:visible')).toHaveCount(1);
});

test('switching account in the dropdown reloads Movies and updates the avatar', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.goto('/');
  await liveLoaded(page);

  // Enter Movies for the default (Alpha) account.
  await enterTab(page, 'movies');
  await expect(page.locator('#view-movies .catalog-rail-title')).toContainText('Cat Alpha');
  await expect(page.locator('.catalog-tile[data-item-id="10"]')).toContainText('Alpha Movie');

  // Switch to Bravo from the avatar dropdown; Movies reloads for Bravo.
  await openAccountMenu(page);
  await pickAccount(page, 'a2');
  await expect(page.locator('#view-movies .catalog-rail-title')).toContainText('Cat Bravo');
  await expect(page.locator('.catalog-tile[data-item-id="20"]')).toContainText('Bravo Movie');
  await expect(page.locator('.catalog-tile[data-item-id="10"]')).toHaveCount(0);

  // The avatar now shows Bravo's initial, and the menu is closed.
  await expect(page.locator('.account-avatar')).toHaveText('B');
  await expect(page.locator('.account-menu')).toHaveCount(0);
});

test('the selected account persists across a reload', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.goto('/');
  await liveLoaded(page);

  // Switch to Bravo, then reload the app.
  await openAccountMenu(page);
  await pickAccount(page, 'a2');
  await expect(page.locator('.account-avatar')).toHaveText('B');

  await page.reload();
  await liveLoaded(page);
  // The stored choice is restored: avatar is still Bravo and Movies serves Bravo.
  await expect(page.locator('.account-avatar')).toHaveText('B');
  await enterTab(page, 'movies');
  await expect(page.locator('#view-movies .catalog-rail-title')).toContainText('Cat Bravo');
});

test('an account switched on Live serves Movies when it is next opened', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.goto('/');
  await liveLoaded(page);

  // Switch to Bravo while on the Live view (no Movies loaded yet).
  await openAccountMenu(page);
  await pickAccount(page, 'a2');
  await expect(page.locator('.account-avatar')).toHaveText('B');
  await liveLoaded(page);

  // Entering Movies now uses the selected (Bravo) account.
  await enterTab(page, 'movies');
  await expect(page.locator('#view-movies .catalog-rail-title')).toContainText('Cat Bravo');
  await expect(page.locator('.catalog-tile[data-item-id="20"]')).toContainText('Bravo Movie');
});

test('only the selected account loads into Live and the Guide beside the M3U playlists', async ({ page }) => {
  await seedTwoAccounts(page);
  const live = (name: string, id: string) =>
    `#EXTM3U\n#EXTINF:-1 group-title="G",${name}\nhttp://streams.example.com/${id}.m3u8\n`;
  await page.route('**/get.php*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/x-mpegurl',
    body: route.request().url().includes('host2.example.com')
      ? live('Bravo Live', 'b')
      : live('Alpha Live', 'a'),
  }));
  await page.route('**/list.m3u', (route) =>
    route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: live('List Live', 'l') }));
  await page.addInitScript(() => {
    const sources = JSON.parse(localStorage.getItem('iptv_playlists') ?? '[]') as unknown[];
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'm1', name: 'List', url: 'http://host.example.com/list.m3u', source: 'url' },
      ...sources,
    ]));
  });
  await routeLiveManifest(page);
  const events: string[] = [];
  page.on('console', (msg) => events.push(msg.text()));
  await page.goto('/');
  await liveLoaded(page);

  const tabs = page.locator('#view-channels .playlist-tab');
  const channels = page.locator('.channel-main .channel-item');
  await expect(tabs).toHaveText(['All', 'List', 'Alpha']);
  await expect(channels).toHaveCount(2);
  await expect(channels.filter({ hasText: 'Alpha Live' })).toHaveCount(1);

  await openAccountMenu(page);
  await expect(page.locator('.account-menu-item')).toHaveCount(2);
  await pickAccount(page, 'a2');
  await expect(page.locator('#view-channels')).toBeVisible();
  await expect(tabs).toHaveText(['All', 'List', 'Bravo']);
  await expect(channels.filter({ hasText: 'Bravo Live' })).toHaveCount(1);
  await expect(channels.filter({ hasText: 'Alpha Live' })).toHaveCount(0);
  await expect(channels.filter({ hasText: 'List Live' })).toHaveCount(1);
  expect(events.filter((text) => text.includes('event=xtream.account.switched')))
    .toEqual([expect.stringContaining('reload=true')]);

  await enterTab(page, 'epg');
  await expect(page.locator('.epg-playlist-tabs .playlist-tab')).toHaveText(['All', 'List', 'Bravo']);
});

test('a disabled selected account gives way to the first enabled one', async ({ page }) => {
  await seedTwoAccounts(page);
  await page.addInitScript(() => {
    const sources = JSON.parse(localStorage.getItem('iptv_playlists') ?? '[]') as Array<{ id: string }>;
    localStorage.setItem('iptv_playlists', JSON.stringify(
      sources.map(source => source.id === 'a2' ? { ...source, enabled: false } : source)));
    localStorage.setItem('iptv_selectedXtream', JSON.stringify('a2'));
  });
  await routeLiveManifest(page);
  const events: string[] = [];
  page.on('console', (msg) => events.push(msg.text()));
  await page.goto('/');
  await liveLoaded(page);

  await expect(page.locator('.account-avatar')).toHaveText('A');
  expect(await page.evaluate(() => localStorage.getItem('iptv_selectedXtream'))).toBe('"a1"');
  expect(events.some((text) => text.includes('event=xtream.account.fallback'))).toBe(true);
});

test('switching account in Movies stays in Movies while Live reloads', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'movies');
  await expect(page.locator('#view-movies .catalog-rail-title')).toContainText('Cat Alpha');

  await openAccountMenu(page);
  await pickAccount(page, 'a2');
  await expect(page.locator('#view-movies .catalog-rail-title')).toContainText('Cat Bravo');
  await expect(page.locator('.tab-bar-progress.active')).toHaveCount(0);
  await expect(page.locator('#view-movies')).toBeVisible();
  await expect(page.locator('#view-channels')).toBeHidden();
});

// Regression: with an empty query, recent searches drop down over Live, so the
// view stack never reaches 'search' and a switch left Search on the old account.
// Regression: recent searches waited out the box's slide, then opened over
// an account menu opened meanwhile.
test('an account menu opened while the search box slides out keeps recent searches closed', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.addInitScript(() => {
    localStorage.setItem('iptv_search_history', JSON.stringify(['movie']));
  });
  const events: string[] = [];
  page.on('console', (msg) => events.push(msg.text()));
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'search');
  await openAccountMenu(page);
  await expect(page.locator('.search-history-panel')).toBeHidden();

  // Past the slide, whether its transition or its fallback timer ended it.
  await expect.poll(() => events.some((text) => text.includes('event=search.box.expand.settled'))).toBe(true);
  await afterQueuedTasks(page);
  await expect(page.locator('.account-menu')).toBeVisible();
  await expect(page.locator('.search-history-panel')).toBeHidden();
});

test('closing an account menu over the search box hands the remote back to it', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.addInitScript(() => {
    localStorage.setItem('iptv_search_history', JSON.stringify(['movie']));
  });
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'search');
  await expect(page.locator('.search-history-panel')).toBeVisible();

  await openAccountMenu(page);
  const avatar = await page.locator('.account-avatar').boundingBox();
  await page.mouse.click(avatar!.x + avatar!.width / 2, avatar!.y + avatar!.height / 2);
  await expect(page.locator('.account-menu')).toHaveCount(0);

  await expect(page.locator('.tab-bar-search-input')).toBeFocused();
  await expect(page.locator('.search-history-panel')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.search-history-tile').first()).toHaveClass(/focused/);
});

test('a click past an account menu over recent searches leaves search, not into the view', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.addInitScript(() => {
    localStorage.setItem('iptv_search_history', JSON.stringify(['movie']));
  });
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'search');
  await expect(page.locator('.search-history-panel')).toBeVisible();

  await openAccountMenu(page);
  await expect(page.locator('.search-history-panel')).toBeHidden();
  await expect(page.locator('.search-history-scrim')).toBeVisible();
  await page.mouse.click(400, 600);
  await expect(page.locator('.account-menu')).toHaveCount(0);
  await expect(page.locator('.tab-bar-search.expanded')).toHaveCount(0);
  await expect(page.locator('.search-history-dropdown')).toBeHidden();
  await liveLoaded(page);
  await expect(page.locator('#view-player')).toBeHidden();
});

test('switching account while recent searches are open moves Search to the new account', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.addInitScript(() => {
    localStorage.setItem('iptv_search_history', JSON.stringify(['movie']));
  });
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'search');
  await expect(page.locator('.search-history-panel')).toBeVisible();

  await openAccountMenu(page);
  await pickAccount(page, 'a2');
  await expect(page.locator('.account-avatar')).toHaveText('B');

  // The pointer took focus to the avatar; the box gets the remote back.
  const input = page.locator('.tab-bar-search-input');
  await expect(input).toBeFocused();
  await expect(page.locator('.search-history-panel')).toBeVisible();
  await page.keyboard.type('Movie');
  await expect(page.locator('#view-search')).toContainText('Bravo Movie');
  await expect(page.locator('#view-search')).not.toContainText('Alpha Movie');
});

test('a channel-list click that dismisses a pointer-opened menu hands the remote to the list', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.goto('/');
  await liveLoaded(page);

  await openAccountMenu(page);
  await expect(page.locator('.account-menu-item.focused')).toHaveCount(1);
  await page.locator('#view-channels .group-item').first().click();
  await expect(page.locator('.account-menu')).toHaveCount(0);
  await expect(page.locator('.account-avatar')).not.toHaveClass(/focused/);

  // D-pad now moves in the list instead of reopening the menu from the avatar.
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.account-menu')).toHaveCount(0);
  await expect(page.locator('#view-channels .focused')).not.toHaveCount(0);
});

test('the pointer moves the account menu ring, and Back from a remote-opened menu returns to the avatar', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.goto('/');
  await liveLoaded(page);

  await openAccountMenu(page);
  const bravo = page.locator('.account-menu-item[data-account-id="a2"]');
  const box = (await bravo.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2 + 2, box.y + box.height / 2);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(bravo).toHaveClass(/\bfocused\b/);
  await expect(page.locator('.focused:visible')).toHaveCount(1);

  // The content under the open menu lights where the pointer rests, but the
  // keys stay in the menu.
  const row = page.locator('#view-channels .channel-main [data-channel-index]').nth(1);
  const r = (await row.boundingBox())!;
  await page.mouse.move(r.x + r.width / 2 + 2, r.y + r.height / 2);
  await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
  await expect(row).toHaveClass(/\bfocused\b/);
  await expect(page.locator('#view-channels .focused')).toHaveCount(1);
  await expect(page.locator('[data-ring-owner]')).toHaveAttribute('data-focus-scope', 'tabbar.accounts');
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('.account-menu-item[data-account-id="a1"]')).toHaveClass(/\bfocused\b/);
  await expect(page.locator('.focused:visible')).toHaveCount(1);

  await page.keyboard.press('Escape');
  await expect(page.locator('.account-menu')).toHaveCount(0);
  await expect(page.locator('.account-avatar')).toHaveClass(/\bfocused\b/);
  await page.keyboard.press('Escape');
  await expect(page.locator('.tab-bar .focused')).toHaveCount(0);
  // Back resumes the list on the row the pointer rested on.
  await expect(row).toHaveClass(/\bfocused\b/);
  await expect(page.locator('#view-channels .focused')).toHaveCount(1);
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('#view-channels .channel-main [data-channel-index]').first()).toHaveClass(/\bfocused\b/);
  await expect(page.locator('.focused:visible')).toHaveCount(1);
});

// Regression: the switch waited out the background refresh's guide
// download for the account it was leaving.
// Background refresh needs a cached M3U, which requires a matching live catalog.
async function seedRefreshAccounts(page: Page): Promise<void> {
  await seedTwoAccounts(page);
  await page.route('**/player_api.php*', (route) => {
    const url = route.request().url();
    if (!url.includes('action=get_live_streams')) return route.fallback();
    const bravo = url.includes('host2.example.com');
    return route.fulfill({ json: [{
      stream_id: bravo ? 102 : 101,
      name: bravo ? 'Bravo Live' : 'Alpha Live',
      direct_source: `http://streams.example.com/${bravo ? 'b' : 'a'}.m3u8`,
    }] });
  });
}

test('a switch during a background refresh does not wait for its guide', async ({ page }) => {
  await seedRefreshAccounts(page);
  const live = (name: string, id: string) =>
    `#EXTM3U\n#EXTINF:-1 tvg-id="${id}" group-title="G",${name}\nhttp://streams.example.com/${id}.m3u8\n`;
  await page.route('**/get.php*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/x-mpegurl',
    body: route.request().url().includes('host2.example.com')
      ? live('Bravo Live', 'b')
      : live('Alpha Live', 'a'),
  }));
  let releaseGuide!: () => void;
  const guideGate = new Promise<void>(resolve => { releaseGuide = resolve; });
  await page.route('**/xmltv.php*', async (route) => {
    if (route.request().url().includes('host2.example.com')) {
      const now = Date.now();
      await route.fulfill({ status: 200, contentType: 'application/xml', body: `<tv>
<channel id="b"><display-name>Bravo Live</display-name></channel>
<programme channel="b" start="${xmltvTime(now - 3600_000)}" stop="${xmltvTime(now + 3600_000)}">
  <title>Bravo Show</title>
</programme>
</tv>` });
      return;
    }
    await guideGate;
    await route.fulfill({ status: 200, contentType: 'application/xml', body: '<tv></tv>' }).catch(() => {});
  });
  await routeLiveManifest(page);
  const events: string[] = [];
  page.on('console', (msg) => events.push(msg.text()));

  try {
    await page.goto('/');
    await liveLoaded(page);
    const channels = page.locator('.channel-main .channel-item');
    await expect(channels.filter({ hasText: 'Alpha Live' })).toHaveCount(1);
    await ageCachedPlaylist(page);
    events.length = 0;

    // Booted from the aged cache, the refresh runs in the background and
    // its guide tail waits on the stalled guide.
    await page.reload();
    await liveLoaded(page);
    await expect.poll(() => events.some(text =>
      text.includes('event=playlist.load.completed source=network'))).toBe(true);

    await openAccountMenu(page);
    await pickAccount(page, 'a2');
    await expect(channels.filter({ hasText: 'Bravo Live' })).toHaveCount(1);
    await expect(channels.filter({ hasText: 'Alpha Live' })).toHaveCount(0);
    // The new account's guide loads while the old one's is still stalled.
    await expect(channels.filter({ hasText: 'Bravo Live' }).locator('.channel-now'))
      .toHaveText('Bravo Show');
    expect(events.join('\n')).not.toContain('Failed to load EPG');
  } finally {
    releaseGuide();
  }
});

// Regression: the switch waited out the old account's whole Live catalog,
// which the background refresh fetched with no way to stop it.
test('a switch stops the background refresh\'s Live catalog download', async ({ page }) => {
  await seedRefreshAccounts(page);
  const live = (name: string, id: string) =>
    `#EXTM3U\n#EXTINF:-1 group-title="G",${name}\nhttp://streams.example.com/${id}.m3u8\n`;
  await page.route('**/get.php*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/x-mpegurl',
    body: route.request().url().includes('host2.example.com')
      ? live('Bravo Live', 'b')
      : live('Alpha Live', 'a'),
  }));
  let alphaCatalogs = 0;
  let releaseCatalog!: () => void;
  const catalogGate = new Promise<void>(resolve => { releaseCatalog = resolve; });
  await page.route('**/player_api.php*', async (route) => {
    const url = route.request().url();
    if (!url.includes('action=get_live_streams') || url.includes('host2.example.com')) {
      await route.fallback();
      return;
    }
    // The first boot loads; the background refresh after the reload stalls.
    if (++alphaCatalogs > 1) await catalogGate;
    await route.fallback();
  });
  await routeLiveManifest(page);
  const events: string[] = [];
  page.on('console', (msg) => events.push(msg.text()));

  try {
    await page.goto('/');
    await liveLoaded(page);
    const channels = page.locator('.channel-main .channel-item');
    await expect(channels.filter({ hasText: 'Alpha Live' })).toHaveCount(1);
    await ageCachedPlaylist(page);
    await page.reload();
    await liveLoaded(page);
    await expect.poll(() => alphaCatalogs).toBe(2);
    events.length = 0;

    await openAccountMenu(page);
    await pickAccount(page, 'a2');
    await expect(channels.filter({ hasText: 'Bravo Live' })).toHaveCount(1);
    await expect(channels.filter({ hasText: 'Alpha Live' })).toHaveCount(0);
    await expect.poll(() => events.join('\n')).toContain('event=playlist.load.aborted');
    expect(events.join('\n')).not.toContain('Automatic playlist refresh failed');
  } finally {
    releaseCatalog();
  }
});

// Regression: a preview of the old account's channel stopped with a
// "Source unavailable" toast once the switch reloaded Live.
test('a switch silently stops a preview of the old account\'s channel', async ({ page }) => {
  await seedTwoAccounts(page);
  const live = (name: string, id: string) =>
    `#EXTM3U\n#EXTINF:-1 group-title="G",${name}\nhttp://streams.example.com/${id}.m3u8\n`;
  await page.route('**/get.php*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/x-mpegurl',
    body: route.request().url().includes('host2.example.com')
      ? live('Bravo Live', 'b')
      : live('Alpha Live', 'a'),
  }));
  await page.addInitScript(() => {
    localStorage.setItem('iptv_live_preview', JSON.stringify(true));
    const toasts: string[] = [];
    (window as unknown as { toasts: string[] }).toasts = toasts;
    new MutationObserver(() => {
      const text = document.querySelector('.toast.visible')?.textContent;
      if (text && toasts[toasts.length - 1] !== text) toasts.push(text);
    }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  await routeLiveManifest(page);
  await page.goto('/');
  await liveLoaded(page);

  const preview = page.locator('#view-channels #live-preview');
  await page.locator('.channel-main .channel-item').filter({ hasText: 'Alpha Live' }).click();
  await expect(preview).toBeVisible();

  await openAccountMenu(page);
  await pickAccount(page, 'a2');
  await expect(page.locator('.channel-main .channel-item').filter({ hasText: 'Bravo Live' }))
    .toHaveCount(1);
  await expect(preview).toBeHidden();
  expect(await page.evaluate(() => (window as unknown as { toasts: string[] }).toasts))
    .not.toContain('Source unavailable');
});

// Regression: the switch waited out the background refresh's download of
// the account it was leaving.
test('a switch stops the background refresh of the account it leaves', async ({ page }) => {
  await seedRefreshAccounts(page);
  const live = (name: string, id: string) =>
    `#EXTM3U\n#EXTINF:-1 group-title="G",${name}\nhttp://streams.example.com/${id}.m3u8\n`;
  let alphaRequests = 0;
  let releaseAlpha!: () => void;
  const alphaGate = new Promise<void>(resolve => { releaseAlpha = resolve; });
  await page.route('**/get.php*', async (route) => {
    if (route.request().url().includes('host2.example.com')) {
      await route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: live('Bravo Live', 'b') });
      return;
    }
    // The first boot loads; the background refresh after the reload stalls.
    if (++alphaRequests > 1) await alphaGate;
    await route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: live('Alpha Live', 'a') })
      .catch(() => {});
  });
  await routeLiveManifest(page);
  const events: string[] = [];
  page.on('console', (msg) => events.push(msg.text()));

  try {
    await page.goto('/');
    await liveLoaded(page);
    const channels = page.locator('.channel-main .channel-item');
    await expect(channels.filter({ hasText: 'Alpha Live' })).toHaveCount(1);
    await ageCachedPlaylist(page);
    await page.reload();
    await liveLoaded(page);
    await expect.poll(() => alphaRequests).toBe(2);
    events.length = 0;

    await openAccountMenu(page);
    await pickAccount(page, 'a2');
    await expect(channels.filter({ hasText: 'Bravo Live' })).toHaveCount(1);
    await expect(channels.filter({ hasText: 'Alpha Live' })).toHaveCount(0);
    const logged = events.join('\n');
    expect(logged).toContain('event=playlist.load.aborted');
    expect(logged).not.toContain('Automatic playlist refresh failed');
    expect(logged).not.toContain('M3U stream load failed');
  } finally {
    releaseAlpha();
  }
});

// Regression: a switch that found the list overdue scheduled its refresh
// at once, but the refresh it stopped was still settling: the timer reused
// that dead refresh, which then put the next one a full interval away.
test('a switch onto an overdue list refreshes it though the stopped refresh is still settling', async ({ page }) => {
  await seedRefreshAccounts(page);
  const live = (name: string, id: string) =>
    `#EXTM3U\n#EXTINF:-1 group-title="G",${name}\nhttp://streams.example.com/${id}.m3u8\n`;
  let alphaRequests = 0;
  let bravoRequests = 0;
  let releaseAlpha!: () => void;
  const alphaGate = new Promise<void>(resolve => { releaseAlpha = resolve; });
  await page.route('**/get.php*', async (route) => {
    if (route.request().url().includes('host2.example.com')) {
      bravoRequests++;
      await route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: live('Bravo Live', 'b') });
      return;
    }
    // The first boot loads; the background refresh after the reload stalls.
    if (++alphaRequests > 1) await alphaGate;
    await route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: live('Alpha Live', 'a') })
      .catch(() => {});
  });
  await page.route('**/list.m3u', (route) =>
    route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: live('List Live', 'l') }));
  await page.addInitScript(() => {
    const sources = JSON.parse(localStorage.getItem('iptv_playlists') ?? '[]') as unknown[];
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'm1', name: 'List', url: 'http://host.example.com/list.m3u', source: 'url' },
      ...sources,
    ]));
    // Holds the worker's cancel, so the stopped refresh is still settling
    // when the switch's load finishes.
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, message: unknown, ...rest: unknown[]) {
      if ((message as { task?: unknown } | null)?.task === 'm3u.load.cancel') return;
      return (post as (...args: unknown[]) => void).call(this, message, ...rest);
    };
  });
  await routeLiveManifest(page);

  try {
    await page.goto('/');
    await liveLoaded(page);
    const channels = page.locator('.channel-main .channel-item');
    await expect(channels.filter({ hasText: 'Alpha Live' })).toHaveCount(1);
    await ageCachedPlaylist(page);
    await page.reload();
    await liveLoaded(page);
    await expect.poll(() => alphaRequests).toBe(2);

    await openAccountMenu(page);
    await pickAccount(page, 'a2');
    await expect(channels.filter({ hasText: 'Bravo Live' })).toHaveCount(1);
    await expect(channels.filter({ hasText: 'Alpha Live' })).toHaveCount(0);
    // Merged onto the aged List part, the new list is overdue at once.
    await expect.poll(() => bravoRequests).toBe(2);
  } finally {
    releaseAlpha();
  }
});

// Regression: a result detail opened from a resumed Search (its box closed by
// playback) kept Search's hold on the app worker after an account switch
// replaced the detail with the new account's browse.
test('switching accounts on a detail opened from Search lets the app worker go', async ({ page }) => {
  const lifecycle: Array<{ event: string; generation: number }> = [];
  page.on('console', (msg) => {
    const event = /event=worker\.lifecycle\.(created|terminated)/.exec(msg.text());
    const generation = /generation=(\d+)/.exec(msg.text());
    if (event && generation) lifecycle.push({ event: event[1], generation: Number(generation[1]) });
  });
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await holdVideoReady(page);
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'search');
  const input = page.locator('.tab-bar-search-input');
  await input.fill('movie');
  const tile = page.locator('#view-search .catalog-tile[data-stream-id="10"]');
  await expect(tile).toBeVisible();
  await input.press('ArrowDown');
  await tile.evaluate((el) => el.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true })));
  await page.keyboard.press('Enter');
  const play = page.locator('#view-movies .detail-btn-primary');
  await expect(play).toBeVisible();

  // After the OSD, Back leaves playback and then the detail to resume Search.
  await play.click();
  await expect(page.locator('#view-player')).toBeVisible();
  const back = () => page.evaluate(() => {
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 461, bubbles: true }));
  });
  await dismissPlayerOsd(page);
  await back();
  await expect(play).toBeVisible();
  await back();
  await expect(page.locator('#view-search')).toBeVisible();
  await tile.evaluate((el) => el.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true })));
  await page.keyboard.press('Enter');
  await expect(play).toBeVisible();
  await expect(page.locator('.tab-bar-search.expanded')).toHaveCount(0);

  // The resumed Search holds the worker it started.
  await expect.poll(() => lifecycle[lifecycle.length - 1]?.event).toBe('created');
  const held = lifecycle[lifecycle.length - 1].generation;
  await openAccountMenu(page);
  await pickAccount(page, 'a2');
  await expect(page.locator('#view-movies')).toContainText('Bravo Movie');
  await expect.poll(() => lifecycle.some(e => e.event === 'terminated' && e.generation === held)).toBe(true);
});

test('emptying the box after switching accounts on a Search result detail returns to where Search opened', async ({ page }) => {
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'search');
  const input = page.locator('.tab-bar-search-input');
  await input.fill('movie');
  const tile = page.locator('#view-search .catalog-tile[data-stream-id="10"]');
  await expect(tile).toBeVisible();
  await input.press('ArrowDown');
  await tile.evaluate((el) => el.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true })));
  await page.keyboard.press('Enter');
  await expect(page.locator('#view-movies .detail-btn-primary')).toBeVisible();
  await expect(page.locator('.tab-bar-search.expanded')).toHaveCount(1);

  await openAccountMenu(page);
  await pickAccount(page, 'a2');
  await expect(page.locator('#view-movies')).toContainText('Bravo Movie');
  await input.fill('');
  await expect(page.locator('#view-channels')).toBeVisible();
});

// Regression: switching accounts with Search open replayed its query once the
// new account's index came in, even after Search had closed, which opened it
// again offscreen to hold the worker.
test('closing Search before the switched-to account indexes opens it no more', async ({ page }) => {
  const lifecycle: Array<{ event: string; generation: number }> = [];
  page.on('console', (msg) => {
    const event = /event=worker\.lifecycle\.(created|terminated)/.exec(msg.text());
    const generation = /generation=(\d+)/.exec(msg.text());
    if (event && generation) lifecycle.push({ event: event[1], generation: Number(generation[1]) });
  });
  await seedTwoAccounts(page);
  await routeLiveManifest(page);
  await trackWorkerTasks(page);
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'search');
  const input = page.locator('.tab-bar-search-input');
  await input.fill('movie');
  await expect(page.locator('#view-search .catalog-tile[data-stream-id="10"]')).toBeVisible();

  // The new account's index waits; Search closes meanwhile.
  await holdSearchReplies(page);
  await openAccountMenu(page);
  await pickAccount(page, 'a2');
  await expect.poll(async () => (await workerTasks(page)).openSearch).toBeGreaterThan(0);
  await input.press('Escape');
  await expect(page.locator('.tab-bar-search.expanded')).toHaveCount(0);
  const before = (await workerTasks(page)).posted.length;
  await releaseSearchReplies(page);

  await expect.poll(async () => (await workerTasks(page)).openSearch).toBe(0);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const after = (await workerTasks(page)).posted.slice(before);
  expect(after.filter(task => task === 'search.index' || task === 'search.query')).toEqual([]);
  await expect.poll(() => lifecycle.filter(e => e.event === 'created')
    .filter(c => !lifecycle.some(e => e.event === 'terminated' && e.generation === c.generation)).length).toBe(0);
});
