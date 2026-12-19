import {
  dismissPlayerOsd,
  liveLoaded,
  afterQueuedTasks,
  enterTab,
  test,
  expect,
  routeLiveManifest,
  routePlaylist,
  seedPlaylist,
  PLAYLIST_URL,
  SAMPLE_M3U,
  type Page,
  startClock,
  runTimers,
  ageCachedPlaylist,
} from './helpers';

interface StartupProbe {
  starts: number;
  channelsAtStart: boolean[];
  subscriptions: number;
  subscriptionCancellations: number;
  activities: Array<{ name: string; method: string; replace: boolean }>;
}

async function installStartupHarness(
  page: Page,
  options: { visibility?: DocumentVisibilityState; devMode?: boolean } = {},
): Promise<void> {
  await page.route('http://127.0.0.1:9999/setup-state', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"updated":true}' }));
  await page.addInitScript(({ initialVisibility, devMode }) => {
    type Cb = (resp: unknown) => void;
    type LunaParameters = {
      activity?: { name?: string; callback?: { method?: string } };
      replace?: boolean;
    };
    const probe: StartupProbe = {
      starts: 0,
      channelsAtStart: [],
      subscriptions: 0,
      subscriptionCancellations: 0,
      activities: [],
    };
    const pendingStarts: Cb[] = [];
    let visibility = initialVisibility;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });

    const win = window as unknown as {
      __startupProbe__?: StartupProbe;
      __releaseServiceStart__?: (response?: unknown) => void;
      __uploadChanged__?: () => void;
      __showApp__?: () => void;
      __hideApp__?: () => void;
      PalmServiceBridge?: unknown;
    };
    win.__startupProbe__ = probe;
    win.__releaseServiceStart__ = (response?: unknown) => {
      for (const callback of pendingStarts.splice(0)) {
        callback(response ?? { running: true, port: 9999 });
      }
    };
    win.__showApp__ = () => {
      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    };
    win.__hideApp__ = () => {
      visibility = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    };
    class FakePalmServiceBridge {
      onservicecallback: ((message: string) => void) | null = null;
      private subscription = false;
      private cancelled = false;

      private respond(response: unknown): void {
        setTimeout(() => {
          if (!this.cancelled) this.onservicecallback?.(JSON.stringify(response));
        }, 0);
      }

      call(uri: string, payload: string): void {
        const method = uri.slice(uri.lastIndexOf('/') + 1);
        const parameters = JSON.parse(payload) as LunaParameters;
        this.subscription = method === 'serviceEvents';
        if (method === 'start') {
          probe.starts++;
          probe.channelsAtStart.push(
            document.querySelector('#view-channels .channel-item') !== null);
          pendingStarts.push((response) => this.respond(response));
        } else if (method === 'serviceEvents') {
          probe.subscriptions++;
          win.__uploadChanged__ = () => this.respond({ event: 'uploads-changed' });
          this.respond({ subscribed: true });
        } else if (method === 'getDevMode') {
          this.respond({ devmode: devMode });
        } else if (method === 'create') {
          const activity = parameters.activity;
          probe.activities.push({
            name: activity?.name ?? '',
            method: activity?.callback?.method ?? '',
            replace: parameters.replace === true,
          });
          this.respond({ returnValue: true });
        } else if (method !== 'stop') {
          this.respond({ returnValue: false, errorText: `unmocked method: ${method}` });
        }
      }

      cancel(): void {
        if (this.cancelled) return;
        this.cancelled = true;
        if (this.subscription) probe.subscriptionCancellations++;
      }
    }
    win.PalmServiceBridge = FakePalmServiceBridge;
  }, {
    initialVisibility: options.visibility ?? 'visible',
    devMode: options.devMode ?? false,
  });
}

async function releaseServiceStart(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __releaseServiceStart__: () => void })
      .__releaseServiceStart__();
  });
}

async function startupProbe(page: Page): Promise<StartupProbe> {
  return page.evaluate(() =>
    (window as unknown as { __startupProbe__: StartupProbe }).__startupProbe__);
}

