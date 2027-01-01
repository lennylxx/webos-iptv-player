import {
  ageCachedPlaylist,
  dismissPlayerOsd,
  liveLoaded,
  test,
  expect,
  enterTab,
  LIVE_MANIFEST,
  routeLiveManifest,
  routePlaylist,
  type Page,
  pinClock,
} from './helpers';
import { THEMES, TEXT_SIZES } from '../src/config/themes';

const CHANNELS = [
  '#EXTM3U',
  '#EXTINF:-1 tvg-id="ch1" group-title="Group 1",ch1',
  'http://host/ch1.m3u8',
  '#EXTINF:-1 tvg-id="ch2" group-title="Group 1",ch2',
  'http://host/ch2.m3u8',
].join('\n');
const EPG = `<tv>
  <channel id="ch1"><display-name>ch1</display-name></channel>
  ${[11, 13, 14, 15, 16].map((hour, index) =>
    `<programme channel="ch1" start="20260915${hour}0000 +0000"
      stop="20260915${index === 0 ? 13 : hour + 1}0000 +0000">
      <title>Program ${index + 1}</title></programme>`).join('')}
</tv>`;
const LONG_TITLE = 'Program 1: A long journey across quiet valleys and distant hills';
const LAYOUT_EPG = `<tv>
  <channel id="ch1"><display-name>ch1</display-name></channel>
  <programme channel="ch1" start="20260915231500 +0000" stop="20260916001500 +0000">
    <title>${LONG_TITLE}</title></programme>
  ${[0, 1, 2, 3].map(hour =>
    `<programme channel="ch1" start="202609160${hour}1500 +0000" stop="202609160${hour + 1}1500 +0000">
      <title>Program ${hour + 2}: A long exploration of winding paths beyond the distant hills and valleys</title>
    </programme>`).join('')}
</tv>`;
const PANEL = '#view-channels #live-preview';
const ROW = '#channel-browser .channel-main .channel-item';
const FAVORITE = `${PANEL} [data-preview-action="favorite"]`;
const MUTE = `${PANEL} [data-preview-action="mute"]`;
const FULLSCREEN = `${PANEL} [data-preview-action="fullscreen"]`;

interface MediaProbe {
  video: HTMLMediaElement | null;
  loads: number;
  pauses: number;
  plays: number;
}
type ProbeWindow = Window & { previewProbe: MediaProbe };

async function setup(
  page: Page,
  options: { enabled?: boolean; stub?: boolean; epg?: boolean | string; now?: string; playlist?: string } = {},
): Promise<void> {
  await pinClock(page, new Date(options.now || '2026-09-15T12:00:00Z'));
  await routePlaylist(page, options.playlist ?? CHANNELS);
  await routeLiveManifest(page);
  await page.route('http://host/guide.xml', route => route.fulfill({
    contentType: 'application/xml',
    body: typeof options.epg === 'string' ? options.epg : options.epg ? EPG : '<tv></tv>',
  }));
  await page.addInitScript(({ enabled, stub }) => {
    if (!sessionStorage.getItem('preview-seeded')) {
      localStorage.setItem('iptv_playlists', JSON.stringify([
        { id: 'p1', name: 'P1', url: 'http://host/playlist.m3u' },
      ]));
      localStorage.setItem('iptv_manual_epg_sources', JSON.stringify([{ url: 'http://host/guide.xml', playlistIds: [] }]));
      localStorage.setItem('iptv_tz_mode', JSON.stringify('device'));
      if (enabled !== undefined) localStorage.setItem('iptv_live_preview', JSON.stringify(enabled));
      sessionStorage.setItem('preview-seeded', 'true');
    }
    const probe: MediaProbe = { video: null, loads: 0, pauses: 0, plays: 0 };
    (window as unknown as ProbeWindow).previewProbe = probe;
    const proto = HTMLMediaElement.prototype;
    const nativeLoad = proto.load;
    const nativePause = proto.pause;
    const nativePlay = proto.play;
    let paused = true;
    proto.load = function () {
      probe.video = probe.video || this;
      probe.loads++;
      if (!stub) nativeLoad.call(this);
    };
    proto.pause = function () {
      probe.pauses++;
      paused = true;
      if (!stub) nativePause.call(this);
    };
    proto.play = function () {
      probe.plays++;
      if (!stub) return nativePlay.call(this);
      paused = false;
      Promise.resolve().then(() => {
        this.dispatchEvent(new Event('loadedmetadata'));
        this.dispatchEvent(new Event('playing'));
      });
      return Promise.resolve();
    };
    if (!stub) return;
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true, value: 'Web0S Chrome/53.0',
    });
    Object.defineProperty(proto, 'readyState', { configurable: true, get: () => 4 });
    Object.defineProperty(proto, 'paused', { configurable: true, get: () => paused });
    // Native Chromium cannot decode the synthetic HLS source; keep its DOM/source real.
    document.addEventListener('error', event => {
      if (event.isTrusted && event.target instanceof HTMLMediaElement) event.stopImmediatePropagation();
    }, true);
  }, { enabled: options.enabled, stub: options.stub !== false });
  await page.goto('/');
  if (options.playlist) await expect(page.locator(ROW).first()).toBeVisible();
  else await expect(page.locator(ROW)).toHaveCount(2);
}

async function selectFirst(page: Page): Promise<void> {
  await page.locator(ROW).first().click();
  await expect(page.locator(PANEL)).toBeVisible();
  await expect(page.locator(`${PANEL} .live-preview-channel`)).toHaveText('ch1');
  await expect(page.locator('#view-player')).toBeHidden();
}

async function snapshot(page: Page) {
  return page.evaluate(() => {
    const video = document.querySelector<HTMLVideoElement>('#video-player')!;
    const probe = (window as unknown as ProbeWindow).previewProbe;
    if (!probe.video) probe.video = video;
    return {
      sameNode: probe.video === video,
      src: video.getAttribute('src'),
      source: video.querySelector('source')?.getAttribute('src') || '',
      loads: probe.loads,
      pauses: probe.pauses,
      plays: probe.plays,
      muted: video.muted,
      currentTime: video.currentTime,
    };
  });
}

async function expectPreviewGeometry(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const slot = document.querySelector('.live-preview-slot')!.getBoundingClientRect();
    const video = document.querySelector('#video-player')!.getBoundingClientRect();
    return Math.max(
      Math.abs(video.x - slot.x), Math.abs(video.y - slot.y),
      Math.abs(video.width - slot.width), Math.abs(video.height - slot.height),
    );
  })).toBeLessThan(3);
  const geometry = await page.evaluate(() => {
    const row = document.querySelector('#channel-browser .channel-main .channel-item')!
      .getBoundingClientRect();
    const slot = document.querySelector('.live-preview-slot')!.getBoundingClientRect();
    return { rowRight: row.right, left: slot.left, width: slot.width, height: slot.height };
  });
  expect(geometry.rowRight).toBeLessThanOrEqual(geometry.left);
  expect(geometry.width).toBeGreaterThan(200);
  expect(Math.abs(geometry.width / geometry.height - 16 / 9)).toBeLessThan(0.05);
  const controlsInside = await page.locator(`${PANEL} .live-preview-button`).evaluateAll(buttons => {
    return buttons.every(button => {
      const slot = button.closest('.live-preview-slot')!.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      return box.left >= slot.left && box.right <= slot.right
        && box.top >= slot.top && box.bottom <= slot.bottom;
    });
  });
  expect(controlsInside).toBe(true);
}

