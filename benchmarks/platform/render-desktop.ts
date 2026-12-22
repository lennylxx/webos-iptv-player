import { chromium, type CDPSession } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { cpuTimes, monitorHost } from './desktop-host.ts';
import { idleBeforeFloor, idleDuringFloor } from '../metrics/desktop-host.ts';
import { resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { adaptiveRender, collectedRender, processCosts, stableRender, validCadence,
  type Metrics, type RenderGate } from '../metrics/render.ts';
import { fixRenderClock, renderAssets, renderNow, renderPlan, timing, viewport } from '../fixtures/render.ts';
import { renderDriver, renderFixtureHash } from '../driver/trace-render.ts';
import { analyzeTrace, dispatchTimes, traceCategories, type TraceEvent } from '../driver/trace.ts';
import { bounded } from '../driver/app-teardown.ts';
import { BENCHMARK_VERSION } from '../report/version.ts';

type Pass = { sends: number[]; dispatches: number[]; hostIdle: number };
type Sample = { metrics: Metrics; path?: string; cpu?: Pass; trace?: Pass };
type Samples = Record<string, Sample[]>;

const origin = 'http://127.0.0.1:8080';
const { intervalMs } = timing;
const media = 'http://host';
const { playlist, xml, audio } = renderAssets(media);
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export async function fingerprint(dir: string) {
  const files = ['index.html', 'js/app.js', 'js/app-worker.js',
    ...(await readdir(resolve(dir, 'css'))).sort().filter(f => f.endsWith('.css')).map(f => `css/${f}`)];
  const digest = createHash('sha256');
  for (const f of files) digest.update(f).update(await readFile(resolve(dir, f)));
  return { sha256: digest.digest('hex'), appSha256: hash(await readFile(resolve(dir, 'js/app.js'))) };
}

async function readTrace(cdp: CDPSession, count: number) {
  const complete = new Promise<{ stream?: string; dataLossOccurred?: boolean }>(resolve =>
    cdp.once('Tracing.tracingComplete', resolve));
  await cdp.send('Tracing.end');
  const { stream, dataLossOccurred } = await bounded(complete, 15000, 'Chromium render trace');
  if (dataLossOccurred || !stream) throw Error('Incomplete Chromium trace');
  const chunks = [];
  try {
    for (;;) {
      const chunk = await cdp.send('IO.read', { handle: stream, size: 1024 * 1024 });
      chunks.push(Buffer.from(chunk.data, chunk.base64Encoded ? 'base64' : 'utf8'));
      if (chunk.eof) break;
    }
  } finally {
    await cdp.send('IO.close', { handle: stream });
  }
  const events: TraceEvent[] = JSON.parse(Buffer.concat(chunks).toString()).traceEvents;
  return { metrics: analyzeTrace(events, count), dispatches: dispatchTimes(events) };
}

async function measure(dir: string, scene: string, count: number, trace: boolean) {
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  const timer = setTimeout(() => void browser.close(), count * intervalMs + 60000);
  try {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 1, locale: 'en-US',
      timezoneId: 'America/Los_Angeles', serviceWorkers: 'block' });
    page.setDefaultTimeout(15000);
    await page.context().route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === media) {
        const headers = { 'access-control-allow-origin': '*' };
        if (url.pathname === '/list.m3u') return route.fulfill({ contentType: 'application/x-mpegurl', headers, body: playlist });
        if (url.pathname === '/guide.xml') return route.fulfill({ contentType: 'application/xml', headers, body: xml });
        if (url.pathname === '/1.wav') return route.fulfill({ contentType: 'audio/wav', headers, body: audio });
      }
      const path = resolve(dir, `.${url.pathname === '/' ? '/index.html' : url.pathname}`);
      if (url.origin !== origin || !path.startsWith(dir + sep)) return route.abort();
      return route.fulfill({ path });
    });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(fixRenderClock, renderNow);
    await page.addInitScript(origin => {
      localStorage.setItem('iptv_playlists', JSON.stringify([{ id: 'benchmark-render', name: 'Render', url: `${origin}/list.m3u` }]));
      localStorage.setItem('iptv_manual_epg_sources', JSON.stringify([{ url: `${origin}/guide.xml`, playlistIds: [] }]));
      localStorage.setItem('iptv_guide_layout', '"schedule"');
      localStorage.setItem('iptv_animation_mode', '"reduced"');
    }, media);
    await page.goto(`${origin}/index.html`);
    const session = await page.context().newCDPSession(page);
    const driver = renderDriver(session.send.bind(session), media, async (...keys) => {
      for (const key of keys) await page.keyboard.press(key);
    });
    const setup = await driver.open(scene, count);
    const cdp = await browser.newBrowserCDPSession();
    const processes = async () => (await cdp.send('SystemInfo.getProcessInfo')).processInfo;
    if (trace) {
      await cdp.send('Tracing.start', { transferMode: 'ReturnAsStream',
        traceConfig: { recordMode: 'recordAsMuchAsPossible', includedCategories: traceCategories } });
    }
    await driver.arm(setup);
    const host = cpuTimes();
    const before = trace ? null : await processes();
    const start = performance.now();
    const sends = [];
    for (let i = 0; i < count; i++) {
      await sleep(Math.max(0, start + i * intervalMs - performance.now()));
      sends.push(performance.now() - start);
      await page.keyboard.press(setup.keys[i]);
    }
    const { dispatches, path } = await driver.finish();
    const after = before && await processes();
    const end = cpuTimes();
    const idle = (end.idle - host.idle) / (end.total - host.total);
    if (trace) await driver.probe();
    const data = before && after ? { metrics: processCosts(before, after, count), dispatches } : await readTrace(cdp, count);
    return { ...data, browser: browser.version(), sends, idle, path };
  } finally {
    clearTimeout(timer);
    await browser.close();
  }
}