test('channels render while service startup is pending without duplicate work', async ({ page }) => {
  let uploadLists = 0;
  await page.route('http://127.0.0.1:9999/uploads', (route) => {
    uploadLists++;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: '[]',
    });
  });
  await routePlaylist(page);
  await seedPlaylist(page);
  await installStartupHarness(page, { visibility: 'hidden' });
  await startClock(page);

  await page.goto('/');
  await liveLoaded(page);
  expect(await startupProbe(page)).toMatchObject({
    starts: 1,
    channelsAtStart: [true],
    subscriptions: 0,
  });

  await page.evaluate(() => {
    (window as unknown as { __showApp__: () => void }).__showApp__();
  });
  expect(await startupProbe(page)).toMatchObject({ starts: 1, subscriptions: 0 });

  await releaseServiceStart(page);
  await expect.poll(async () => (await startupProbe(page)).subscriptions).toBe(1);
  await expect.poll(() => uploadLists).toBe(1);
  // A duplicate start or upload list would have followed by now.
  await runTimers(page, 250);
  expect(await startupProbe(page)).toMatchObject({ starts: 1, subscriptions: 1 });
  expect(uploadLists).toBe(1);
});

test('service event subscription is replaced across background restarts', async ({ page }) => {
  await page.route('http://127.0.0.1:9999/uploads', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await routePlaylist(page);
  await seedPlaylist(page);
  await installStartupHarness(page);

  await page.goto('/');
  await expect.poll(async () => (await startupProbe(page)).starts).toBe(1);
  await releaseServiceStart(page);
  await expect.poll(async () => (await startupProbe(page)).subscriptions).toBe(1);

  await page.evaluate(() => {
    (window as unknown as { __hideApp__: () => void }).__hideApp__();
  });
  await expect.poll(async () =>
    (await startupProbe(page)).subscriptionCancellations).toBe(1);

  await page.evaluate(() => {
    (window as unknown as { __showApp__: () => void }).__showApp__();
  });
  await expect.poll(async () => (await startupProbe(page)).starts).toBe(2);
  await releaseServiceStart(page);
  await expect.poll(async () => (await startupProbe(page)).subscriptions).toBe(2);
  expect(await startupProbe(page)).toMatchObject({
    subscriptionCancellations: 1,
  });
});

test('a quick trip to the background during service startup starts the service again', async ({ page }) => {
  await page.route('http://127.0.0.1:9999/uploads', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await routePlaylist(page);
  await seedPlaylist(page);
  await installStartupHarness(page);

  await page.goto('/');
  await expect.poll(async () => (await startupProbe(page)).starts).toBe(1);
  await page.evaluate(() => {
    const win = window as unknown as { __hideApp__: () => void; __showApp__: () => void };
    win.__hideApp__();
    win.__showApp__();
  });
  expect((await startupProbe(page)).starts).toBe(1);

  // The stop closed the server the first start was binding.
  await page.evaluate(() => {
    (window as unknown as { __releaseServiceStart__: (r?: unknown) => void })
      .__releaseServiceStart__({ running: false, error: 'stopped' });
  });
  await expect.poll(async () => (await startupProbe(page)).starts).toBe(2);
  await releaseServiceStart(page);
  await expect.poll(async () => (await startupProbe(page)).subscriptions).toBe(1);
});

const uploadsUrl = 'http://127.0.0.1:9999/uploads';
const upload = { id: 'ch3', name: 'Playlist 3', count: 1, createdAt: 1, url: `${uploadsUrl}/ch3.m3u` };

async function startWithUploads(page: Page, seed = true): Promise<void> {
  if (seed) {
    await routePlaylist(page);
    await seedPlaylist(page);
  }
  await installStartupHarness(page);
  await page.route(uploadsUrl, route => route.fulfill({ json: [] }));
  await page.route(upload.url, route => route.fulfill({ body: '#EXTM3U\n#EXTINF:-1,Charlie\nhttp://host/c' }));
  await page.goto('/');
  if (seed) await liveLoaded(page);
  else await expect(page.locator('#view-settings')).toBeVisible();
  await expect.poll(async () => (await startupProbe(page)).starts).toBe(1);
  const ready = page.waitForResponse(uploadsUrl);
  await releaseServiceStart(page);
  await ready;
  await expect.poll(async () => (await startupProbe(page)).subscriptions).toBe(1);
}

async function pushUpload(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as { __uploadChanged__: () => void }).__uploadChanged__());
}

async function pushAndReload(page: Page): Promise<void> {
  const reloaded = page.waitForEvent('console', m => m.text().includes('[App] loadData:'));
  await pushUpload(page);
  await reloaded;
}