async function stop(page: Page): Promise<void> {
  await page.evaluate(() => document.dispatchEvent(
    new KeyboardEvent('keydown', { keyCode: 413, bubbles: true }),
  ));
}

async function setHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true, get: () => value ? 'hidden' : 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('default Off retains full-screen playback and stop-on-Back', async ({ page }) => {
  await setup(page);
  await expect(page.locator(PANEL)).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem('iptv_live_preview'))).toBeNull();
  await page.locator(ROW).first().click();
  await expect(page.locator('#view-player')).toBeVisible();
  await dismissPlayerOsd(page);
  await page.keyboard.press('Escape');
  await liveLoaded(page);
  await expect(page.locator(PANEL)).toBeHidden();
  expect((await snapshot(page)).pauses).toBeGreaterThan(0);
});

test('Settings saves On across reload and Cancel discards Off', async ({ page }) => {
  await setup(page);
  await enterTab(page, 'settings');
  const toggle = '#view-settings #live-preview-setting';
  await page.locator('[data-settings-target="playback"]').click();
  await expect(page.locator('#live-preview')).toHaveCount(1);
  await expect(page.locator(`${toggle} .active`)).toHaveAttribute('data-value', 'off');
  await page.locator(`${toggle} [data-value="on"]`).click();
  expect(await page.evaluate(() => localStorage.getItem('iptv_live_preview'))).toBeNull();
  await page.locator('#save-settings').click();
  expect(await page.evaluate(() => localStorage.getItem('iptv_live_preview'))).toBe('true');
  await page.reload();
  await expect(page.locator(ROW)).toHaveCount(2);
  await selectFirst(page);
  await enterTab(page, 'settings');
  await page.locator('[data-settings-target="playback"]').click();
  await page.locator(`${toggle} [data-value="off"]`).click();
  await page.locator('#cancel-settings').click();
  expect(await page.evaluate(() => localStorage.getItem('iptv_live_preview'))).toBe('true');
  await selectFirst(page);
});

test('row clicks tune preview and retain mute across channel changes', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  const first = await snapshot(page);
  await page.locator(MUTE).click();
  await expect(page.locator(MUTE)).toHaveAttribute('aria-pressed', 'true');
  await page.locator(ROW).nth(1).click();
  await expect(page.locator(`${PANEL} .live-preview-channel`)).toHaveText('ch2');
  await expect(page.locator('#view-player')).toBeHidden();
  await expect(page.locator(MUTE)).toHaveAttribute('aria-pressed', 'true');
  const second = await snapshot(page);
  expect(second.sameNode).toBe(true);
  expect(second.source).toBe('http://host/ch2.m3u8');
  expect(second.loads - first.loads).toBe(1);
  expect(second.muted).toBe(true);
});

test('selecting the current preview channel again opens full screen', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);

  await page.locator(ROW).first().click();

  await expect(page.locator('#view-player')).toBeVisible();
  await expect(page.locator(PANEL)).toBeHidden();
});

test('Back from full screen focuses the channel changed in the player', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  await page.locator(ROW).first().click();
  await expect(page.locator('#view-player')).toBeVisible();
  await page.evaluate(() => document.documentElement.dispatchEvent(
    new MouseEvent('mouseleave', { bubbles: true }),
  ));

  await page.keyboard.press('ArrowUp');
  await expect(page.locator('#video-player source')).toHaveAttribute(
    'src',
    'http://host/ch2.m3u8',
  );
  await dismissPlayerOsd(page);
  await page.keyboard.press('Escape');

  await expect(page.locator(PANEL)).toBeVisible();
  await expect(page.locator(`${PANEL} .live-preview-channel`)).toHaveText('ch2');
  await expect(page.locator(`${ROW}.focused`)).toContainText('ch2');
});

test('a second remote OK on the previewed channel opens full screen', async ({ page }) => {
  await setup(page, { enabled: true });

  await page.keyboard.press('Enter');
  await expect(page.locator(PANEL)).toBeVisible();
  await expect(page.locator(`${PANEL} .live-preview-channel`)).toHaveText('ch1');
  await expect(page.locator('#view-player')).toBeHidden();

  await page.keyboard.press('Enter');
  await expect(page.locator('#view-player')).toBeVisible();
  await expect(page.locator(PANEL)).toBeHidden();
});

test('late manifest results from an old selection cannot replace the active preview', async ({ page }) => {
  const epg = `<tv>
    <channel id="ch1"><display-name>ch1</display-name></channel>
    <channel id="ch2"><display-name>ch2</display-name></channel>
    <programme channel="ch1" start="20260915110000 +0000" stop="20260915130000 +0000">
      <title>Program A</title></programme>
    <programme channel="ch2" start="20260915110000 +0000" stop="20260915130000 +0000">
      <title>Program B</title></programme>
  </tv>`;
  await setup(page, { enabled: true, epg });

  let releaseCh1!: () => Promise<void>;
  let releaseCh2!: () => Promise<void>;
  await page.route('http://host/ch1.m3u8', route => new Promise<void>(resolve => {
    releaseCh1 = async () => {
      await route.fulfill({
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        body: LIVE_MANIFEST,
      });
      resolve();
    };
  }));
  await page.route('http://host/ch2.m3u8', route => new Promise<void>(resolve => {
    releaseCh2 = async () => {
      await route.fulfill({
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        body: LIVE_MANIFEST,
      });
      resolve();
    };
  }));

  const ch1Response = page.waitForResponse('http://host/ch1.m3u8');
  await page.locator(ROW).first().click();
  await expect.poll(() => typeof releaseCh1).toBe('function');
  const ch2Response = page.waitForResponse('http://host/ch2.m3u8');
  await page.locator(ROW).nth(1).click();
  await expect.poll(() => typeof releaseCh2).toBe('function');

  await releaseCh2();
  await ch2Response;
  await releaseCh1();
  await ch1Response;

  await expect(page.locator(`${PANEL} .live-preview-channel`)).toHaveText('ch2');
  await expect(page.locator(`${PANEL} .live-preview-title`)).toHaveText('Program B');
  await expect(page.locator('#video-player source')).toHaveAttribute('src', 'http://host/ch2.m3u8');
});

