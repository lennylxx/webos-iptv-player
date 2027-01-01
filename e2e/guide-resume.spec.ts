import {
  liveLoaded,
  test, expect, type Page, routePlaylist, routeLiveManifest, LIVE_MANIFEST, enterTab, neuterVideo,
  pressStepsAndReadPlayer,
  pinClock,
} from './helpers';

// Catch-up resume markers + resume prompt.

// "Now" sits inside the middle program: Earlier (past, catch-up-able), Live, Later.
const PAST_START = Date.parse('2024-03-09T10:00:00Z');
const PAST_END = Date.parse('2024-03-09T11:00:00Z');

// A single channel that advertises catch-up, so past programs are resumable.
const CH_URL = 'http://streams.example.com/ch1.m3u8';
const M3U = [
  '#EXTM3U',
  '#EXTINF:-1 tvg-id="ch1" group-title="News" catchup="default" ' +
    'catchup-source="http://streams.example.com/catchup.m3u8?start={utc}&end={utcend}" catchup-days="7",Channel 1',
  CH_URL,
].join('\n');

const EPG = `<?xml version="1.0" encoding="UTF-8"?><tv>
<channel id="ch1"><display-name>Channel 1</display-name></channel>
<programme channel="ch1" start="20240309100000 +0000" stop="20240309110000 +0000"><title>Earlier Show</title></programme>
<programme channel="ch1" start="20240309110000 +0000" stop="20240309130000 +0000"><title>Live Show</title></programme>
<programme channel="ch1" start="20240309130000 +0000" stop="20240309140000 +0000"><title>Later Show</title></programme>
</tv>`;

interface Seed { startMs: number; endMs: number; position: number; duration: number; completed: boolean }

async function setup(page: Page, seed?: Seed, playlist = M3U): Promise<void> {
  await routePlaylist(page, playlist);
  await routeLiveManifest(page); // live stream for the channel
  await page.route('**/catchup.m3u8**', (r) =>
    r.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: LIVE_MANIFEST }));
  await page.route('**/epg.xml', (r) => r.fulfill({ status: 200, contentType: 'application/xml', body: EPG }));
  await pinClock(page);
  await page.addInitScript(({ url, s }) => {
    localStorage.setItem('iptv_playlists', JSON.stringify([{ id: 'p1', name: 'P', url: 'http://host/playlist.m3u' }]));
    localStorage.setItem('iptv_manual_epg_sources', JSON.stringify([{ url: 'http://host/epg.xml', playlistIds: [] }]));
    localStorage.setItem('iptv_tz_mode', JSON.stringify('device'));
    if (!s) return;
    // Mirror channelKey(): FNV-1a of the URL with query/fragment stripped.
    const stable = url.split('#')[0].split('?')[0];
    let h = 0x811c9dc5;
    for (let i = 0; i < stable.length; i++) { h ^= stable.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    // No padStart: init scripts run before the app installs its polyfills, and
    // the simulation project has already removed the post-Chromium-53 API.
    let key = (h >>> 0).toString(16);
    while (key.length < 8) key = `0${key}`;
    const rec = {
      [`${key}|${s.startMs}`]: {
        channelKey: key, progStart: s.startMs, progEnd: s.endMs,
        position: s.position, duration: s.duration, updatedAt: s.startMs,
        completed: s.completed, expiresAt: s.endMs + 7 * 86400 * 1000,
      },
    };
    localStorage.setItem('iptv_catchup_progress', JSON.stringify(rec));
  }, { url: CH_URL, s: seed ?? null });
}

async function openGuide(page: Page): Promise<void> {
  await page.goto('/');
  await liveLoaded(page);
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 403, bubbles: true })));
  await expect(page.locator('#view-epg')).toBeVisible();
  await page.locator('#epg-programmes .epg-programme-item').first().waitFor();
}

function key(page: Page, keyCode: number): Promise<void> {
  return page.evaluate(
    (k) => { document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: k, bubbles: true })); },
    keyCode,
  );
}

// Focus the programmes column (RIGHT) and open the resume prompt (ENTER) on the
// earliest, already-ended program — data-prog-idx 0.
async function focusPastProgramme(page: Page): Promise<void> {
  await key(page, 39); // RIGHT → programmes column, focus prog 0
  await key(page, 13); // ENTER → activate
}

const partial: Seed = { startMs: PAST_START, endMs: PAST_END, position: 1800, duration: 3600, completed: false };
const watched: Seed = { startMs: PAST_START, endMs: PAST_END, position: 3600, duration: 3600, completed: true };