async function replaceUpload(page: Page, revision: number, body?: string): Promise<void> {
  const entries = body ? [{ ...upload, createdAt: revision, count: body.split('#EXTINF').length - 1 }] : [];
  await page.route(uploadsUrl, route => route.fulfill({ json: entries }));
  if (body) await page.route(upload.url, route => route.fulfill({ body: `#EXTM3U\n${body}` }));
  await pushAndReload(page);
}

const longUpload = Array.from({ length: 100 }, (_, i) =>
  `#EXTINF:-1 group-title="Group ${i}",Row ${i}\nhttp://host/row/${i}`).join('\n');

test('an upload keeps a deep Guide search result selected and in view', async ({ page }) => {
  await startWithUploads(page);
  await replaceUpload(page, 1, longUpload);
  await enterTab(page, 'epg');
  const search = page.locator('.epg-search-input');
  await search.fill('Row');
  await expect(search).toHaveAttribute('data-search-pending', 'false');
  await search.press('Enter');
  for (let i = 0; i < 49; i++) await page.keyboard.press('ArrowDown');
  const selected = page.locator('.epg-channel-item.selected.focused .epg-ch-name');
  await expect(selected).toBeInViewport();
  const name = await selected.innerText();
  await replaceUpload(page, 2, `${longUpload}\n#EXTINF:-1,Charlie\nhttp://host/c`);
  await expect(search).toHaveAttribute('data-search-pending', 'false');
  await expect(selected).toHaveText(name);
  await expect(selected).toBeInViewport();
});

for (const view of ['Guide', 'sidebar']) {
  test(`the ${view} keeps the browsed source when another upload precedes it`, async ({ page }) => {
    const sidebar = view === 'sidebar';
    if (sidebar) {
      await openSidebarWithUpload(page);
    } else {
      await startWithUploads(page);
      await replaceUpload(page, 1, '#EXTINF:-1,Charlie\nhttp://host/c');
      await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 403, bubbles: true })));
      await expect(page.locator('#view-epg')).toBeVisible();
      await page.keyboard.press('ArrowUp');
    }
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    const focused = page.locator(sidebar ? '.sidebar-tab.focused' : '#epg-playlists .playlist-tab.focused');
    await expect(focused).toHaveText(upload.name);
    const extra = { ...upload, id: 'ch4', name: 'Playlist 4', createdAt: 2, url: `${uploadsUrl}/ch4.m3u` };
    await page.route(extra.url, route => route.fulfill({ body: '#EXTM3U\n#EXTINF:-1,Delta\nhttp://host/d' }));
    await page.route(uploadsUrl, route => route.fulfill({ json: [extra, upload] }));
    await pushAndReload(page);
    await expect(focused).toHaveText(upload.name);
  });
}

test('the open Guide group menu follows the browsed group on upload', async ({ page }) => {
  await startWithUploads(page);
  const zone = '#EXTINF:-1 group-title="Zone",Charlie\nhttp://host/c';
  await replaceUpload(page, 1, zone);
  await enterTab(page, 'epg');
  await page.locator('[data-epg-group-toggle]').click();
  const groups = page.locator('.epg-group-option');
  const count = await groups.count();
  for (let i = 1; i < count; i++) await page.keyboard.press('ArrowDown');
  const focused = page.locator('.epg-group-option.focused');
  await expect(focused).toContainText('Zone');
  await replaceUpload(page, 2, `#EXTINF:-1 group-title="Extra",Delta\nhttp://host/d\n${zone}`);
  await expect(focused).toContainText('Zone');
  await replaceUpload(page, 3);
  await expect(focused).toHaveAttribute('data-epg-group', 'builtin:all');
});

test('the Guide follows the selected channel when an upload reorders it', async ({ page }) => {
  await startWithUploads(page);
  const alpha = '#EXTINF:-1,Alpha\nhttp://host/a';
  const bravo = '#EXTINF:-1,Bravo\nhttp://host/b';
  await replaceUpload(page, 1, `${alpha}\n${bravo}`);
  await enterTab(page, 'epg');
  await page.locator('.epg-channel-item').filter({ hasText: 'Bravo' }).click();
  const selected = page.locator('.epg-channel-item.selected');
  await expect(selected).toContainText('Bravo');
  await replaceUpload(page, 2, `${bravo}\n${alpha}`);
  await expect(selected).toContainText('Bravo');
  await expect(page.locator('.epg-channel-pane-header .epg-page-info')).toContainText('Bravo');
});