test('Back stops the active preview from the list and preview controls', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  await expect(page.locator('[data-preview-list-close] .key-back svg')).toBeVisible();
  await expect(page.locator('[data-preview-list-close]')).toContainText('Close');
  await page.keyboard.press('Escape');
  await expect(page.locator(PANEL)).toBeHidden();
  await expect(page.locator('#view-channels')).not.toHaveClass(/has-live-preview/);

  await selectFirst(page);
  await page.keyboard.press('ArrowRight');
  await expect(page.locator(MUTE)).toHaveClass(/focused/);
  await expect(page.locator('[data-preview-list-close]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator(PANEL)).toBeHidden();
  await liveLoaded(page);
  await expect(page.locator('#view-channels')).not.toHaveClass(/has-live-preview/);
});

test('mute preserves a cross-day date group and its following program', async ({ page }) => {
  await setup(page, { enabled: true, epg: LAYOUT_EPG, now: '2026-09-15T23:30:00Z' });
  await selectFirst(page);
  const separator = page.locator(`${PANEL} .live-preview-day-separator`);
  const rows = page.locator(`${PANEL} .live-preview-program`);
  const visibleRows = page.locator(`${PANEL} .live-preview-program:visible`);
  await expect(separator).toContainText('09/16');
  await expect(rows).toHaveCount(4);
  await expect(visibleRows).toHaveCount(3);
  await expect(visibleRows.last()).toContainText('Program 4');
  await expect(visibleRows.last()).toHaveClass(/last-visible/);

  await page.locator(MUTE).click();

  await expect(page.locator(MUTE)).toHaveAttribute('aria-pressed', 'true');
  await expect(separator).toBeVisible();
  await expect(separator).toContainText('09/16');
  await expect(rows).toHaveCount(4);
  await expect(visibleRows).toHaveCount(3);
  await expect(visibleRows.last()).toContainText('Program 4');
  await expect(visibleRows.last()).toHaveClass(/last-visible/);
});

test('committed numeric channel entry opens full screen directly', async ({ page }) => {
  await setup(page, { enabled: true });
  await page.keyboard.press('2');
  await expect(page.locator('.number-entry')).not.toHaveClass(/visible/);
  await expect(page.locator('#view-player')).toBeVisible();
  await expect(page.locator(PANEL)).toBeHidden();
  await expect(page.locator('#video-player source')).toHaveAttribute(
    'src',
    'http://host/ch2.m3u8',
  );
});

test('numeric channel entry during a preview opens full screen', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  await page.keyboard.press('2');
  await expect(page.locator('#view-player')).toBeVisible();
  await expect(page.locator(PANEL)).toBeHidden();
  await expect(page.locator('#video-player source')).toHaveAttribute(
    'src',
    'http://host/ch2.m3u8',
  );
});

test('D-pad enters controls and returns to the selected row without stopping', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  await page.mouse.move(0, 0);
  // The pointer left the list, so the first key only shows the focused row.
  await page.keyboard.press('ArrowRight');
  await expect(page.locator(`${ROW}.focused`)).toContainText('ch1');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator(MUTE)).toHaveClass(/focused/);
  await expect(page.locator(`${PANEL} .live-preview-legend`)).toContainText('Mute');
  await expect(page.locator('[data-preview-list-open]')).toBeVisible();
  await expect(page.locator('[data-preview-list-controls]')).toBeVisible();
  await expect(page.locator('[data-preview-list-close]')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator(FULLSCREEN)).toHaveClass(/focused/);
  await page.locator(FAVORITE).hover();
  await expect(page.locator(FAVORITE)).toHaveClass(/focused/);
  await expect(page.locator(`${PANEL} .live-preview-legend`)).toHaveCount(0);
  await page.keyboard.press('ArrowUp');
  await expect(page.locator(FAVORITE)).toHaveClass(/focused/);
  await expect(page.locator(FAVORITE)).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('Enter');
  await expect(page.locator(FAVORITE)).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator(FULLSCREEN)).toHaveClass(/focused/);
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator(MUTE)).toHaveClass(/focused/);
  const before = await snapshot(page);
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator(`${ROW}.focused`)).toContainText('ch1');
  await expect(page.locator('[data-preview-list-open]')).toBeVisible();
  await expect(page.locator('[data-preview-list-controls]')).toBeVisible();
  await expect(page.locator('[data-preview-list-close]')).toBeVisible();
  expect(await snapshot(page)).toEqual(before);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator(`${ROW}.focused`)).toContainText('ch1');
});

test('CH- from the controls after the pointer left moves the list, not just the ring', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  await page.mouse.move(0, 0);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator(MUTE)).toHaveClass(/focused/);

  await page.keyboard.press('PageDown');
  await expect(page.locator(MUTE)).not.toHaveClass(/focused/);
  await expect(page.locator(`${ROW}.focused`)).toHaveCount(1);
});

function stableChannelKey(url: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < url.length; i++) {
    hash ^= url.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// Recently Watched has no virtual step, so CH- falls back to a spatial move.
test('CH- from the controls in Recently Watched moves the list', async ({ page }) => {
  await page.addInitScript((keys) => {
    localStorage.setItem('iptv_recently_watched_live', JSON.stringify(
      keys.map((channelKey, i) => ({ channelKey, updatedAt: Date.now() - i * 1000 })),
    ));
  }, ['http://host/ch1.m3u8', 'http://host/ch2.m3u8'].map(stableChannelKey));
  await setup(page, { enabled: true });
  await page.locator('[data-group="builtin:recently-watched"]').click();
  const rows = page.locator('#channel-browser .channel-main .recent-item');
  await expect(rows).toHaveCount(2);
  await rows.first().click();
  await expect(page.locator(`${PANEL} .live-preview-channel`)).toHaveText('ch1');
  await page.mouse.move(0, 0);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator(MUTE)).toHaveClass(/focused/);

  await page.keyboard.press('PageDown');
  await expect(page.locator(MUTE)).not.toHaveClass(/focused/);
  await expect(rows.nth(1)).toHaveClass(/\bfocused\b/);
  await expect(rows.first()).not.toHaveClass(/\bfocused\b/);
});

test('Left from the controls after the list scrolls resumes at a row in view', async ({ page }) => {
  const events: string[] = [];
  page.on('console', (msg) => events.push(msg.text()));
  const lines = ['#EXTM3U'];
  for (let i = 1; i <= 300; i++) {
    lines.push(`#EXTINF:-1 tvg-id="ch${String(i)}" group-title="Group 1",ch${String(i)}`,
      `http://host/ch${String(i)}.m3u8`);
  }
  await setup(page, { enabled: true, playlist: lines.join('\n') });
  await selectFirst(page);
  await page.mouse.move(0, 0);
  // The pointer left the list, so the first key only shows the focused row.
  await page.keyboard.press('ArrowRight');
  await expect(page.locator(`${ROW}.focused`)).toContainText('ch1');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator(MUTE)).toHaveClass(/focused/);

  // The wheel scrolls the list under the pointer while the controls keep focus.
  const main = page.locator('#channel-browser .channel-main');
  await main.evaluate((el) => { el.scrollTop = 3000; });
  await expect(main.locator('[data-list-position="0"]')).toHaveCount(0);

  await page.keyboard.press('ArrowLeft');
  const focused = page.locator(`${ROW}.focused`);
  await expect(focused).toHaveCount(1);
  const view = await main.boundingBox();
  const row = await focused.boundingBox();
  if (!view || !row) throw new Error('no layout');
  expect(row.y).toBeGreaterThanOrEqual(view.y - 1);
  expect(row.y + row.height).toBeLessThanOrEqual(view.y + view.height + 1);
  expect(await main.evaluate((el) => el.scrollTop)).toBeGreaterThan(2000);
  expect(events.some((text) => /event=nav\.focus\.repaired reason=detached scope=live\.channels/.test(text)
    && /\blist=channel target=nearest\b/.test(text))).toBe(true);
});

