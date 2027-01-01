import { test, expect, type Page, liveLoaded, NOW, pinClock } from './helpers';
import { routeFault } from './fixtures/fault-route';

const M3U = [
  '#EXTM3U',
  '#EXTINF:-1 tvg-id="ch1" group-title="News",Channel 1',
  'http://host.example.com:8080/live/u1/p1/101.ts',
].join('\n');
const EPG = `<?xml version="1.0" encoding="UTF-8"?><tv>
<channel id="ch1"><display-name>Channel 1</display-name></channel>
<programme channel="ch1" start="20240309100000 +0000" stop="20240309110000 +0000"><title>Earlier Show</title></programme>
<programme channel="ch1" start="20240309110000 +0000" stop="20240309130000 +0000"><title>Live Show</title></programme>
</tv>`;

function stableChannelKey(url: string): string {
  const stable = url.split('#')[0].split('?')[0];
  let hash = 0x811c9dc5;
  for (let i = 0; i < stable.length; i++) {
    hash ^= stable.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function key(page: Page, keyCode: number): Promise<void> {
  return page.evaluate(
    (code) => { document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: code, bubbles: true })); },
    keyCode,
  );
}

// liveArchive: the has_archive flag the panel lists for the program on air, if any.
async function setup(page: Page, hasArchive = true, liveArchive?: 0 | 1): Promise<void> {
  await pinClock(page);
  await page.route('**/get.php*', route =>
    route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: M3U }));
  await page.route('**/xmltv.php*', route =>
    route.fulfill({ status: 200, contentType: 'application/xml', body: EPG }));
  await page.route('**/player_api.php*', (route) => {
    const url = route.request().url();
    let body: unknown;
    if (url.includes('action=get_live_streams')) {
      body = [{ stream_id: 101, tv_archive: 1, tv_archive_duration: 7 }];
    } else if (url.includes('action=get_simple_data_table')) {
      body = {
        epg_listings: [{
          start_timestamp: 1709978400,
          stop_timestamp: 1709982000,
          has_archive: hasArchive ? 1 : 0,
        }, ...(liveArchive === undefined ? [] : [{
          start_timestamp: 1709982000,
          stop_timestamp: 1709989200,
          has_archive: liveArchive,
        }])],
      };
    } else {
      body = {
          user_info: { auth: 1, status: 'Active' },
          server_info: {
            timezone: 'Etc/GMT-2',
            timestamp_now: 1709985600,
            time_now: '2024-03-09 14:00:00',
          },
      };
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.route('**/timeshift/**', route =>
    route.fulfill({ status: 200, contentType: 'video/mp2t', body: '' }));
  await page.addInitScript(() => {
    localStorage.setItem('iptv_playlists', JSON.stringify([{
      id: 'x1',
      name: 'Account 1',
      url: 'http://host.example.com:8080',
      source: 'xtream',
      xtream: { username: 'u1', password: 'p1' },
    }]));
    localStorage.setItem('iptv_tz_mode', JSON.stringify('device'));
  });
}

test('plays an archived Xtream program through the provider timeshift endpoint', async ({ page }) => {
  await setup(page);
  await page.goto('/');
  await liveLoaded(page);

  const archiveRequest = page.waitForRequest(request =>
    request.url().includes('action=get_simple_data_table'));
  await key(page, 403); // RED opens the Guide
  await expect(page.locator('#view-epg')).toBeVisible();
  await expect(page.locator('#epg-programmes [data-prog-idx="0"]')).toContainText('Earlier Show');
  await archiveRequest;

  const timeshiftRequest = page.waitForRequest(request => request.url().includes('/timeshift/'));
  await key(page, 39); // RIGHT focuses programs
  await key(page, 13); // ENTER plays the selected archived program

  await expect(page.locator('#view-player')).toBeVisible();
  expect((await timeshiftRequest).url()).toBe(
    'http://host.example.com:8080/timeshift/u1/p1/60/2024-03-09:12-00/101.ts',
  );
});

test('blocks an Xtream program whose archive recording is unavailable', async ({ page }) => {
  await setup(page, false);
  await page.goto('/');
  await liveLoaded(page);

  const archiveResponse = page.waitForResponse(response =>
    response.url().includes('action=get_simple_data_table'));
  await key(page, 403);
  await expect(page.locator('#view-epg')).toBeVisible();
  await expect(page.locator('#epg-programmes [data-prog-idx="0"]')).toContainText('Earlier Show');
  await archiveResponse;
  await key(page, 39);
  await key(page, 13);

  await expect(page.locator('#view-epg')).toBeVisible();
  await expect(page.locator('#view-player')).toBeHidden();
  await expect(page.locator('.toast.visible')).toHaveText("This program isn't available for catch-up.");
});

for (const liveArchive of [1, 0] as const) {
  test(`starts the program on air over though the panel lists has_archive ${liveArchive} for it`, async ({ page }) => {
    await setup(page, true, liveArchive);
    await page.goto('/');
    await liveLoaded(page);
    await key(page, 403);
    await expect(page.locator('#view-epg')).toBeVisible();
    await expect(page.locator('#epg-programmes [data-prog-idx="1"]')).toContainText('Live Show');
    await key(page, 39);
    await key(page, 40); // Live Show, on air
    await key(page, 13);
    const prompt = page.locator('.catchup-resume-prompt:not(.hidden)');
    await expect(prompt.locator('.catchup-resume-btn')).toHaveText(['Watch live', 'Start over', 'Cancel']);

    // Still being recorded: the archive is asked from the start up to now.
    const timeshiftRequest = page.waitForRequest(request => request.url().includes('/timeshift/'));
    await key(page, 39);
    await key(page, 13);
    expect((await timeshiftRequest).url()).toBe(
      'http://host.example.com:8080/timeshift/u1/p1/60/2024-03-09:13-00/101.ts',
    );
  });
}

test('resumes Xtream Catch-up directly from Recently Watched', async ({ page }) => {
  await setup(page);
  // Keep the empty TS body from triggering a retry before the metadata event.
  await routeFault(page, '**/timeshift/**', { hang: true });
  await page.addInitScript((seed) => {
    const expiredEnd = seed.now - 7 * 86400 * 1000;
    const expiredStart = expiredEnd - 3600 * 1000;
    localStorage.setItem('iptv_catchup_progress', JSON.stringify({
      [`${seed.channelKey}|${expiredStart}`]: {
        channelKey: seed.channelKey, progStart: expiredStart, progEnd: expiredEnd,
        title: 'Expired Show', description: '', icon: '', position: 600, duration: 3600,
        updatedAt: seed.now - 1, completed: false, expiresAt: seed.now,
      },
      [`${seed.channelKey}|${seed.start}`]: {
        channelKey: seed.channelKey,
        progStart: seed.start,
        progEnd: seed.end,
        title: 'Earlier Show',
        description: '',
        icon: '',
        position: 1800,
        duration: 3600,
        updatedAt: seed.now,
        completed: false,
        expiresAt: seed.end + 7 * 86400 * 1000,
      },
    }));
  }, {
    channelKey: stableChannelKey('http://host.example.com:8080/live/u1/p1/101.ts'),
    start: Date.parse('2024-03-09T10:00:00Z'),
    end: Date.parse('2024-03-09T11:00:00Z'),
    now: NOW.getTime(),
  });
  await page.goto('/');
  await liveLoaded(page);
  await page.locator('[data-group="builtin:recently-watched"]').click();
  await expect(page.locator('.recent-catchup')).toHaveCount(1);
  await expect(page.locator('.recent-catchup')).toContainText('Earlier Show');

  const archiveRequest = page.waitForRequest(request =>
    request.url().includes('action=get_simple_data_table'));
  const timeshiftRequest = page.waitForRequest(request => request.url().includes('/timeshift/'));
  await page.locator('.recent-catchup').click();

  await archiveRequest;
  expect((await timeshiftRequest).url()).toBe(
    'http://host.example.com:8080/timeshift/u1/p1/60/2024-03-09:12-00/101.ts',
  );
  await expect(page.locator('#view-player')).toBeVisible();
  await expect(page.locator('.catchup-resume-prompt')).toHaveCount(0);
  const position = await page.locator('#video-player').evaluate((video: HTMLVideoElement) => {
    // The empty TS response has no seekable ranges. Capture the seek the player requests.
    Object.defineProperties(video, {
      duration: { configurable: true, value: 3600 },
      currentTime: { configurable: true, writable: true, value: 0 },
    });
    video.dispatchEvent(new Event('loadedmetadata'));
    return video.currentTime;
  });
  expect(position).toBe(1800);
});