async function openSidebarWithUpload(page: Page): Promise<void> {
  await routeLiveManifest(page);
  await startWithUploads(page);
  await replaceUpload(page, 1, '#EXTINF:-1 group-title="Zone",Charlie\nhttp://host/c');
  await page.keyboard.press('Enter');
  await expect(page.locator('#view-player')).toBeVisible();
  await dismissPlayerOsd(page);
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('.sidebar-ch-item.focused')).toContainText('Channel One');
}

test('removing the selected sidebar source shows the remaining channels', async ({ page }) => {
  await openSidebarWithUpload(page);
  await page.locator('[data-sidebar-playlist]').filter({ hasText: upload.name }).click();
  await expect(page.locator('.sidebar-ch-item')).toHaveCount(1);
  await replaceUpload(page, 2);
  await expect(page.locator('.sidebar-ch-item')).toContainText(['Channel One', 'Channel Two']);
});

test('the sidebar reveals a browsed channel moved beyond the old scroll range', async ({ page }) => {
  await openSidebarWithUpload(page);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const focused = page.locator('.sidebar-ch-item.focused');
  await expect(focused).toContainText('Charlie');
  await replaceUpload(page, 2, `${longUpload}\n#EXTINF:-1 group-title="Zone",Charlie\nhttp://host/c`);
  await expect(focused).toContainText('Charlie');
  await expect(focused).toBeInViewport();
});

test('the sidebar follows a browsed group through reordering and removal', async ({ page }) => {
  await openSidebarWithUpload(page);
  await page.keyboard.press('ArrowLeft');
  const groups = page.locator('.sidebar-group-item');
  const focused = page.locator('.sidebar-group-item.focused');
  await expect(focused).toHaveAttribute('data-group-id', 'builtin:all');
  const count = await groups.count();
  for (let i = 1; i < count; i++) await page.keyboard.press('ArrowDown');
  await expect(focused).toContainText('Zone');
  await replaceUpload(page, 2, `${longUpload}\n#EXTINF:-1 group-title="Zone",Charlie\nhttp://host/c`);
  await expect(focused).toContainText('Zone');
  await expect(focused).toBeInViewport();
  await replaceUpload(page, 3);
  await expect(focused).toHaveAttribute('data-group-id', 'builtin:all');
  await expect(focused).toBeInViewport();
});

test('a delayed Settings snapshot updates Live even if the upload push fails', async ({ page }) => {
  await startWithUploads(page);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(uploadsUrl, async route => {
    await held;
    await route.fulfill({ json: [upload] });
  });
  const requested = page.waitForRequest(uploadsUrl);
  await enterTab(page, 'settings');
  await requested;
  await page.route(uploadsUrl, route => route.fulfill({ status: 503 }));
  const failed = page.waitForEvent('console', m => m.text().includes('skipping upload reconcile'));
  await pushUpload(page);
  await failed;
  release();
  await expect(page.locator('#upload-entries')).toContainText(upload.name);
  await enterTab(page, 'live');
  await expect(page.locator('.channel-item')).toContainText(['Charlie']);
});

test('a repeated upload notification retries a failed source with automatic refresh off', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('iptv_playlist_refresh_interval_hours', '0'));
  await startWithUploads(page);
  await page.route(uploadsUrl, route => route.fulfill({ json: [upload] }));
  await page.route(upload.url, route => route.fulfill({ status: 503 }), { times: 1 });
  const failed = page.waitForEvent('console', m => m.text().includes('event=playlist.source.load.failed'));
  await pushUpload(page);
  await failed;
  await liveLoaded(page);
  await expect(page.locator('.channel-item')).toHaveCount(2);
  await pushUpload(page);
  await expect(page.locator('.channel-item')).toContainText(['Charlie']);
});

