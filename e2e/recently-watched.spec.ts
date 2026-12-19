import {
  dismissPlayerOsd,
  liveLoaded,
  test,
  expect,
  type Page,
  enterTab,
  LIVE_MANIFEST,
  readUserDataStore,
  neuterVideo,
  NOW,
  pinClock,
  startClock,
  runTimers,
  holdClock,
  CONFIG,
} from './helpers';

const LIVE_URL = 'http://host/b.m3u8';
const CATCHUP_CHANNEL_URL = 'http://host/a.m3u8';
const CATCHUP_URL = 'http://host/catchup.m3u8?start={utc}&end={utcend}';
const PROGRAM_START = Date.parse('2024-03-09T10:00:00Z');
const PROGRAM_END = Date.parse('2024-03-09T11:00:00Z');

const M3U = [
  '#EXTM3U',
  '#EXTINF:-1 tvg-id="ch1" group-title="Group 1" catchup="default" ' +
    `catchup-source="${CATCHUP_URL}" catchup-days="7",Channel Alpha`,
  CATCHUP_CHANNEL_URL,
  '#EXTINF:-1 tvg-id="ch2" group-title="Group 2",Channel Bravo',
  LIVE_URL,
].join('\n');

function stableChannelKey(url: string): string {
  const stable = url.split('#')[0].split('?')[0];
  let hash = 0x811c9dc5;
  for (let i = 0; i < stable.length; i++) {
    hash ^= stable.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// `runClock`: start the clock, for a test that runs the app's timers itself.
async function setup(page: Page, seedHistory = true, runClock = false): Promise<void> {
  await (runClock ? startClock(page) : pinClock(page));
  await page.route('**/playlist.m3u', route =>
    route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: M3U }));
  await page.route('**/*.m3u8*', route =>
    route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: LIVE_MANIFEST }));
  await page.addInitScript((seed) => {
    localStorage.setItem('iptv_playlists', JSON.stringify([{
      id: 'p1',
      name: 'Playlist 1',
      url: 'http://host/playlist.m3u',
      source: 'url',
    }]));
    if (!seed.seedHistory) return;
    localStorage.setItem('iptv_recently_watched_live', JSON.stringify([{
      channelKey: seed.liveKey,
      updatedAt: seed.now - 2000,
    }]));
    localStorage.setItem('iptv_catchup_progress', JSON.stringify({
      [`${seed.catchupKey}|${seed.start}`]: {
        channelKey: seed.catchupKey,
        progStart: seed.start,
        progEnd: seed.end,
        title: 'Program Alpha',
        description: 'Summary',
        icon: '',
        position: 1800,
        duration: 3600,
        updatedAt: seed.now - 1000,
        completed: false,
        expiresAt: seed.end + 7 * 86400 * 1000,
      },
    }));
    localStorage.setItem('iptv_resume', JSON.stringify({
      'x1|vod|m1': {
        accountId: 'x1',
        kind: 'vod',
        itemId: 'm1',
        name: 'Movie Alpha',
        poster: '',
        ext: 'mp4',
        position: 600,
        duration: 3600,
        updatedAt: seed.now,
      },
    }));
  }, {
    liveKey: stableChannelKey(LIVE_URL),
    catchupKey: stableChannelKey(CATCHUP_CHANNEL_URL),
    start: PROGRAM_START,
    end: PROGRAM_END,
    now: NOW.getTime(),
    seedHistory,
  });
}

async function openRecentlyWatched(page: Page): Promise<void> {
  await page.goto('/');
  await liveLoaded(page);
  await page.locator('[data-group="builtin:recently-watched"]').click();
}

test('mixes live and resumable Catch-up rows in recency order', async ({ page }) => {
  await setup(page);
  await openRecentlyWatched(page);

  const rows = page.locator('.channel-main .recent-item');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveClass(/recent-catchup/);
  await expect(rows.nth(0)).toContainText('Program Alpha');
  await expect(rows.nth(0)).toContainText('Resume at 30:00');
  await expect(rows.nth(1)).toHaveClass(/recent-live/);
  await expect(rows.nth(1)).toContainText('Channel Bravo');
  const band = page.locator('.channel-focus-band');
  for (const row of [rows.first(), rows.last()]) {
    await row.hover();
    await expect(row).toHaveClass(/\bfocused\b/);
    await expect(band).toHaveCSS('opacity', '1');
    await expect.poll(() => band.boundingBox()).toEqual(await row.boundingBox());
  }
  // Sample the frame that changes focus, not the settled position after a slide.
  await rows.first().evaluate(row => {
    const observer = new MutationObserver(() => {
      if (!row.classList.contains('focused')) return;
      observer.disconnect();
      const target = row.getBoundingClientRect();
      const ring = document.querySelector('.channel-focus-band')!.getBoundingClientRect();
      row.setAttribute('data-aligned-on-focus', String(target.top === ring.top && target.height === ring.height));
    });
    observer.observe(row, { attributes: true, attributeFilter: ['class'] });
  });
  await page.keyboard.press('ArrowUp');
  await expect(rows.first()).toHaveAttribute('data-aligned-on-focus', 'true');
});