test('the Timeline replay icon stays inside the time column at the largest text size', async ({ page }) => {
  const extra = Array.from({ length: 999 }, (_, i) => `#EXTINF:-1,ch${i + 2}\nhttp://host/${i + 2}`);
  await setup(page, undefined, [M3U, ...extra].join('\n'));
  await page.addInitScript(() => {
    localStorage.setItem('iptv_guide_layout', JSON.stringify('timeline'));
    localStorage.setItem('iptv_text_size', JSON.stringify('150'));
    localStorage.setItem('iptv_live_preview', 'false');
  });
  await page.goto('/');
  await liveLoaded(page);
  await key(page, 403);
  await expect(page.locator('.epg-tl-detail')).toContainText('Live Show');
  await page.keyboard.press('ArrowLeft');
  const range = page.locator('.epg-tl-range');
  const icon = range.locator('.epg-replay-glyph');
  await expect(icon).toBeVisible();
  const box = (await range.boundingBox())!;
  const glyph = (await icon.boundingBox())!;
  expect(glyph.x + glyph.width).toBeLessThanOrEqual(box.x + box.width + 1);
});

test.describe('EPG catch-up resume markers', () => {
  test('a partial entry shows a Resume badge and a half-filled progress bar', async ({ page }) => {
    await setup(page, partial);
    await openGuide(page);

    const item = page.locator('#epg-programmes [data-prog-idx="0"]');
    await expect(item).toContainText('Earlier Show');
    const badge = item.locator('.epg-catchup-badge');
    await expect(badge).toHaveText('Resume');
    await expect(badge).toHaveClass(/resume/);
    // 1800 / 3600 = 50%.
    await expect(item.locator('.epg-catchup-progress-fill')).toHaveAttribute('style', /width:\s*50%/);
  });

  test('a completed entry shows a Watched badge and no progress bar', async ({ page }) => {
    await setup(page, watched);
    await openGuide(page);

    const item = page.locator('#epg-programmes [data-prog-idx="0"]');
    const badge = item.locator('.epg-catchup-badge');
    await expect(badge).toHaveText('Watched');
    await expect(badge).toHaveClass(/watched/);
    await expect(item.locator('.epg-catchup-progress-fill')).toHaveCount(0);
  });

  test('no marker renders when there is no stored progress', async ({ page }) => {
    await setup(page); // no seed
    await openGuide(page);
    await expect(page.locator('.epg-catchup-badge')).toHaveCount(0);
  });
});

test.describe('EPG catch-up resume prompt', () => {
  test('selecting a partial program opens the prompt at the stored position', async ({ page }) => {
    await setup(page, partial);
    await openGuide(page);
    await focusPastProgramme(page);

    const prompt = page.locator('.catchup-resume-prompt');
    await expect(prompt).toBeVisible();
    await expect(prompt.locator('.catchup-resume-message')).toContainText('Earlier Show');
    await expect(prompt.locator('.catchup-resume-message')).toContainText('30:00'); // 1800s
    // Still in the EPG — no playback started yet.
    await expect(page.locator('#view-player')).toBeHidden();
  });

  test('Resume plays the program and dismisses the prompt', async ({ page }) => {
    await setup(page, partial);
    await openGuide(page);
    await focusPastProgramme(page);
    await expect(page.locator('.catchup-resume-prompt')).toBeVisible();

    await key(page, 13); // ENTER on Resume (default focus)
    await expect(page.locator('#view-player')).toBeVisible();
    await expect(page.locator('.catchup-resume-prompt')).toBeHidden();
  });

  test('Start Over clears the stored entry and plays from the beginning', async ({ page }) => {
    await setup(page, partial);
    await openGuide(page);
    await focusPastProgramme(page);
    await expect(page.locator('.catchup-resume-prompt')).toBeVisible();

    await key(page, 39); // RIGHT → Start Over
    await key(page, 13); // ENTER
    await expect(page.locator('#view-player')).toBeVisible();

    const stored = await page.evaluate(() => localStorage.getItem('iptv_catchup_progress'));
    expect(Object.keys(stored ? JSON.parse(stored) : {})).toHaveLength(0);
  });

  test('the program on air keeps its four actions on one line, each label unbroken', async ({ page }) => {
    const onAir = Date.parse('2024-03-09T11:00:00Z');
    await setup(page, { startMs: onAir, endMs: onAir + 7200_000, position: 1132, duration: 7200, completed: false });
    await page.addInitScript(() => localStorage.setItem('iptv_locale', JSON.stringify('zh-CN')));
    await openGuide(page);
    await key(page, 39);
    await key(page, 40); // the program on air
    await key(page, 13);
    const buttons = page.locator('.catchup-resume-prompt:not(.hidden) .catchup-resume-btn');
    await expect(buttons).toHaveCount(4);
    const boxes = await buttons.evaluateAll(els => els.map((el) => {
      const line = parseFloat(getComputedStyle(el).fontSize) * 2; // one line, with room; two are ~3x
      const r = el.getBoundingClientRect();
      const pad = parseFloat(getComputedStyle(el).paddingTop) + parseFloat(getComputedStyle(el).paddingBottom);
      return { top: r.top, text: r.height - pad, line };
    }));
    for (const box of boxes) {
      expect(Math.abs(box.top - boxes[0].top)).toBeLessThanOrEqual(2);
      expect(box.text).toBeLessThan(box.line);
    }
  });

  test('Cancel keeps the EPG open and does not start playback', async ({ page }) => {
    await setup(page, partial);
    await openGuide(page);
    await focusPastProgramme(page);
    await expect(page.locator('.catchup-resume-prompt')).toBeVisible();

    await key(page, 39); // RIGHT → Start Over
    await key(page, 39); // RIGHT → Cancel
    await key(page, 13); // ENTER
    await expect(page.locator('.catchup-resume-prompt')).toBeHidden();
    await expect(page.locator('#view-epg')).toBeVisible();
    await expect(page.locator('#view-player')).toBeHidden();
  });

  // Magic-Remote/mouse parity: a real click on the program row opens the prompt,
  // and a click on Resume plays it — the click-driven activation path.
  test('a pointer click on the program opens the prompt, and clicking Resume plays it', async ({ page }) => {
    await setup(page, partial);
    await openGuide(page);

    await page.locator('#epg-programmes [data-prog-idx="0"]').click();
    await expect(page.locator('.catchup-resume-prompt')).toBeVisible();

    await page.locator('.catchup-resume-btn[data-action="resume"]').click();
    await expect(page.locator('#view-player')).toBeVisible();
    await expect(page.locator('.catchup-resume-prompt')).toBeHidden();
  });
});