for (const status of [200, 503]) {
  test(`duplicate notifications during a ${status} download retry only on failure`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('iptv_playlist_refresh_interval_hours', '0'));
    await startWithUploads(page);
    await page.route(uploadsUrl, route => route.fulfill({ json: [upload] }));
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let downloads = 0;
    await page.route(upload.url, async route => {
      const first = ++downloads === 1;
      if (first) await held;
      await route.fulfill({ status: first ? status : 200, body: '#EXTM3U\n#EXTINF:-1,Charlie\nhttp://host/c' });
    });
    const started = page.waitForRequest(upload.url);
    await pushUpload(page);
    await started;
    for (let i = 0; i < 2; i++) {
      const snapshot = page.waitForResponse(uploadsUrl);
      await pushUpload(page);
      await (await snapshot).finished();
      await afterQueuedTasks(page);
    }
    expect(downloads).toBe(1);
    release();
    await expect(page.locator('.channel-item')).toContainText(['Charlie']);
    await liveLoaded(page);
    expect(downloads).toBe(status === 503 ? 2 : 1);
  });
}

test('a truncated upload keeps the previous channels until the same revision succeeds', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('iptv_playlist_refresh_interval_hours', '0'));
  await startWithUploads(page);
  const channels = page.locator('.channel-item');
  await replaceUpload(page, 1, '#EXTINF:-1,Alpha\nhttp://host/a');
  await expect(channels).toContainText(['Channel One', 'Channel Two', 'Alpha']);

  await replaceUpload(page, 2, '#EXTINF:-1,Charlie\n');
  await expect(channels).toContainText(['Channel One', 'Channel Two', 'Alpha']);

  await page.route(upload.url, route => route.fulfill({ body: '#EXTM3U\n#EXTINF:-1,Charlie\nhttp://host/c' }));
  await pushUpload(page);
  await expect(channels).toContainText(['Channel One', 'Channel Two', 'Charlie']);
  await expect(channels).toHaveCount(3);
});

test('the first upload can retry a 200 error document without a revision change', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('iptv_playlist_refresh_interval_hours', '0'));
  await startWithUploads(page, false);
  await page.route(uploadsUrl, route => route.fulfill({ json: [upload] }));
  await page.route(upload.url, route => route.fulfill({
    status: 200, contentType: 'text/html', body: '<html>Unavailable</html>',
  }), { times: 1 });
  await pushAndReload(page);
  await liveLoaded(page);
  await expect(page.locator('.channel-item')).toHaveCount(0);
  await pushUpload(page);
  await expect(page.locator('.channel-item')).toContainText(['Charlie']);
});

for (const [contentType, body] of [
  ['text/html', '<!DOCTYPE html><html><body>Unavailable</body></html>'],
  ['text/plain', 'Access denied'],
  ['application/x-mpegurl', ''],
]) {
  test(`uploading keeps an existing source returning a 200 ${contentType} error`, async ({ page }) => {
    await startWithUploads(page);
    await page.route('**/playlist.m3u', route => route.fulfill({ status: 200, contentType, body }));
    await replaceUpload(page, 1, '#EXTINF:-1,Charlie\nhttp://host/c');
    await expect(page.locator('.channel-item')).toContainText(['Channel One', 'Channel Two', 'Charlie']);
  });
}

test('an upload keeps the Guide day and focused program being browsed', async ({ page }) => {
  await startClock(page);
  await page.route('**/guide.xml', route => route.fulfill({ body: `<tv><channel id="one"/>
    <programme channel="one" start="20240309110000 +0000" stop="20240309130000 +0000"><title>Alpha</title></programme>
    <programme channel="one" start="20240310110000 +0000" stop="20240310130000 +0000"><title>Bravo</title></programme>
    <programme channel="one" start="20240310130000 +0000" stop="20240310140000 +0000"><title>Delta</title></programme></tv>` }));
  await startWithUploads(page);
  await enterTab(page, 'epg');
  const tomorrow = page.locator('#epg-dates .epg-date-item').nth(1);
  await tomorrow.click();
  await expect(tomorrow).toHaveClass(/\bselected\b/);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const program = page.locator('#epg-programmes .epg-programme-item.focused');
  await expect(program).toContainText('Delta');
  await page.route(uploadsUrl, route => route.fulfill({ json: [upload] }));
  await pushAndReload(page);
  await expect(tomorrow).toHaveClass(/\bselected\b/);
  await expect(program).toContainText('Delta');
});