test('entering channel edit mode closes the active preview', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  await page.evaluate(() => document.dispatchEvent(
    new KeyboardEvent('keydown', { keyCode: 405, bubbles: true }),
  ));
  await expect(page.locator(PANEL)).toBeHidden();
  await expect(page.locator('#view-channels')).not.toHaveClass(/has-live-preview/);
  await expect(page.locator('.channel-view')).toHaveClass(/editing/);
  await expect(page.locator('.preview-list-hints')).toHaveCount(0);
});

test('entering favorite management closes the active preview', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  await page.evaluate(() => document.dispatchEvent(
    new KeyboardEvent('keydown', { keyCode: 404, bubbles: true }),
  ));
  await page.locator('[data-group="builtin:favorites"]').click();
  await page.locator('[data-favorite-manage]').click();
  await expect(page.locator(PANEL)).toBeHidden();
  await expect(page.locator('#view-channels')).not.toHaveClass(/has-live-preview/);
  await expect(page.locator('.favorite-hints')).toBeVisible();
  await expect(page.locator('.preview-list-hints')).toHaveCount(0);
});

test('preview controls stay transparent until focused and reuse focus tokens', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  await page.mouse.move(0, 0);
  // The pointer left the list, so the first key only shows the focused row.
  await page.keyboard.press('ArrowRight');
  await expect(page.locator(`${ROW}.focused`)).toContainText('ch1');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator(MUTE)).toHaveClass(/focused/);
  await expect.poll(() => page.locator(MUTE).evaluate(element =>
    getComputedStyle(element).backgroundColor,
  )).not.toBe('rgba(0, 0, 0, 0)');
  await expect.poll(() => page.locator(MUTE).evaluate(element => {
    const probe = document.createElement('span');
    probe.style.border = '1px solid var(--focus-ring)';
    document.body.appendChild(probe);
    const settled = getComputedStyle(element).borderColor
      === getComputedStyle(probe).borderColor;
    probe.remove();
    return settled;
  })).toBe(true);
  const styles = async () => page.locator(PANEL).evaluate(panel => {
    const root = getComputedStyle(document.documentElement);
    const focusProbe = document.createElement('span');
    focusProbe.style.border = '1px solid var(--focus-ring)';
    document.body.appendChild(focusProbe);
    const focusRing = getComputedStyle(focusProbe).borderColor;
    focusProbe.remove();
    const controls = getComputedStyle(panel.querySelector('.live-preview-controls')!);
    const badge = getComputedStyle(panel.querySelector('.live-preview-badge')!);
    const buttonElement = panel.querySelector('.live-preview-button.focused')!;
    const button = getComputedStyle(buttonElement);
    const idleButton = getComputedStyle(
      panel.querySelector('.live-preview-button:not(.focused)')!,
    );
    const icon = getComputedStyle(buttonElement.querySelector('svg')!);
    return {
      controlsBackground: controls.backgroundColor,
      buttonBackground: button.backgroundColor,
      buttonBorder: button.borderColor,
      focusRing,
      idleButtonBackground: idleButton.backgroundColor,
      badgeRadius: badge.borderRadius,
      buttonRadius: button.borderRadius,
      appRadius: root.getPropertyValue('--radius').trim(),
      iconFilter: icon.filter,
    };
  });
  const dark = await styles();
  expect(dark.controlsBackground).toBe('rgba(0, 0, 0, 0)');
  expect(dark.buttonBackground).not.toBe('rgba(0, 0, 0, 0)');
  expect(dark.idleButtonBackground).toBe('rgba(0, 0, 0, 0)');
  expect(dark.buttonBackground).not.toBe(dark.idleButtonBackground);
  expect(dark.buttonBorder).toBe(dark.focusRing);
  expect(parseFloat(dark.badgeRadius)).toBeGreaterThan(parseFloat(dark.buttonRadius));
  expect(dark.buttonRadius).toBe(dark.appRadius);
  expect(dark.iconFilter).not.toBe('none');

  await page.evaluate(() => { document.documentElement.dataset.overlay = 'frosted'; });
  const frosted = await styles();
  expect(frosted.controlsBackground).toBe('rgba(0, 0, 0, 0)');
  expect(frosted.buttonBackground).toBe(dark.buttonBackground);
  expect(frosted.idleButtonBackground).toBe(dark.idleButtonBackground);
});

test('expand restores audio while preserving video identity, source, time and loading counters', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  await page.locator(MUTE).click();
  await expectPreviewGeometry(page);
  await page.locator('#video-player').evaluate(video => {
    let position = 37;
    Object.defineProperty(video, 'currentTime', {
      configurable: true, get: () => position, set: (value: number) => { position = value; },
    });
  });
  const before = await snapshot(page);
  expect(before.muted).toBe(true);
  await page.locator(FULLSCREEN).click();
  await expect(page.locator('#view-player')).toBeVisible();
  await expect.poll(() => page.locator('#video-player').evaluate(
    video => video.getBoundingClientRect().width,
  )).toBe(1920);
  const expanded = await snapshot(page);
  expect(expanded).toEqual({ ...before, muted: false });
  await dismissPlayerOsd(page);
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('#player-sidebar')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#player-sidebar')).toBeHidden();
  await expect(page.locator('#view-player')).toBeVisible();
  expect(await snapshot(page)).toEqual(expanded);
  await page.keyboard.press('Escape');
  await expect(page.locator(PANEL)).toBeVisible();
  await expectPreviewGeometry(page);
  expect(await snapshot(page)).toEqual(expanded);

  await page.locator('.live-preview-slot').click({ position: { x: 30, y: 80 } });
  await expect(page.locator('#view-player')).toBeVisible();
  expect(await snapshot(page)).toEqual(expanded);
});

test('selecting the active Live tab keeps an existing preview session', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  const before = await snapshot(page);
  await enterTab(page, 'live');
  await expect(page.locator(PANEL)).toBeVisible();
  await expectPreviewGeometry(page);
  expect(await snapshot(page)).toEqual(before);
});

test('real desktop MSE attachment survives expand and minimize without reload', async ({ page }) => {
  await setup(page, { enabled: true, stub: false });
  await selectFirst(page);
  await expect.poll(() => page.locator('#video-player').getAttribute('src')).toMatch(/^blob:/);
  await expect.poll(async () => (await snapshot(page)).plays).toBeGreaterThan(0);
  const before = await snapshot(page);
  await page.locator(FULLSCREEN).click();
  await expect(page.locator('#view-player')).toBeVisible();
  await dismissPlayerOsd(page);
  await page.keyboard.press('Escape');
  await expect(page.locator(PANEL)).toBeVisible();
  await expectPreviewGeometry(page);
  expect(await snapshot(page)).toEqual(before);
});