async function samplePass(dir: string, scene: string, keys: number, trace: boolean) {
  const deadline = performance.now() + 600000;
  for (let attempt = 1; performance.now() < deadline; attempt++) {
    let quiet = 0;
    while (quiet < 2) {
      const a = cpuTimes();
      await sleep(1000);
      const b = cpuTimes();
      quiet = (b.idle - a.idle) / (b.total - a.total) >= idleBeforeFloor ? quiet + 1 : 0;
      if (performance.now() >= deadline) throw Error('Host still busy after ten minutes');
    }
    const result = await measure(dir, scene, keys, trace);
    const paced = validCadence(result.sends, result.dispatches, intervalMs);
    if (paced && result.idle >= idleDuringFloor) return result;
    console.warn(`${scene}: discarding noisy sample ${attempt} (idle ${result.idle}, paced ${paced})`);
  }
  throw Error(`Could not measure ${scene} reliably`);
}

export async function runDesktop(dirs: string[], save: (name: string, samples: Samples) => Promise<void>, gate?: RenderGate) {
  const { rounds, keys, selected } = renderPlan();
  const workload = { platform: platform(), arch: arch(),
    viewport, rounds, keys, ...timing,
    fixture: renderFixtureHash() };
  const profile: typeof workload & { browser?: string } = workload;
  const paths: Record<string, string> = {};
  const builds = await Promise.all(dirs.map(async dir => ({ dir, build: await fingerprint(dir), samples: {} as Samples })));
  const adaptive = adaptiveRender(keys, builds.length);
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  const host = await monitorHost(browser, 1).finally(() => browser.close());
  const done = new Set<string>();
  for (let round = 1; round <= rounds; round++) {
    for (const scene of selected) {
      if (done.has(scene)) continue;
      for (const build of round % 2 ? builds : [...builds].reverse()) {
        const sample: Sample = { metrics: {} };
        for (const pass of ['cpu', 'trace'] as const) {
          console.log(`${round}/${rounds} ${build.build.sha256.slice(0, 8)} ${scene} ${pass}`);
          const result = await samplePass(build.dir, scene, keys, pass === 'trace');
          profile.browser ??= result.browser;
          paths[scene] ??= result.path;
          sample.path = result.path;
          if (result.browser !== profile.browser || result.path !== paths[scene]) {
            throw Error(`${scene}: browser or focus trajectory changed`);
          }
          sample[pass] = { sends: result.sends, dispatches: result.dispatches, hostIdle: result.idle };
          Object.assign(sample.metrics, result.metrics);
        }
        (build.samples[scene] ??= []).push(sample);
        await save(build.build.sha256, build.samples);
        if (adaptive && stableRender(scene, build.samples[scene].map(r => r.metrics), gate)) done.add(scene);
      }
    }
  }
  return Promise.all(builds.map(async ({ dir, build, samples }) => {
    if ((await fingerprint(dir)).sha256 !== build.sha256) throw Error('Bundle changed during measurement');
    return { version: BENCHMARK_VERSION, target: 'desktop', timing: 'dispatch', profile, paths, build, host: host(),
      ...collectedRender(Object.fromEntries(selected.map(s => [s, samples[s].map(r => r.metrics)])), rounds) };
  }));
}