test('an upload keeps the sidebar search caret and updates its results', async ({ page }) => {
  await openSidebarWithUpload(page);
  const input = page.locator('.sidebar-search-input');
  await input.fill('Channel');
  await expect(input).toBeFocused();
  await expect(page.locator('.sidebar-ch-item')).toHaveCount(2);
  await replaceUpload(page, 2, '#EXTINF:-1,Channel Three\nhttp://host/c');
  await expect(page.locator('.sidebar-ch-item')).toHaveCount(3);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('Channel');
});

async function enableParentalControls(page: Page): Promise<void> {
  await enterTab(page, 'settings');
  await page.locator('#manage-parental-controls').click();
  const pin = page.locator('.parental-pin-input');
  await pin.fill('1234');
  await pin.fill('1234');
  await expect(page.locator('#view-parental-controls')).toBeVisible();
}

for (const section of ['live', 'epg'] as const) {
  test(`relocking an earlier upload keeps the focused ${section} channel when locked rows are hidden`, async ({ page }) => {
    await startWithUploads(page, false);
    const second = { id: 'u2', name: 'Second', count: 2, createdAt: 1, url: `${uploadsUrl}/u2.m3u` };
    await page.route(second.url, route => route.fulfill({
      body: '#EXTM3U\n#EXTINF:-1,Bravo\nhttp://host/b\n#EXTINF:-1,Delta\nhttp://host/d',
    }));
    const sync = async (createdAt: number) => {
      await page.route(uploadsUrl, route => route.fulfill({ json: [{ ...upload, createdAt }, second] }));
      await pushAndReload(page);
    };
    await sync(1);
    await expect(page.locator('.channel-item')).toHaveCount(3);
    await enableParentalControls(page);
    await page.locator('[data-parental-tab="options"]').click();
    await page.locator('#parental-conceal [data-value="hide-locked"]').click();
    await page.locator('[data-parental-back]').click();
    await page.locator('.tab-bar [data-lock-now]').click();
    await enterTab(page, section);
    const selector = section === 'live' ? '.channel-main .channel-item' : '#epg-channels .epg-channel-item';
    const focused = page.locator(`${selector}.focused`);
    await page.keyboard.press('ArrowDown');
    await expect(focused).toContainText('Charlie');
    await page.keyboard.press('ArrowDown');
    await expect(focused).toContainText('Bravo');
    await sync(2);
    await expect(page.locator(selector)).toHaveCount(2);
    await expect(focused).toContainText('Bravo');
  });
}

test('relocking a replaced upload preserves the browsed sidebar channel', async ({ page }) => {
  await routeLiveManifest(page);
  await startWithUploads(page);
  const body = '#EXTINF:-1 group-title="Extra",Charlie\nhttp://host/c';
  await replaceUpload(page, 1, body);
  await enableParentalControls(page);
  await page.locator('[data-parental-back]').click();
  await enterTab(page, 'live');
  await page.locator('.channel-main .channel-item').first().click();
  await expect(page.locator('#view-player')).toBeVisible();
  await dismissPlayerOsd(page);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowDown');
  const focused = page.locator('#player-sidebar .sidebar-ch-item.focused');
  await expect(focused).toContainText('Channel Two');
  const relocked = page.waitForEvent('console', m => m.text().includes('op=sources-relocked'));
  await replaceUpload(page, 2, body);
  await relocked;
  await expect(focused).toContainText('Channel Two');
});

test('an upload preserves the browsed sidebar channel instead of selecting the playing channel', async ({ page }) => {
  await routeLiveManifest(page);
  await startWithUploads(page);
  await page.keyboard.press('Enter');
  await expect(page.locator('#view-player')).toBeVisible();
  await dismissPlayerOsd(page);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowDown');
  const focused = page.locator('#player-sidebar .sidebar-ch-item.focused');
  await expect(focused).toContainText('Channel Two');
  await page.route(uploadsUrl, route => route.fulfill({ json: [upload] }));
  const reloaded = page.waitForEvent('console', m => m.text().includes('[App] loadData:'));
  await pushUpload(page);
  await reloaded;
  await expect(focused).toContainText('Channel Two');
});

