// Run with node --experimental-strip-types and a silent test MP4 longer than 60 seconds.
// All requests are intercepted. Heap samples exclude native decoder and GPU allocations.
import { chromium, type Request } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { generateInteractiveFixture, interactivePlaylists } from '../fixtures/interactive.ts';
import { observeWorkers } from '../driver/worker-observer.ts';

const origin = 'http://localhost:38627';
const [file, dist = 'dist'] = process.argv.slice(2);
if (!file) throw new Error('Expected an MP4 path and optional preview directory');
const clip = await readFile(file);
const logo = await readFile('assets/icon130.png');
const fixture = generateInteractiveFixture(origin, {
  liveEntries: 57688, categories: 928, movies: 39227, series: 51408, m3uChannels: 1,
  epgProgrammes: 4, programmeTotal: 204884,
});
const streams = fixture.liveStreams.toString().replace('[{', '[{"direct_source":"' + origin + '/sample.mp4",');
const guide = fixture.epg.toString().replace(/<desc>/g, '<desc>' + 'Section '.repeat(19) + 'ç ');
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || undefined });
try {
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1920, height: 1080 } });
  const session = await page.context().newCDPSession(page);
  const workers = await observeWorkers(session, { cpuRate: 1, profile: false });
  const pending = new Set<Request>();
  page.on('request', request => pending.add(request));
  page.on('requestfinished', request => pending.delete(request));
  page.on('requestfailed', request => pending.delete(request));
  page.on('pageerror', error => { throw error; });
  const times = new Map<string, number>();
  const samples: Promise<void>[] = [];
  const mib = (n: number) => Math.round(n / 104857.6) / 10;
  let start = 0;
  function mark(stage: string): void {
    if (times.has(stage)) return;
    const ms = Date.now() - start;
    times.set(stage, ms);
    const requests = Array.from(pending).map(request => request.resourceType());
    samples.push(Promise.all([
      session.send('Runtime.getHeapUsage'), workers.sampleMemory(),
      page.evaluate(() => Array.from(document.querySelectorAll('video')).map(v => ({
        attached: !!(v.getAttribute('src') || v.querySelector('source[src]') || v.srcObject), ready: v.readyState, paused: v.paused, time: Math.round(v.currentTime * 10) / 10,
      }))),
    ]).then(([p, w, videos]) => {
      const main = p.usedSize + p.backingStorageSize;
      const worker = w.usedSize + (w.backingStorageSize ?? 0);
      console.log(JSON.stringify({ stage, ms, page: mib(main), worker: mib(worker), total: mib(main + worker), videos, requests }));
    }));
  }
  page.on('console', message => {
    const line = message.text();
    if (line.includes('event=playlist.load.completed')) mark('T1');
    if (line.includes('Auto-play resuming last channel')) mark('T3');
    if (line.includes('event=epg.xmltv.load.completed')) mark('guideReady');
    if (/^T[456]$/.test(line)) mark(line);
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    if (path.startsWith('/img/')) return route.fulfill({ body: logo, contentType: 'image/png' });
    if (path === '/' || /^\/(js|css|assets|resources)\/[\w./-]+$/.test(path)) {
      return route.fulfill({ path: dist + (path === '/' ? '/index.html' : path) });
    }
    if (path === '/sample.mp4') {
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
      const offset = Number(range?.[1] ?? 0);
      const end = Math.min(clip.length, range?.[2] ? Number(range[2]) + 1 : clip.length);
      if (offset >= end) return route.fulfill({ status: 416 });
      return route.fulfill({
        status: range ? 206 : 200, contentType: 'video/mp4', body: clip.subarray(offset, end),
        headers: range ? { 'Content-Range': `bytes ${offset}-${end - 1}/${clip.length}` } : {},
      });
    }
    if (path === '/get.php') return route.fulfill({ status: 502, body: '' });
    if (path === '/xmltv.php') {
      mark('T2');
      return route.fulfill({ body: guide, contentType: 'application/xml' });
    }
    if (path !== '/player_api.php') return route.abort();
    const action = url.searchParams.get('action');
    const body = action === 'get_live_streams' ? streams
      : action === 'get_live_categories' ? fixture.liveCategories : action ? '[]' : fixture.account;
    return route.fulfill({ body, contentType: 'application/json' });
  });
  await page.addInitScript(lists => {
    localStorage.iptv_playlists = JSON.stringify(lists);
    localStorage.iptv_auto_play = 'true';
    localStorage.iptv_live_preview = 'false';
    localStorage.iptv_last_channel = JSON.stringify({ index: 0 });
    const proto = HTMLMediaElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'src')!;
    Object.defineProperty(proto, 'src', { ...descriptor, set(value: string) {
      if (value && this instanceof HTMLVideoElement) console.log('T4');
      descriptor.set!.call(this, value);
    } });
    for (const event of ['loadedmetadata', 'playing']) {
      document.addEventListener(event, e => {
        if (e.target instanceof HTMLVideoElement) console.log(event === 'playing' ? 'T6' : 'T5');
      }, true);
    }
  }, interactivePlaylists(origin, 'searchSteady'));
  start = Date.now();
  mark('T0');
  await Promise.all(samples);
  await page.goto(origin, { waitUntil: 'commit' });
  for (const [stage, seconds] of [['T7', 5], ['T8', 30], ['T9', 60]] as const) {
    await page.waitForFunction(t => (document.querySelector('video')?.currentTime ?? 0) >= t, seconds, { timeout: 45000 });
    mark(stage);
    await Promise.all(samples);
  }
  for (let n = 0; n < 3 && await page.locator('#view-player').isVisible(); n++) await page.keyboard.press('Escape');
  await page.locator('#view-player').waitFor({ state: 'hidden', timeout: 5000 });
  await wait(10000);
  mark('T10');
  await Promise.all(samples);
  await workers.stop();
  for (let n = 0; n <= 10; n++) if (!times.has('T' + n)) throw new Error('Missing T' + n);
} finally {
  await browser.close();
}
