import {
  dismissPlayerOsd,
  liveLoaded,
  expect,
  enterTab,
  fakePhoneSetup,
  holdClock,
  routeLiveManifest,
  routePlaylist,
  SAMPLE_M3U,
  seedPlaylist,
  startClock,
  test,
} from './helpers';

test('disabling every M3U source hides channels until the source is enabled again', async ({
  page,
}) => {
  await routePlaylist(page);
  await routeLiveManifest(page);
  await seedPlaylist(page);
  await page.goto('/');
  await expect(page.locator('.channel-main .channel-item')).toHaveCount(2);

  await enterTab(page, 'settings');
  const sourceToggle = page.locator('#playlist-entries .source-toggle');
  await sourceToggle.hover();
  await expect(sourceToggle).toHaveClass(/focused/);
  await expect(sourceToggle).toHaveCSS('transform', 'none');
  const alignment = await page.evaluate(() => {
    const toggle = document.querySelector('#playlist-entries .source-toggle')!
      .getBoundingClientRect();
    const remove = document.querySelector('#playlist-entries .remove-playlist')!
      .getBoundingClientRect();
    return {
      topDelta: toggle.top - remove.top,
      heightDelta: toggle.height - remove.height,
    };
  });
  expect(alignment.topDelta).toBe(0);
  expect(alignment.heightDelta).toBe(0);

  const remove = page.locator('#playlist-entries .remove-playlist');
  await remove.hover();
  await expect(remove).toHaveClass(/focused/);
  const focusColors = await remove.evaluate((button) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--danger)';
    document.body.appendChild(probe);
    const danger = getComputedStyle(probe).color;
    probe.style.color = 'var(--focus-ring)';
    const accent = getComputedStyle(probe).color;
    probe.remove();
    return {
      border: getComputedStyle(button).borderColor,
      danger,
      accent,
    };
  });
  expect(focusColors.border).toBe(focusColors.danger);
  expect(focusColors.border).not.toBe(focusColors.accent);
  await expect(remove).toHaveCSS('background-color', focusColors.danger);

  await sourceToggle.click();
  await page.locator('#save-settings').click();

  await liveLoaded(page);
  await expect(page.locator('.channel-main .channel-item')).toHaveCount(0);
  await expect(page.locator('.empty-state'))
    .toContainText('No sources are enabled. Enable one in Settings.');
  await expect.poll(() => page.evaluate(() => {
    const sources = JSON.parse(localStorage.getItem('iptv_playlists') || '[]');
    return sources[0]?.enabled;
  })).toBe(false);

  await enterTab(page, 'settings');
  await page.locator('#playlist-entries .source-toggle').click();
  await page.locator('#save-settings').click();

  await liveLoaded(page);
  await expect(page.locator('.channel-main .channel-item')).toHaveCount(2);
  await expect.poll(() => page.evaluate(() => {
    const sources = JSON.parse(localStorage.getItem('iptv_playlists') || '[]');
    return 'enabled' in sources[0];
  })).toBe(false);
});

test('disabling the only Xtream account hides its sections until re-enabled', async ({
  page,
}) => {
  await page.route('**/get.php*', route => route.fulfill({
    status: 200,
    contentType: 'application/x-mpegurl',
    body: SAMPLE_M3U,
  }));
  await page.route('**/xmltv.php*', route => route.fulfill({
    status: 200,
    contentType: 'application/xml',
    body: '<tv></tv>',
  }));
  await page.route('**/player_api.php*', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: '{}',
  }));
  await routeLiveManifest(page);
  await page.addInitScript(() => {
    localStorage.setItem('iptv_playlists', JSON.stringify([{
      id: 'x1',
      name: 'Account 1',
      url: 'http://host.example.com:8080',
      source: 'xtream',
      xtream: { username: 'u1', password: 'p1' },
    }]));
  });
  await page.goto('/');
  await expect(page.locator('[data-section="movies"]')).toBeVisible();
  await expect(page.locator('[data-section="series"]')).toBeVisible();
  await expect(page.locator('.account-avatar')).toBeVisible();

  await enterTab(page, 'settings');
  await page.locator('#xtream-entries .source-toggle').click();
  await page.locator('#save-settings').click();

  await liveLoaded(page);
  await expect(page.locator('[data-section="movies"]')).toHaveCount(0);
  await expect(page.locator('[data-section="series"]')).toHaveCount(0);
  await expect(page.locator('.account-avatar')).toHaveCount(0);

  await enterTab(page, 'settings');
  await page.locator('#xtream-entries .source-toggle').click();
  await page.locator('#save-settings').click();

  await liveLoaded(page);
  await expect(page.locator('[data-section="movies"]')).toBeVisible();
  await expect(page.locator('[data-section="series"]')).toBeVisible();
  await expect(page.locator('.account-avatar')).toBeVisible();
});

test('a phone turning off the playing source stops playback and closes its panels', async ({
  page,
}) => {
  const phone = await fakePhoneSetup(page);
  await startClock(page);
  await routePlaylist(page);
  await routeLiveManifest(page);
  await seedPlaylist(page);
  await page.goto('/');
  await liveLoaded(page);
  await page.keyboard.press('Enter');
  await expect(page.locator('#view-player')).toBeVisible();
  const loaded = (): Promise<boolean> => page.evaluate(() => {
    const video = document.querySelector<HTMLVideoElement>('#video-player')!;
    return video.hasAttribute('src') || !!video.querySelector('source');
  });
  await expect.poll(loaded).toBe(true);
  await dismissPlayerOsd(page);
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('#player-sidebar')).toBeVisible();
  // Inside the sidebar's auto-hide, which would otherwise close it.
  await holdClock(page);

  await phone([{ id: 1, type: 'set-source-enabled', sourceId: 'p1', enabled: false }]);
  await expect(page.locator('.empty-state'))
    .toContainText('No sources are enabled. Enable one in Settings.');
  await expect(page.locator('#view-player')).toBeHidden();
  await expect.poll(loaded).toBe(false);

  await phone([{ id: 2, type: 'set-source-enabled', sourceId: 'p1', enabled: true }]);
  await expect(page.locator('.channel-main .channel-item')).toHaveCount(2);
  await expect.poll(loaded).toBe(false);
  // A sidebar left open in the stopped player must not keep the keys.
  const focused = page.locator('.channel-main .channel-item.focused');
  await expect(focused).toContainText('Channel One');
  await page.keyboard.press('ArrowDown');
  await expect(focused).toContainText('Channel Two');
  await page.keyboard.press('Enter');
  await expect(page.locator('#view-player')).toBeVisible();
  await expect(page.locator('#player-sidebar')).not.toHaveClass(/(^|\s)visible(\s|$)/);
});