test('service readiness retries an unavailable upload with the same revision', async ({ page }) => {
  const url = 'http://127.0.0.1:9999/uploads/ch1.m3u';
  await page.addInitScript(() => {
    localStorage.setItem('iptv_playlist_refresh_interval_hours', '0');
    localStorage.setItem('iptv_playlists', JSON.stringify([{
      id: 'p1', name: 'Playlist 1', source: 'upload', count: 2, revision: 1,
      url: 'http://127.0.0.1:8890/uploads/ch1.m3u',
    }]));
  });
  await page.route('http://127.0.0.1:9999/uploads', route => route.fulfill({
    json: [{ id: 'ch1', name: 'Playlist 1', count: 2, createdAt: 1, url }],
  }));
  await page.route(url, route => route.fulfill({ body: SAMPLE_M3U }));
  await installStartupHarness(page);
  await page.goto('/');
  await expect.poll(async () => (await startupProbe(page)).starts).toBe(1);
  await expect(page.locator('.channel-item')).toHaveCount(0);
  await releaseServiceStart(page);
  await expect(page.locator('.channel-item')).toHaveCount(2);
});

async function startWithOnlyUpload(page: Page): Promise<void> {
  await page.route('http://127.0.0.1:9999/uploads', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{
        id: 'ch1',
        name: 'Playlist 1',
        count: 2,
        createdAt: 1,
        url: 'http://127.0.0.1:9999/uploads/ch1.m3u',
      }]),
    }));
  await page.route('http://127.0.0.1:9999/uploads/ch1.m3u', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/x-mpegurl',
      body: SAMPLE_M3U,
    }));
  await installStartupHarness(page);

  await page.goto('/');
  await expect(page.locator('#view-settings')).toBeVisible();
  await releaseServiceStart(page);

  await liveLoaded(page);
  await expect(page.locator('.channel-item')).toHaveCount(2);
  await routeLiveManifest(page);
}

for (const change of ['deleting', 'replacing']) {
  test(`Live preview keeps playing after ${change} the only upload`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('iptv_live_preview', 'true'));
    await startWithOnlyUpload(page);
    await page.locator('.channel-item').first().click();
    const preview = page.locator('#live-preview .live-preview-channel');
    await expect(preview).toHaveText('Channel One');
    const video = page.locator('#video-player');
    await expect(video).toHaveAttribute('src', /.+/);
    const stream = await video.evaluate((el: HTMLVideoElement) => el.src);
    const url = `${uploadsUrl}/ch1.m3u`;
    await page.route(url, route => route.fulfill({ body: '#EXTM3U\n#EXTINF:-1,Delta\nhttp://host/d' }));
    await page.route(uploadsUrl, route => route.fulfill({ json: change === 'deleting' ? [] : [
      { id: 'ch1', name: 'Playlist 1', count: 1, createdAt: 2, url },
    ] }));
    await pushAndReload(page);
    await expect(page.locator('.channel-item')).toHaveCount(change === 'deleting' ? 0 : 1);
    await expect(preview).toBeVisible();
    await expect(preview).toHaveText('Channel One');
    await expect(video).toHaveJSProperty('src', stream);
  });
}

test('a failed delete keeps the only upload in Settings and Live', async ({ page }) => {
  await startWithOnlyUpload(page);
  await enterTab(page, 'settings');
  await page.locator('[data-settings-target="sources"]').click();
  await page.route(`${uploadsUrl}/ch1.m3u`, route => route.fulfill({ status: 503 }));
  await page.route(uploadsUrl, route => route.fulfill({ status: 503 }));
  const failed = page.waitForResponse(r => r.request().method() === 'DELETE' && r.status() === 503);
  await page.locator('.remove-upload').click();
  await failed;
  await expect(page.locator('.toast.visible')).toContainText('The setup service is currently unavailable.');
  await expect(page.locator('#upload-entries')).toContainText('Playlist 1');
  await enterTab(page, 'live');
  await expect(page.locator('.channel-item')).toContainText(['Channel One', 'Channel Two']);
});

test('uploaded-only startup enters channels and deleting the last upload keeps playback', async ({ page }) => {
  await startWithOnlyUpload(page);
  await page.keyboard.press('Enter');
  const player = page.locator('#view-player');
  await expect(player).toBeVisible();
  const video = page.locator('#video-player');
  await expect(video).toHaveAttribute('src', /.+/);
  const stream = await video.evaluate((el: HTMLVideoElement) => el.src);
  await page.route('http://127.0.0.1:9999/uploads', route => route.fulfill({ json: [] }));
  const reloaded = page.waitForEvent('console', message => message.text().includes('[App] loadData:'));
  await pushUpload(page);
  await reloaded;
  await expect(player).toBeVisible();
  await expect(video).toHaveJSProperty('src', stream);
  await dismissPlayerOsd(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('#view-channels')).toBeVisible();
  await expect(page.locator('.channel-item')).toHaveCount(0);
});