test('complete future rows fit every theme and text scale without touching the footer', async ({ page }) => {
  test.setTimeout(120_000);
  await setup(page, { enabled: true, epg: LAYOUT_EPG, now: '2026-09-15T23:30:00Z' });
  await selectFirst(page);
  await expect(page.locator(`${PANEL} .live-preview-title`)).toHaveText(LONG_TITLE);
  await expect(page.locator(`${PANEL} .live-preview-time-range`))
    .toHaveText('23:15–00:15');
  await expect(page.locator(`${PANEL} .live-preview-day-separator`)).toContainText('09/16');
  await expect(page.locator(`${PANEL} .live-preview-program time`).first())
    .toHaveText('00:15–01:15');
  const sizes = TEXT_SIZES.filter(size => Number(size) >= 100);
  for (const theme of THEMES) {
    for (const size of sizes) {
      await test.step(`${theme.id} at ${size}%`, async () => {
        // ThemeService applies these same root attributes; clicking mute rerenders and refits the panel.
        await page.evaluate(({ themeId, textSize }) => {
          document.documentElement.dataset.theme = themeId;
          document.documentElement.dataset.textSize = textSize;
        }, { themeId: theme.id, textSize: size });
        await page.locator(MUTE).click();
        await expectPreviewGeometry(page);
        const layout = await page.locator(PANEL).evaluate(panel => {
          const details = panel.querySelector('.live-preview-details')!.getBoundingClientRect();
          const title = panel.querySelector('.live-preview-title')!;
          const lineHeight = parseFloat(getComputedStyle(title).lineHeight);
          const rows = Array.from(panel.querySelectorAll<HTMLElement>('.live-preview-program'))
            .filter(row => row.getBoundingClientRect().height > 0);
          return {
            titleLines: title.getBoundingClientRect().height / lineHeight,
            count: rows.length,
            rows: rows.map(row => {
              const box = row.getBoundingClientRect();
              return {
                insideDetails: box.top >= details.top && box.bottom <= details.bottom + 0.5,
                top: box.top,
                completeHeight: box.height,
                children: Array.from(row.children).map(child => {
                  const content = child.getBoundingClientRect();
                  return { top: content.top, bottom: content.bottom };
                }),
              };
            }),
          };
        });
        expect(layout.titleLines).toBeGreaterThanOrEqual(1.9);
        expect(layout.titleLines).toBeLessThanOrEqual(2.1);
        expect(layout.count).toBeLessThanOrEqual(3);
        if (size === '100') expect(layout.count).toBeGreaterThan(0);
        for (const row of layout.rows) {
          expect(row.insideDetails).toBe(true);
          expect(row.completeHeight).toBeGreaterThanOrEqual(68);
          expect(
            row.children.every(child =>
              child.top >= row.top - 0.5
              && child.bottom <= row.top + row.completeHeight + 0.5),
            JSON.stringify(row),
          ).toBe(true);
        }
      });
    }
  }
});

test('keeps long cross-midnight EPG aligned at default and large text sizes', async ({ page }) => {
  await setup(page, {
    enabled: true,
    epg: LAYOUT_EPG,
    now: '2026-09-15T23:30:00Z',
  });
  await expect(page.locator(ROW).first()).toContainText(LONG_TITLE);
  await selectFirst(page);
  await expect(page.locator(`${PANEL} .live-preview-message`)).toHaveCount(0);
  await page.mouse.move(0, 0);
  await expectPreviewGeometry(page);

  await page.evaluate(() => { document.documentElement.dataset.textSize = '150'; });
  await page.locator(MUTE).click();
  await page.mouse.move(0, 0);
  await expectPreviewGeometry(page);
  await expect.poll(() => page.locator('#video-player').evaluate((video: HTMLVideoElement) =>
    getComputedStyle(video).zIndex,
  )).toBe('1');
});

test('waiting or a failed manifest retains the preview slot and channel identity', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  const before = await page.locator('.live-preview-slot').boundingBox();
  await page.locator('#video-player').evaluate(video => video.dispatchEvent(new Event('waiting')));
  await expect(page.locator(PANEL)).toBeVisible();
  await expectPreviewGeometry(page);
  expect(await page.locator('.live-preview-slot').boundingBox()).toEqual(before);
  await page.route('http://host/ch2.m3u8', route => route.fulfill({ status: 503, body: '' }));
  await page.locator(ROW).nth(1).click();
  await expect(page.locator(`${PANEL} .live-preview-channel`)).toHaveText('ch2');
  await expectPreviewGeometry(page);
  expect(await page.locator('.live-preview-slot').boundingBox()).toEqual(before);
});

test('EPG shows current program, up to four future rows, and favorite action', async ({ page }) => {
  await setup(page, { enabled: true, epg: true });
  await expect(page.locator(ROW).first()).toContainText('Program 1');
  await selectFirst(page);
  await expect(page.locator(`${PANEL} .live-preview-clock`)).toHaveText('12:00');
  await expect(page.locator(`${PANEL} .live-preview-title`)).toHaveText('Program 1');
  await expect(page.locator(`${PANEL} .live-preview-time-range`)).toHaveText('11:00–13:00');
  await expect(page.locator(`${PANEL} .live-preview-program`)).toHaveCount(4);
  await expect(page.locator(`${PANEL} .live-preview-program`)).toHaveText([
    /13:00–14:00.*Program 2/s,
    /14:00–15:00.*Program 3/s,
    /15:00–16:00.*Program 4/s,
    /16:00–17:00.*Program 5/s,
  ]);
  await expect(page.locator(`${PANEL} .live-preview-remaining`)).toHaveText('60 min left');
  await expect(page.locator(`${PANEL} .live-preview-badge`)).toContainText('LIVE');
  await expect(page.locator(FAVORITE)).toHaveAttribute('aria-pressed', 'false');
  const geometry = await page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const slot = box('.live-preview-slot');
    const badge = box('.live-preview-badge');
    const favorite = box('.live-preview-favorite');
    const channel = box('.live-preview-channel');
    const clock = box('.live-preview-clock');
    return {
      badgeLeft: badge.left - slot.left, badgeTop: badge.top - slot.top,
      favoriteAbove: favorite.bottom <= slot.top,
      favoriteGap: favorite.left - channel.right,
      clockGap: clock.left - favorite.right,
      clockRight: clock.right,
      panelRight: box('#live-preview').right,
    };
  });
  expect(geometry.badgeLeft).toBeGreaterThanOrEqual(0);
  expect(geometry.badgeLeft).toBeLessThan(60);
  expect(geometry.badgeTop).toBeGreaterThanOrEqual(0);
  expect(geometry.badgeTop).toBeLessThan(60);
  expect(geometry.favoriteAbove).toBe(true);
  expect(geometry.favoriteGap).toBeGreaterThanOrEqual(0);
  expect(geometry.clockGap).toBeGreaterThan(0);
  expect(geometry.panelRight - geometry.clockRight).toBe(36);

  await page.locator(`${PANEL} .live-preview-channel`).evaluate(element => {
    element.textContent = 'Very Long Channel Name '.repeat(20);
  });
  const truncation = await page.evaluate(() => {
    const channel = document.querySelector<HTMLElement>('.live-preview-channel')!;
    const favorite = document.querySelector('.live-preview-favorite')!.getBoundingClientRect();
    const clock = document.querySelector('.live-preview-clock')!.getBoundingClientRect();
    return {
      clipped: channel.scrollWidth > channel.clientWidth,
      overflow: getComputedStyle(channel).textOverflow,
      favoriteBeforeClock: favorite.right < clock.left,
    };
  });
  expect(truncation).toEqual({
    clipped: true,
    overflow: 'ellipsis',
    favoriteBeforeClock: true,
  });
  await pinClock(page, new Date('2026-09-15T12:01:59Z'));
  await page.locator(FAVORITE).click();
  await expect(page.locator(`${PANEL} .live-preview-clock`)).toHaveText('12:01');
  await page.locator(ROW).nth(1).click();
  await expect(page.locator(`${PANEL} .live-preview-title`)).toHaveCount(0);
  await expect(page.locator(`${PANEL} .live-preview-program`)).toHaveCount(0);
});