test('adds a live channel only after confirmed playback', async ({ page }) => {
  // The fake stream never buffers: left to load, the video's own waiting
  // events would cancel the confirmation the test's playing event starts.
  await neuterVideo(page);
  await setup(page, false, true);
  await page.goto('/');
  await liveLoaded(page);

  const manifestResponse = page.waitForResponse(response => response.url().includes('/b.m3u8'));
  await page.locator('.channel-item').filter({ hasText: 'Channel Bravo' }).click();
  await expect(page.locator('#view-player')).toBeVisible();
  await manifestResponse;
  // Held, so only runTimers moves the confirmation toward its moment.
  await holdClock(page);
  await page.evaluate(() => {
    const video = document.querySelector<HTMLVideoElement>('#video-player')!;
    Object.defineProperty(video, 'paused', { configurable: true, get: () => false });
    video.dispatchEvent(new Event('playing'));
  });
  await runTimers(page, CONFIG.RECENTLY_WATCHED.LIVE_CONFIRM_MS - 1);
  expect(await readUserDataStore(page, 'recently-watched')).toEqual([]);
  await runTimers(page, 1);
  await expect.poll(async () => (await readUserDataStore(page, 'recently-watched')).length).toBe(1);

  await dismissPlayerOsd(page);
  await page.keyboard.press('Escape');
  await page.locator('[data-group="builtin:recently-watched"]').click();
  await expect(page.locator('.recent-live')).toContainText('Channel Bravo');
});

test('starts live and resumes Catch-up directly from Recently Watched', async ({ page }) => {
  await setup(page);
  await openRecentlyWatched(page);

  const liveRequest = page.waitForRequest(request => request.url().includes('/b.m3u8'));
  await page.locator('.recent-live').click();
  await expect(page.locator('#view-player')).toBeVisible();
  await liveRequest;

  await dismissPlayerOsd(page);
  await page.keyboard.press('Escape');
  await liveLoaded(page);
  const catchupRequest = page.waitForRequest(request =>
    request.url().includes('/catchup.m3u8') &&
    request.url().includes(`start=${String(PROGRAM_START / 1000)}`));
  await page.locator('.recent-catchup').click();

  await expect(page.locator('#view-player')).toBeVisible();
  await catchupRequest;
  await expect(page.locator('.catchup-resume-prompt')).toHaveCount(0);
});

test('clears Recently Watched without clearing VOD resume', async ({ page }) => {
  await setup(page);
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'settings');

  await page.locator('#clear-recently-watched').click();
  await expect(page.locator('.confirmation-prompt')).toBeVisible();
  await page.locator('[data-confirm-action="confirm"]').click();
  await expect(page.locator('.toast.visible')).toHaveText('Recently Watched cleared');

  const live = await readUserDataStore(page, 'recently-watched');
  const progress = await readUserDataStore<{ name?: string }>(page, 'playback-progress');
  expect(live).toEqual([]);
  expect(progress.some(record => record.key.startsWith('catchup:'))).toBe(false);
  expect(progress.find(record => record.key.startsWith('resume:'))?.value.name)
    .toBe('Movie Alpha');
});

test('filters Recently Watched by the selected playlist', async ({ page }) => {
  await page.route('**/p1.m3u', route => route.fulfill({
    status: 200,
    contentType: 'application/x-mpegurl',
    body: '#EXTM3U\n#EXTINF:-1 group-title="Group 1",Channel Alpha\nhttp://host/a.m3u8',
  }));
  await page.route('**/p2.m3u', route => route.fulfill({
    status: 200,
    contentType: 'application/x-mpegurl',
    body: '#EXTM3U\n#EXTINF:-1 group-title="Group 2",Channel Bravo\nhttp://host/b.m3u8',
  }));
  await page.addInitScript((keys) => {
    localStorage.setItem('iptv_playlists', JSON.stringify([
      { id: 'p1', name: 'Playlist 1', url: 'http://host/p1.m3u', source: 'url' },
      { id: 'p2', name: 'Playlist 2', url: 'http://host/p2.m3u', source: 'url' },
    ]));
    localStorage.setItem('iptv_recently_watched_live', JSON.stringify([
      { channelKey: keys.bravo, updatedAt: 2000 },
      { channelKey: keys.alpha, updatedAt: 1000 },
    ]));
  }, {
    alpha: stableChannelKey(CATCHUP_CHANNEL_URL),
    bravo: stableChannelKey(LIVE_URL),
  });

  await page.goto('/');
  await liveLoaded(page);
  await page.locator('[data-playlist="p1"]').click();
  await page.locator('[data-group="builtin:recently-watched"]').click();

  await expect(page.locator('.recent-item')).toHaveCount(1);
  await expect(page.locator('.recent-item')).toContainText('Channel Alpha');
  await expect(page.locator('.recent-item')).not.toContainText('Channel Bravo');
  await expect(page.locator('[data-group="builtin:recently-watched"] .group-count')).toHaveText('1');
});