test('dev-mode query replaces the reminder fallback activity', async ({ page }) => {
  await page.route('http://127.0.0.1:9999/uploads', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await routePlaylist(page);
  await seedPlaylist(page);
  await startClock(page);
  await page.addInitScript(() => {
    const now = Date.now();
    localStorage.setItem('iptv_reminders', JSON.stringify([{
      channelKey: '8a9c7c8b',
      channelName: 'Alpha',
      title: 'Bravo',
      startMs: now + 60000,
      stopMs: now + 120000,
    }]));
  });
  await installStartupHarness(page, { devMode: true });

  await page.goto('/');
  await expect.poll(async () => (await startupProbe(page)).activities.length).toBe(1);
  expect((await startupProbe(page)).activities[0].method)
    .toBe('luna://com.webos.notification/createToast');

  await releaseServiceStart(page);
  await expect.poll(async () => (await startupProbe(page)).activities.length).toBe(2);
  const [fallback, devAlert] = (await startupProbe(page)).activities;
  expect(devAlert.name).toBe(fallback.name);
  expect(fallback.replace).toBe(true);
  expect(devAlert.replace).toBe(true);
  expect(devAlert.method).toBe('luna://com.lennylxx.iptv.service/fireReminderAlert');
});

test('an expired playlist cache boots at once and refreshes in the background', async ({ page }) => {
  const freshM3U = SAMPLE_M3U.replace('Channel Two', 'Channel Three');
  let playlistRequests = 0;
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
  // Seed once: re-seeding on reload would assign a new source id and change
  // the cache's source signature, turning the reload into a cache miss.
  await page.addInitScript((url) => {
    if (!localStorage.getItem('iptv_playlists')) {
      localStorage.setItem('iptv_playlists', JSON.stringify([{ id: 'p1', name: 'Test', url }]));
    }
  }, PLAYLIST_URL);
  await page.route('**/playlist.m3u', async (route) => {
    playlistRequests++;
    if (playlistRequests > 1) await refreshGate;
    await route.fulfill({
      status: 200,
      contentType: 'application/x-mpegurl',
      body: playlistRequests === 1 ? SAMPLE_M3U : freshM3U,
    });
  });

  try {
    await page.goto('/');
    const names = page.locator('.channel-main .channel-name');
    await expect(names).toHaveText(['Channel One', 'Channel Two']);

    await ageCachedPlaylist(page);

    await page.reload();
    await expect(names).toHaveText(['Channel One', 'Channel Two']);
    await expect.poll(() => playlistRequests).toBe(2);

    releaseRefresh();
    await expect(names).toHaveText(['Channel One', 'Channel Three']);
  } finally {
    releaseRefresh();
  }
});

test('a reload asked for during a background refresh shows its progress at once', async ({ page }) => {
  let playlistRequests = 0;
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
  await page.addInitScript((url) => {
    if (!localStorage.getItem('iptv_playlists')) {
      localStorage.setItem('iptv_playlists', JSON.stringify([{ id: 'p1', name: 'Test', url }]));
    }
  }, PLAYLIST_URL);
  await page.route('**/playlist.m3u', async (route) => {
    playlistRequests++;
    if (playlistRequests === 2) await refreshGate;
    await route.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: SAMPLE_M3U });
  });

  try {
    await page.goto('/');
    const names = page.locator('.channel-main .channel-name');
    await expect(names).toHaveText(['Channel One', 'Channel Two']);
    await ageCachedPlaylist(page);
    await page.reload();
    await expect(names).toHaveText(['Channel One', 'Channel Two']);
    await expect.poll(() => playlistRequests).toBe(2);
    await expect(page.locator('.tab-bar-progress.active')).toHaveCount(0);

    await page.locator('.tab-bar-item[data-section="settings"]').click();
    await page.locator('#refresh-data').click();
    await expect(page.locator('.tab-bar-progress.active')).toHaveCount(1);
  } finally {
    releaseRefresh();
  }
});
