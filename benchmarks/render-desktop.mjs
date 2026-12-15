import { chromium } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { arch, cpus, platform } from 'node:os';
import { resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { positiveIntegerEnv } from './benchmark-shared.mjs';
import { processCosts, summarize, validCadence } from './render-metrics.mjs';
import { openScene, scenes } from './render-scenes.mjs';
import { analyzeTrace, dispatchTimes, traceCategories } from './render-trace.mjs';
import { bounded } from './app-teardown.mjs';

const origin = 'http://127.0.0.1:8080';
const viewport = { width: 1920, height: 1080 };
const intervalMs = 150;
const idleMs = 1000;
const tailMs = 1000;
const hash = data => createHash('sha256').update(data).digest('hex');

async function fingerprint(dir) {
  const files = ['index.html', 'js/app.js', 'js/app-worker.js',
    ...(await readdir(resolve(dir, 'css'))).sort().filter(f => f.endsWith('.css')).map(f => `css/${f}`)];
  const digest = createHash('sha256');
  for (const f of files) digest.update(f).update(await readFile(resolve(dir, f)));
  return { sha256: digest.digest('hex'), appSha256: hash(await readFile(resolve(dir, 'js/app.js'))) };
}

async function readTrace(cdp, count) {
  const complete = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve));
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
  const events = JSON.parse(Buffer.concat(chunks).toString()).traceEvents;
  return { metrics: analyzeTrace(events, count), dispatches: dispatchTimes(events) };
}

function cpuTimes() {
  const counters = cpus().map(c => c.times);
  return {
    idle: counters.reduce((sum, c) => sum + c.idle, 0),
    total: counters.reduce((sum, c) => sum + Object.values(c).reduce((a, b) => a + b, 0), 0),
  };
}

async function measure(dir, scene, count, trace) {
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  const timer = setTimeout(() => void browser.close(), count * intervalMs + 60000);
  try {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 1, locale: 'en-US',
      timezoneId: 'America/Los_Angeles', serviceWorkers: 'block' });
    page.setDefaultTimeout(15000);
    await page.context().route('**/*', route => {
      const url = new URL(route.request().url());
      const path = resolve(dir, `.${url.pathname === '/' ? '/index.html' : url.pathname}`);
      if (url.origin !== origin || !path.startsWith(dir + sep)) return route.abort();
      return route.fulfill({ path });
    });
    const { keyAt, focus } = await openScene(page, scene, origin);
    const received = await page.evaluateHandle(() => {
      const times = [];
      window.addEventListener('keydown', e => {
        if (e.isTrusted) times.push(performance.now());
      }, true);
      return times;
    });
    const cdp = await browser.newBrowserCDPSession();
    const processes = async () => (await cdp.send('SystemInfo.getProcessInfo')).processInfo;
    const mark = name => page.evaluate(label => { performance.mark(label); }, name);
    if (trace) {
      await cdp.send('Tracing.start', { transferMode: 'ReturnAsStream',
        traceConfig: { recordMode: 'recordAsMuchAsPossible', includedCategories: traceCategories } });
    }
    await sleep(2700); // Let the three sidebar nudges finish before measuring idle frames.
    const positions = [await focus()];
    if (trace) await mark('render-idle-start');
    await sleep(idleMs);
    if (trace) await mark('render-idle-end');
    const host = cpuTimes();
    const before = trace ? null : await processes();
    const start = performance.now();
    const sends = [];
    for (let i = 0; i < count; i++) {
      await sleep(Math.max(0, start + i * intervalMs - performance.now()));
      sends.push(performance.now() - start);
      await page.keyboard.press(keyAt(i));
      await sleep(45);
      const position = await focus();
      if (!position || position === positions[i]) throw Error(`${scene}: no movement at key ${i + 1}`);
      positions.push(position);
    }
    const dispatches = await received.evaluate(async (times, { count, tailMs, trace }) => {
      if (times.length !== count) throw Error(`Expected ${count} key events, received ${times.length}`);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, times.at(-1) + tailMs - performance.now())));
      if (trace) performance.mark('render-end');
      return times.map(t => t - times[0]);
    }, { count, tailMs, trace });
    const after = trace ? null : await processes();
    const end = cpuTimes();
    const idle = (end.idle - host.idle) / (end.total - host.total);
    if (await focus() !== positions.at(-1)) throw Error(`${scene}: unstable final focus`);
    if (trace) {
      // Verify trace support outside the measured window, even for compositor-only scenes.
      await page.evaluate(async () => {
        const probe = document.createElement('div');
        probe.style.cssText = 'position:fixed;top:0;left:0;width:64px;height:64px;background:red;z-index:2147483647';
        document.body.appendChild(probe);
        void probe.offsetWidth;
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
        probe.remove();
      });
    }
    const data = trace ? await readTrace(cdp, count) : { metrics: processCosts(before, after, count), dispatches };
    return { ...data, browser: browser.version(), sends, idle, path: hash(JSON.stringify(positions)) };
  } finally {
    clearTimeout(timer);
    await browser.close();
  }
}

async function samplePass(dir, scene, keys, trace) {
  const deadline = performance.now() + 600000;
  for (let attempt = 1; performance.now() < deadline; attempt++) {
    let quiet = 0;
    while (quiet < 2) {
      const a = cpuTimes();
      await sleep(1000);
      const b = cpuTimes();
      quiet = (b.idle - a.idle) / (b.total - a.total) >= 0.65 ? quiet + 1 : 0;
      if (performance.now() >= deadline) throw Error('Host still busy after ten minutes');
    }
    const result = await measure(dir, scene, keys, trace);
    const paced = validCadence(result.sends, result.dispatches, intervalMs);
    if (paced && result.idle >= 0.6) return result;
    console.warn(`${scene}: discarding noisy sample ${attempt} (idle ${result.idle}, paced ${paced})`);
  }
  throw Error(`Could not measure ${scene} reliably`);
}

export async function runDesktop(dirs, save) {
  const rounds = positiveIntegerEnv('RENDER_ROUNDS', 5);
  const keys = positiveIntegerEnv('RENDER_KEYS', 60);
  if (keys > 60) throw Error('RENDER_KEYS must not exceed 60');
  const selected = process.env.RENDER_SCENES?.split(',') ?? scenes;
  if (new Set(selected).size !== selected.length || selected.some(s => !scenes.includes(s))) {
    throw Error(`Select unique scenes from ${scenes.join(',')}`);
  }
  const profile = { platform: platform(), arch: arch(),
    viewport, rounds, keys, intervalMs, idleMs, tailMs,
    fixture: hash(Buffer.concat(await Promise.all(['./render-scenes.mjs', '../e2e/fixtures/live.ts']
      .map(f => readFile(new URL(f, import.meta.url)))))) };
  const paths = {};
  const builds = await Promise.all(dirs.map(async dir => ({ dir, build: await fingerprint(dir), samples: {} })));
  for (let round = 1; round <= rounds; round++) {
    for (const scene of selected) {
      for (const build of round % 2 ? builds : [...builds].reverse()) {
        const sample = { metrics: {} };
        for (const pass of ['cpu', 'trace']) {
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
      }
    }
  }
  return Promise.all(builds.map(async ({ dir, build, samples }) => {
    if ((await fingerprint(dir)).sha256 !== build.sha256) throw Error('Bundle changed during measurement');
    return { version: 1, target: 'desktop', timing: 'dispatch', profile, paths, build,
      scenes: Object.fromEntries(selected.map(s => [s, summarize(samples[s].map(r => r.metrics))])) };
  }));
}