test('a partial program opened from Search shows its resume prompt with the ring inside', async ({ page }) => {
  await setup(page, partial);
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'search');
  await page.locator('.tab-bar-search-input').fill('earlier');
  const result = page.locator('#view-search .search-program-row').filter({ hasText: 'Earlier Show' });
  await page.locator('.tab-bar-search-input').press('ArrowDown');
  await expect(result).toHaveClass(/\bfocused\b/);
  await page.keyboard.press('Enter');
  const prompt = page.locator('.catchup-resume-prompt');
  await expect(prompt).toBeVisible();

  await page.keyboard.press('ArrowRight');
  await expect(prompt.locator('.catchup-resume-btn[data-action="start-over"]')).toHaveClass(/\bfocused\b/);
  await expect(page.locator('#view-search .focused')).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await expect(prompt).toBeHidden();
  await expect(page.locator('#view-search')).toBeVisible();
  await expect(page.locator('#view-player')).toBeHidden();
  await expect(result).toHaveClass(/\bfocused\b/);
  await expect(page.locator('.focused:visible')).toHaveCount(1);
});

// Catch-up from the EPG on a fake element with a known duration, so the OSD
// can seek and the Pause path through the app sets the user-paused state.
async function startFakeCatchup(page: Page): Promise<void> {
  await setup(page);
  await neuterVideo(page);
  await openGuide(page);
  await focusPastProgramme(page);
  await expect(page.locator('#view-player')).toBeVisible();
  await page.locator('#video-player').evaluate((video: HTMLVideoElement) => {
    let paused = false;
    let time = 0;
    Object.defineProperty(video, 'duration', { configurable: true, get: () => 3600 });
    Object.defineProperty(video, 'currentTime', {
      configurable: true, get: () => time, set: (t: number) => { time = t; },
    });
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused });
    video.play = () => { paused = false; return Promise.resolve(); };
    video.pause = () => { paused = true; };
  });
}

const [ENTER, RIGHT, BACK, YELLOW] = [13, 39, 461, 405];