test('Stop removes preview and section returns do not restart it', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  await page.keyboard.press('ArrowRight');
  await stop(page);
  await expect(page.locator(PANEL)).toBeHidden();
  await expect(page.locator(`${ROW}.focused`)).toHaveCount(1);
  await selectFirst(page);
  await enterTab(page, 'settings');
  await expect(page.locator('#view-settings')).toBeVisible();
  const stopped = await snapshot(page);
  expect(stopped.source).toBe('');
  await enterTab(page, 'live');
  await expect(page.locator(PANEL)).toBeHidden();
  expect(await snapshot(page)).toMatchObject({
    sameNode: true, source: '', src: null, plays: stopped.plays,
  });
  await selectFirst(page);
  await enterTab(page, 'settings');
  await page.locator('#cancel-settings').click();
  await liveLoaded(page);
  await expect(page.locator(PANEL)).toBeHidden();
});

test('a current program without a following schedule has one concise empty state', async ({ page }) => {
  await setup(page, {
    enabled: true,
    epg: `<tv><channel id="ch1"><display-name>ch1</display-name></channel>
      <programme channel="ch1" start="20260915110000 +0000" stop="20260915130000 +0000">
        <title>Program 1</title></programme></tv>`,
  });
  await expect(page.locator(ROW).first()).toContainText('Program 1');
  await selectFirst(page);
  await expect(page.locator(`${PANEL} .live-preview-title`)).toHaveText('Program 1');
  await expect(page.locator(`${PANEL} .live-preview-program`)).toHaveCount(0);
  await expect(page.locator(`${PANEL} .live-preview-empty`)).toHaveText('No upcoming programs');
  await expectPreviewGeometry(page);
});

test('background resume restores preview presentation and mute through the normal lifecycle', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  await page.locator(MUTE).click();
  await setHidden(page, true);
  await setHidden(page, false);
  await expect(page.locator(PANEL)).toBeVisible();
  await expect(page.locator(`${PANEL} .live-preview-channel`)).toHaveText('ch1');
  await expect(page.locator(MUTE)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#view-player')).toBeHidden();
  await expectPreviewGeometry(page);
  expect((await snapshot(page)).source).toBe('http://host/ch1.m3u8');
});

test('a preference disabled while backgrounded prevents preview playback resuming', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  await setHidden(page, true);
  await page.evaluate(() => localStorage.setItem('iptv_live_preview', 'false'));
  const suspended = await snapshot(page);
  await setHidden(page, false);
  await expect(page.locator(PANEL)).toBeHidden();
  await expect(page.locator('#view-channels')).not.toHaveClass(/has-live-preview/);
  expect(await snapshot(page)).toMatchObject({ source: '', src: null, plays: suspended.plays });
});

test('disabling the playing source in Settings leaves no preview or stale controls', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  await enterTab(page, 'settings');
  await page.locator('#playlist-entries .source-toggle').click();
  await page.locator('#save-settings').click();
  await liveLoaded(page);
  await expect(page.locator(PANEL)).toBeHidden();
  await expect(page.locator(ROW)).toHaveCount(0);
  await expect(page.locator('#view-channels')).not.toHaveClass(/has-live-preview/);
  await expect(page.locator(`${PANEL} .focused`)).toHaveCount(0);
  expect((await snapshot(page)).source).toBe('');
});

test.describe('display timezone', () => {
  test.use({ timezoneId: 'Etc/GMT-2' });

  test('future times follow device or feed time without changing current EPG', async ({ page }) => {
    await setup(page, { enabled: true, epg: true });
    await expect(page.locator(ROW).first()).toContainText('Program 1');
    await selectFirst(page);
    await expect(page.locator(`${PANEL} .live-preview-program time`).first())
      .toHaveText('15:00–16:00');
    await expect(page.locator(`${PANEL} .live-preview-title`)).toHaveText('Program 1');
    await expectPreviewGeometry(page);

    await enterTab(page, 'settings');
    await page.locator('#tz-mode [data-value="feed"]').click();
    await page.locator('#save-settings').click();
    await selectFirst(page);
    await expect(page.locator(`${PANEL} .live-preview-program time`).first())
      .toHaveText('13:00–14:00');
    await expect(page.locator(`${PANEL} .live-preview-title`)).toHaveText('Program 1');
    await expect(page.locator(`${PANEL} .live-preview-remaining`)).toHaveText('60 min left');
    await expectPreviewGeometry(page);
  });
});

test('essential animation mode preserves geometry and continuity', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('iptv_animation_mode', JSON.stringify('essential'));
  });
  await setup(page, { enabled: true });
  await selectFirst(page);
  await expectPreviewGeometry(page);
  const before = await snapshot(page);
  await page.locator(FULLSCREEN).click();
  await expect(page.locator('#view-player')).toBeVisible();
  await dismissPlayerOsd(page);
  await page.keyboard.press('Escape');
  await expect(page.locator(PANEL)).toBeVisible();
  await expectPreviewGeometry(page);
  expect(await snapshot(page)).toEqual(before);
});

const GUIDE_EPG = `<tv>
  ${['ch1', 'ch2'].map(id => `<channel id="${id}"><display-name>${id}</display-name></channel>
    ${[9, 11, 13, 15].map((hour, i) => `<programme channel="${id}"
      start="20260915${String(hour).padStart(2, '0')}0000 +0000" stop="20260915${hour + 2}0000 +0000">
      <title>${id} Program ${i + 1}</title><desc>Description ${i + 1}</desc></programme>`).join('')}`).join('')}
</tv>`;
const SLOT = '#view-epg .epg-preview-slot';
const RED = 403;
const YELLOW = 405;

async function remote(page: Page, keyCode: number): Promise<void> {
  await page.evaluate(code => document.dispatchEvent(
    new KeyboardEvent('keydown', { keyCode: code, bubbles: true }),
  ), keyCode);
}

async function expectInGuide(page: Page): Promise<void> {
  await expect(page.locator('#view-epg')).toBeVisible();
  await expect(page.locator('#view-player')).toBeHidden();
  await expect.poll(() => page.evaluate((slot) => {
    const a = document.querySelector(slot)!.getBoundingClientRect();
    const b = document.querySelector('#video-player')!.getBoundingClientRect();
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.width - b.width), Math.abs(a.height - b.height));
  }, SLOT)).toBeLessThan(1);
}

