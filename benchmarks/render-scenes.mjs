import { channelPlaylist, guide } from '../e2e/fixtures/live.ts';

export const scenes = ['live', 'groups', 'settings', 'sidebar', 'guideChannels', 'guidePrograms', 'menu', 'aspect'];

const surfaces = {
  live: ['#view-channels .channel-item', 30],
  groups: ['#view-channels .group-item', 3],
  settings: ['.settings-nav-item', 4],
  sidebar: ['.sidebar-ch-item', 20],
  guideChannels: ['.epg-channel-item', 10],
  guidePrograms: ['.epg-programme-item', 3],
  menu: ['#player-menu.visible .menu-item:not([data-aspect-ratio])', 3],
  aspect: ['#player-menu.visible .menu-item[data-aspect-ratio]', 3],
};

const start = Date.UTC(2025, 0, 15, 15);
const now = start + 2 * 3600000;
const count = 156;
const playlist = channelPlaylist(count, { group: i => `Group ${1 + i % 8}` })
  .replaceAll('.m3u8', '.wav');
const xml = guide(count, { start });

// Silent native playback keeps the player open without video decode,
// error recovery, a streaming server, or changes to the application's timers.
function silentAudio() {
  const samples = 8000 * 120;
  const audio = Buffer.alloc(44 + samples, 128);
  audio.write('RIFF', 0);
  audio.writeUInt32LE(36 + samples, 4);
  audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(8000, 24);
  audio.writeUInt32LE(8000, 28);
  audio.writeUInt16LE(1, 32);
  audio.writeUInt16LE(8, 34);
  audio.write('data', 36);
  audio.writeUInt32LE(samples, 40);
  return audio;
}

const audio = silentAudio();

export function sceneKeyAt(scene, i) {
  const [, stride] = surfaces[scene];
  return i % (stride * 2) < stride ? 'ArrowDown' : 'ArrowUp';
}

// Read attributes only; layout work here would be recorded in the sample.
export function focusedKey({ selector, scene }) {
  const rings = document.querySelectorAll('.focused');
  const row = rings[0];
  if (rings.length !== 1 || !row.matches(selector) || !row.dataset.key?.trim()) {
    throw new Error(`${scene}: expected one focused row with a logical key; got ${rings.length} ring(s), ${row?.dataset.key ?? 'no key'}`);
  }
  return row.dataset.key;
}

export async function openScene(page, scene, origin) {
  if (!scenes.includes(scene)) throw new Error(`Unknown render scene: ${scene}`);
  const app = new URL(origin);
  if (app.protocol !== 'http:' || app.hostname !== '127.0.0.1' || app.origin !== origin) {
    throw new Error('Expected a loopback HTTP origin');
  }
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // Playwright's clock also replaces performance.mark, hiding our CDP boundaries.
  await page.addInitScript(fixed => {
    window.Date = new Proxy(Date, {
      construct: (target, args) => Reflect.construct(target, args.length ? args : [fixed]),
      apply: target => new target(fixed).toString(),
      get: (target, key) => key === 'now' ? () => fixed : target[key],
    });
  }, now);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.fallback();
    if (url.origin === 'http://host') {
      const headers = { 'access-control-allow-origin': '*' };
      if (url.pathname === '/playlist.m3u') return route.fulfill({ contentType: 'application/x-mpegurl', headers, body: playlist });
      if (url.pathname === '/guide.xml') return route.fulfill({ contentType: 'application/xml', headers, body: xml });
      if (/^\/\d+\.wav$/.test(url.pathname)) return route.fulfill({ contentType: 'audio/wav', headers, body: audio });
    }
    return route.abort();
  });
  await page.addInitScript(() => {
    localStorage.setItem('iptv_playlists', JSON.stringify([{ id: 'pl1', name: 'Playlist 1', url: 'http://host/playlist.m3u' }]));
    localStorage.setItem('iptv_manual_epg_sources', JSON.stringify([{ url: 'http://host/guide.xml', playlistIds: [] }]));
    localStorage.setItem('iptv_guide_layout', '"schedule"');
    localStorage.setItem('iptv_animation_mode', '"reduced"');
  });
  await page.goto(`${origin}/index.html`);
  await page.locator('#view-channels .channel-item.focused .channel-now').filter({ hasText: 'Show 1-4' }).waitFor();

  const press = key => page.keyboard.press(key);
  if (scene === 'live') {
    // Both builds initially render ch:0–35. Start inside that window so
    // the 30-down/30-up pass actually reaches previously unmounted rows.
    for (let i = 0; i < 16; i++) await press('ArrowDown');
    await page.locator('.channel-item.focused[data-key="ch:16"]').waitFor();
  } else if (scene === 'groups') {
    await press('ArrowLeft');
  } else if (['settings', 'guideChannels', 'guidePrograms'].includes(scene)) {
    const section = scene === 'settings' ? 'settings' : 'epg';
    await page.locator(`.tab-bar-item[data-section="${section}"]`).click();
    await page.mouse.move(0, 0);
    await press('ArrowDown');
    if (scene === 'guidePrograms') await press('ArrowRight');
  } else if (['sidebar', 'menu', 'aspect'].includes(scene)) {
    await press('Enter');
    await page.waitForFunction(() => document.querySelector('#video-player')?.readyState >= 3);
    await page.locator('#player-osd').waitFor({ state: 'hidden' });
    await press(scene === 'sidebar' ? 'ArrowLeft' : 'ArrowRight');
    // Hover a non-row to hold the overlay open through idle traces, then
    // restore keyboard focus without moving the pointer back off the panel.
    const header = scene === 'sidebar' ? '.player-sidebar.visible .sidebar-channel-title' : '#player-menu.visible .menu-header';
    await page.locator(header).hover();
    await press('ArrowDown');
    await press('ArrowUp');
    if (scene === 'aspect') {
      const menu = page.locator('#player-menu.visible');
      const action = menu.locator('[data-menu-action="__aspect_open__"]');
      const limit = await menu.locator('.menu-item').count();
      for (let i = 0; i < limit && !await action.evaluate(el => el.classList.contains('focused')); i++) {
        await press('ArrowDown');
      }
      await menu.locator('[data-menu-action="__aspect_open__"].focused').waitFor();
      await press('Enter');
    }
  }
  const [selector] = surfaces[scene];
  await page.locator(`${selector}.focused`).waitFor();
  const focus = () => page.evaluate(focusedKey, { selector, scene });
  await focus();
  return { keyAt: i => sceneKeyAt(scene, i), focus };
}