for (const layout of ['schedule', 'timeline']) {
  test(`Guide replay preview in ${layout} expands, returns and saves progress on Stop`, async ({ page }) => {
    await setup(page);
    await neuterVideo(page);
    await page.addInitScript(value => {
      localStorage.setItem('iptv_live_preview', 'true');
      localStorage.setItem('iptv_guide_layout', JSON.stringify(value));
    }, layout);
    await page.goto('/');
    await liveLoaded(page);
    await key(page, 403);
    const schedule = layout === 'schedule';
    await expect(page.locator(schedule ? '#epg-programmes' : '.epg-tl-info')).toContainText(
      schedule ? 'Earlier Show' : 'Live Show');
    await key(page, schedule ? RIGHT : 37);
    await key(page, ENTER);
    const slot = page.locator('.epg-preview-slot:not(.is-idle)');
    await expect(slot).toBeVisible();
    await expect(page.locator(schedule ? '.epg-preview-side .live-preview-title' : '.epg-preview-program'))
      .toHaveText('Earlier Show');
    const marked = page.locator(schedule ? '.epg-programme-item.is-playing' : '.tl-cell.is-playing');
    await expect(marked).toContainText('Earlier Show');
    expect(await marked.evaluate(row => {
      const marker = getComputedStyle(row, '::after');
      const text = row.querySelector('.epg-prog-time-col, .tl-title')!.getBoundingClientRect();
      const inset = parseFloat(marker.left);
      return inset === 16 && marker.borderLeftWidth === '10px'
        && marker.borderTopWidth === '7px' && marker.borderBottomWidth === '7px'
        && text.left - row.getBoundingClientRect().left >= inset + parseFloat(marker.borderLeftWidth) + 8;
    })).toBe(true);
    await expect(slot.locator('.live-preview-badge')).toHaveCount(0);
    const video = page.locator('#video-player');
    await video.evaluate((el: HTMLVideoElement) => {
      Object.defineProperty(el, 'duration', { configurable: true, value: 3600 });
      Object.defineProperty(el, 'currentTime', { configurable: true, writable: true, value: 900 });
      el.dispatchEvent(new Event('playing'));
      el.currentTime = 1800;
      el.dispatchEvent(new Event('timeupdate'));
      el.dataset.testSession = 'original';
      el.load = () => {
        delete el.dataset.testSession;
        el.currentTime = 0;
      };
    });
    const progress = page.locator('#view-epg .preview-replay [role="progressbar"]');
    await expect(progress).toHaveAttribute('aria-valuenow', '50');
    if (schedule) await key(page, ENTER);
    else await slot.click();
    await expect(page.locator('#view-player')).toBeVisible();
    await key(page, BACK);
    await key(page, BACK);
    await expect(slot).toBeVisible();
    await expect(video).toHaveAttribute('data-test-session', 'original');
    await expect(progress).toHaveAttribute('aria-valuenow', '50');
    await key(page, 413);
    if (schedule) await expect(page.locator('.epg-preview-side')).toHaveCount(0);
    else await expect(page.locator('.epg-preview-slot.is-idle')).toBeVisible();
    await expect(video).toHaveJSProperty('currentTime', 0);
    if (schedule) await expect(page.locator('.epg-catchup-badge.resume')).toBeVisible();
    await key(page, ENTER);
    await expect(page.locator('.catchup-resume-prompt')).toBeVisible();
    await key(page, ENTER);
    await expect(slot).toBeVisible();
    await video.evaluate(el => el.dispatchEvent(new Event('loadedmetadata')));
    await expect(video).toHaveJSProperty('currentTime', 1800);
    await expect(progress).toHaveAttribute('aria-valuenow', '50');
    if (schedule) {
      await expect(marked).toContainText('Earlier Show');
      await expect(marked.locator('.epg-catchup-badge, .epg-catchup-progress')).toHaveCount(0);
    }
  });
}

test('catch-up Back hides automatic tune-in info before leaving playback', async ({ page }) => {
  await startFakeCatchup(page);
  const [shown, hidden, left] = await pressStepsAndReadPlayer(page, [[], [BACK], [BACK]]);
  expect(shown).toMatchObject({ osd: true, paused: false });
  expect(hidden).toMatchObject({ player: true, osd: false, paused: false });
  expect(left).toMatchObject({ osdBefore: false, player: false });
  await liveLoaded(page);
});

test('catch-up Back hides a paused OSD, so Right reaches the menu, then leaves', async ({ page }) => {
  await startFakeCatchup(page);
  const [paused, seeked, hidden, menu, closed, left] = await pressStepsAndReadPlayer(page, [
    // OK applies the pending seek target without unpausing.
    [YELLOW, ENTER], [RIGHT, ENTER], [BACK], [RIGHT], [BACK], [BACK],
  ]);
  expect(paused).toMatchObject({ osd: true, message: false, paused: true, currentTime: 0 });
  expect(seeked).toMatchObject({ osd: true, menu: false, paused: true });
  expect(seeked.currentTime).toBeGreaterThan(0);
  expect(hidden).toMatchObject({ osdBefore: true, osd: false, player: true, paused: true });
  expect(menu).toMatchObject({ osd: false, menu: true, paused: true, currentTime: seeked.currentTime });
  expect(closed).toMatchObject({ osd: false, menu: false, player: true });
  expect(left.player).toBe(false);
  await liveLoaded(page);
});