for (const layout of ['schedule', 'timeline'] as const) {
  const expectIdle = async (page: Page) => {
    if (layout === 'timeline') {
      await expect(page.locator(`${SLOT}.is-idle`)).toBeVisible();
      return;
    }
    await expect(page.locator('.epg-preview-side')).toHaveCount(0);
    await expect(page.locator('#epg-programmes')).toBeVisible();
    expect(await page.locator('#epg-programmes').evaluate(el =>
      el.getBoundingClientRect().right === el.closest('.epg-right-pane')!.getBoundingClientRect().right)).toBe(true);
  };

  test.describe(`the Guide's window in the ${layout}`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript(value => localStorage.setItem('iptv_guide_layout', JSON.stringify(value)), layout);
      await setup(page, { enabled: true, epg: GUIDE_EPG.replace(/Description \d/g, 'Description '.repeat(40)) });
    });

    test('playback goes on from Live through the Guide, full screen, and back without a reload', async ({ page }) => {
      await selectFirst(page);
      await page.locator(MUTE).click();
      const before = await snapshot(page);

      await remote(page, RED);
      await expectInGuide(page);
      await page.locator(SLOT).click();
      await expect(page.locator('#view-player')).toBeVisible();
      await dismissPlayerOsd(page);
      await page.keyboard.press('Escape');
      await expectInGuide(page);
      await page.keyboard.press('Escape');
      await expect(page.locator(PANEL)).toBeVisible();
      await expectPreviewGeometry(page);

      expect(await snapshot(page)).toMatchObject({
        sameNode: true, source: before.source, loads: before.loads, plays: before.plays,
      });
    });

    test('OK on the playing channel fills the screen without a reload, and on another tunes it', async ({ page }) => {
      await selectFirst(page);
      await remote(page, RED);
      await expectInGuide(page);
      const before = await snapshot(page);

      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await expect(page.locator('#video-player source')).toHaveAttribute('src', 'http://host/ch2.m3u8');
      await expectInGuide(page);
      const tuned = await snapshot(page);
      expect(tuned.loads - before.loads).toBe(1);

      await page.keyboard.press('Enter');
      await expect(page.locator('#view-player')).toBeVisible();
      expect(await snapshot(page)).toMatchObject({ loads: tuned.loads, plays: tuned.plays });
    });

    test('Stop empties the window, and Back then shows no empty player', async ({ page }) => {
      await selectFirst(page);
      await page.locator(ROW).first().click();
      await expect(page.locator('#view-player')).toBeVisible();
      await remote(page, RED);
      await expectInGuide(page);

      await stop(page);
      await expectIdle(page);
      expect((await snapshot(page)).source).toBe('');
      await page.keyboard.press('Escape');
      await expect(page.locator('#view-channels')).toBeVisible();
      await expect(page.locator('#view-player')).toBeHidden();
      await expect(page.locator(PANEL)).toBeHidden();
    });

    test('Stop empties the window from the tab bar', async ({ page }) => {
      await selectFirst(page);
      await remote(page, RED);
      await expectInGuide(page);
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('ArrowUp');
      await expect(page.locator('.tab-bar-item.focused')).toHaveCount(1);
      await stop(page);
      await expectIdle(page);
      expect((await snapshot(page)).source).toBe('');
      await expect(page.locator('.tab-bar-item.focused')).toHaveCount(1);
    });

    test('a background refresh that moves the channels keeps the one under the keys', async ({ page }) => {
      await ageCachedPlaylist(page);
      await routePlaylist(page, CHANNELS.replace('#EXTM3U', '#EXTM3U\n#EXTINF:-1 tvg-id="ch0",ch0\nhttp://host/ch0.m3u8'));
      // The guide's own reload would otherwise redraw the rows soon after.
      await page.route('http://host/guide.xml', () => undefined);
      await page.reload();
      await expect(page.locator(ROW)).toHaveCount(2);
      await remote(page, RED);
      await page.keyboard.press('ArrowDown');
      await expect.poll(() => page.evaluate(() => document.querySelector('#view-epg')!.textContent)).toContain('ch0');
      await page.keyboard.press('Enter');
      await expect(page.locator('#video-player source')).toHaveAttribute('src', 'http://host/ch2.m3u8');
    });

    test('removing the playing channel keeps the browsed channel under OK', async ({ page }) => {
      await ageCachedPlaylist(page);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      await page.route('**/playlist.m3u', async route => {
        await gate;
        await route.fulfill({ contentType: 'application/x-mpegurl',
          body: CHANNELS.replace(/ch2/g, 'ch3').replace(/ch1/g, 'ch2') });
      });
      try {
        await page.reload();
        await selectFirst(page);
        await remote(page, RED);
        await expectInGuide(page);
        await page.keyboard.press('ArrowDown');
        release();
        await expectIdle(page);
        await page.keyboard.press('Enter');
        await expect(page.locator('#video-player source')).toHaveAttribute('src', 'http://host/ch2.m3u8');
      } finally { release(); }
    });

    test('hover outlines the picture without tinting it or moving key focus', async ({ page }) => {
      await selectFirst(page);
      await remote(page, RED);
      await expectInGuide(page);
      const slot = page.locator(SLOT);
      const before = await slot.boundingBox();
      if (layout === 'timeline') {
        await expect(page.locator('.tl-row.is-playing')).toHaveCount(1);
        expect(await page.locator('.tl-row.is-playing').evaluate(row => {
          const marker = getComputedStyle(row, '::before');
          return [marker.left, marker.borderLeftWidth, marker.borderTopWidth, marker.borderBottomWidth];
        })).toEqual(['16px', '10px', '7px', '7px']);
      }
      await slot.hover();
      await expect(slot).toHaveAttribute('data-ring-hover', '');
      expect(await slot.evaluate(el => {
        const edge = getComputedStyle(el, '::after');
        return [edge.backgroundColor, edge.borderTopStyle, edge.borderTopWidth, edge.top];
      })).toEqual(['rgba(0, 0, 0, 0)', 'solid', '2px', '-2px']);
      expect(await slot.boundingBox()).toEqual(before);
      await expect(slot).toHaveCSS('box-shadow', 'none');
      await expect(page.locator('#view-epg .focused')).toHaveCount(1);
      await page.mouse.move(1, 1);
      await expect(slot).not.toHaveAttribute('data-ring-hover', '');
      expect(await slot.evaluate(el => getComputedStyle(el, '::after').borderTopWidth)).toBe('0px');
    });

    test('Yellow searches while a channel plays', async ({ page }) => {
      await selectFirst(page);
      await remote(page, RED);
      await expectInGuide(page);
      await remote(page, YELLOW);
      await expect(page.locator('#view-epg .epg-search-input')).toBeFocused();
      await expectInGuide(page);
    });

    test('leaving for Settings stops it, and the Guide opens empty', async ({ page }) => {
      await selectFirst(page);
      await remote(page, RED);
      await expectInGuide(page);
      await enterTab(page, 'settings');
      expect((await snapshot(page)).source).toBe('');
      await enterTab(page, 'epg');
      await expectIdle(page);
    });

    test('resumes in its window after the background', async ({ page }) => {
      await selectFirst(page);
      await remote(page, RED);
      await expectInGuide(page);
      await setHidden(page, true);
      await setHidden(page, false);
      await expectInGuide(page);
      expect((await snapshot(page)).source).toBe('http://host/ch1.m3u8');
    });

    test('the window and its text fit at every text size', async ({ page }) => {
      await selectFirst(page);
      for (const size of TEXT_SIZES) {
        await page.evaluate(value => {
          localStorage.setItem('iptv_text_size', JSON.stringify(value));
        }, size);
        await enterTab(page, 'live');
        await enterTab(page, 'epg');
        await expectInGuide(page);
        const fit = await page.evaluate((slotSelector) => {
          const slot = document.querySelector(slotSelector)!.getBoundingClientRect();
          const box = document.querySelector('.epg-tl-toolbar, .epg-preview-side')!.getBoundingClientRect();
          const footer = document.querySelector('.epg-info-footer')?.getBoundingClientRect();
          const description = document.querySelector('.epg-tl-info .epg-tl-desc')?.getBoundingClientRect();
          const inner = Array.from(document.querySelectorAll(
            '.epg-tl-info > *, .epg-preview-side > *, .epg-preview-caption, .has-preview .epg-legend, .has-preview .epg-tl-controls > *'));
          return {
            ratio: slot.width / slot.height,
            overflow: Math.max(...inner.map(el => el.getBoundingClientRect().bottom - box.bottom)),
            inside: slot.top >= box.top && slot.bottom <= box.bottom,
            footerClear: !footer || !description || description.bottom <= footer.top,
          };
        }, SLOT);
        expect(Math.abs(fit.ratio - 16 / 9), size).toBeLessThan(0.01);
        expect(fit.inside, size).toBe(true);
        expect(fit.footerClear, size).toBe(true);
        expect(fit.overflow, size).toBeLessThanOrEqual(0);
      }
    });
  });
}

test('Stop ends the preview beside Live from the tab bar', async ({ page }) => {
  await setup(page, { enabled: true });
  await selectFirst(page);
  while (!await page.locator('.tab-bar-item.focused').count()) await page.keyboard.press('ArrowUp');
  await stop(page);
  await expect(page.locator(PANEL)).toBeHidden();
  expect((await snapshot(page)).source).toBe('');
});

test('the schedule lays its window out as Live does', async ({ page }) => {
  await setup(page, { enabled: true, epg: GUIDE_EPG });
  await selectFirst(page);
  const parts = ['.live-preview-heading', '.live-preview-channel', '.live-preview-title', '.live-preview-schedule',
    '.live-preview-progress', '.live-preview-progress > div', '.live-preview-upcoming h3', '.live-preview-program'];
  const look = (root: string, slot: string) => page.evaluate(({ root, slot, parts }) => {
    const box = document.querySelector(slot)!.getBoundingClientRect();
    return {
      text: document.querySelector(`${root} .live-preview-details`)!.textContent.replace(/\s+/g, ' ').trim(),
      parts: parts.map((part) => {
        const el = document.querySelector(`${root} ${part}`)!;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return {
          part, left: Math.round(r.left - box.left), height: Math.round(r.height),
          top: Math.round(r.top < box.top ? r.top - box.top : r.top - box.bottom),
          font: `${s.fontSize} ${s.fontWeight}`, color: s.color, background: s.backgroundColor,
        };
      }),
    };
  }, { root, slot, parts });
  const live = await look(PANEL, `${PANEL} .live-preview-slot`);

  await remote(page, RED);
  await expectInGuide(page);
  expect(await look('#view-epg .epg-preview-side', SLOT)).toEqual(live);
});

test('the Guide has no window and stops playback while the setting is off', async ({ page }) => {
  await setup(page, { epg: GUIDE_EPG });
  await page.locator(ROW).first().click();
  await expect(page.locator('#view-player')).toBeVisible();
  await remote(page, RED);
  await expect(page.locator('#view-epg')).toBeVisible();
  await expect(page.locator(SLOT)).toHaveCount(0);
  expect((await snapshot(page)).source).toBe('');
});

test('the Timeline keeps the legend under the details and the picture on the right', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('iptv_guide_layout', JSON.stringify('timeline'));
    localStorage.setItem('iptv_text_size', JSON.stringify('150'));
  });
  await page.route('http://host/logo.svg', route => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="60"><path fill="white" d="M0 0h120v60H0zM140 0h40v60h-40z"/></svg>',
  }));
  const playlist = CHANNELS.replace(',ch1', ' tvg-logo="http://host/logo.svg",' + 'Channel '.repeat(40));
  await setup(page, { enabled: true, epg: GUIDE_EPG, playlist });
  await enterTab(page, 'epg');
  const toolbar = page.locator('.epg-tl-toolbar');
  const image = toolbar.locator('.epg-info-logo img');
  await expect(image).toHaveCSS('object-fit', 'contain');
  await expect(image).toHaveCSS('object-position', '50% 50%');
  await expect(image).toHaveCSS('width', '120px');
  await expect(image).toHaveCSS('height', '76px');
  await expect(toolbar.locator('.epg-info-footer .epg-legend-item')).toHaveCount(3);
  expect(await toolbar.evaluate(el => {
    const name = el.querySelector('.epg-info-channel')!;
    const rect = (selector: string) => el.querySelector(selector)!.getBoundingClientRect();
    const legend = rect('.epg-legend');
    const slot = rect('.epg-preview-slot');
    const logo = rect('.epg-info-logo');
    return name.clientWidth > 0 && name.scrollWidth > name.clientWidth
      && getComputedStyle(name).textOverflow === 'ellipsis'
      && logo.left === 80 && logo.width === 120 && logo.height === 76
      && rect('.epg-info-title').left === logo.right + 20 && rect('.epg-info-channel').left === logo.right + 20
      && rect('.epg-info-status + span').left === rect('.epg-info-title').left
      && Math.abs(rect('.live-badge').left + rect('.live-badge').width / 2 - logo.left - logo.width / 2) < 1
      && rect('.live-preview-progress').left === rect('.epg-info-title').left
      && rect('.live-preview-progress').right === rect('.epg-info-title').right
      && rect('.epg-tl-desc').left === logo.left
      && rect('.epg-info-footer').left === logo.left && rect('.epg-tl-controls').left === logo.left
      && rect('.epg-tl-filters').left === rect('.epg-tl-controls').left
      && legend.top >= rect('.epg-tl-desc').bottom && legend.right === rect('.epg-info-footer').right
      && slot.width === 544 && slot.height === 306 && slot.left > legend.right && slot.right === window.innerWidth - 12;
  })).toBe(true);
});

test('the Timeline still shows seven and a half rows beside the window', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('iptv_guide_layout', JSON.stringify('timeline')));
  await setup(page, { enabled: true, epg: GUIDE_EPG });
  const tile = (selector: string) => page.locator(selector).first().evaluate(el => {
    const style = getComputedStyle(el, '::after');
    return [el.clientWidth, style.width, style.height, style.marginLeft, style.marginRight];
  });
  expect(await tile('.channel-main .channel-logo-placeholder')).toEqual([72, '56px', '56px', '8px', '8px']);
  await enterTab(page, 'epg');
  expect(await tile('.epg-info-logo:empty')).toEqual([120, '76px', '76px', '22px', '22px']);
  const rows = await page.evaluate(() => {
    const view = document.querySelector('.epg-tl')!.getBoundingClientRect();
    const ruler = document.querySelector('.epg-tl-count')!.getBoundingClientRect().height;
    return (view.height - ruler) / document.querySelector('.tl-row')!.getBoundingClientRect().height;
  });
  expect(rows).toBeGreaterThanOrEqual(7.5);
});
