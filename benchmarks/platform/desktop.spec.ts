import { test, type Browser, type CDPSession, type Page } from '@playwright/test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { selectedSuite } from '../cli/registry.ts';
import { sceneNames } from '../cli/scenes.ts';
import { measureLogoScroll, runLogos, logoPng } from '../suites/logos.ts';
import { collect } from '../cli/collect.ts';
import { browserDriver } from '../driver/cdp.ts';
import { watchWarmCache } from '../driver/warm-cache.ts';
import { retainedCatalogBytes, withCategoryFallback } from '../driver/catalog.ts';
import { coldPlaylist, coreOptions, measureAfterLeave, runCore, runLargeLoads, startupReady } from '../suites/core.ts';
import { checkAllocationSampling, parserAllocation, rendererRssMiB, startGrowthRss } from '../driver/memory.ts';
import { posterWidth } from '../driver/posters.ts';
import { footprintScenes, runFootprint as measureFootprint } from '../suites/footprint.ts';
import { FIXTURE, KEY_SAMPLES, QUERY_SAMPLES, SCALE, largePlaylistOptions } from '../fixtures/workload.ts';
import { waitForPlaylistLoaded } from '../suites/startup.ts';
import { xmltvSource } from '../fixtures/xmltv.ts';
import { measureXMLTVPipelineBenchmark } from '../suites/parsers.ts';
import { cleanupBenchmarkFixture, measureFixtureSetup, rebuildBenchmarkCacheAccounting, rebuildBenchmarkDatabase } from '../fixtures/storage.ts';
import { measureLargePlaylistMemory } from '../suites/large-playlist.ts';
import { refreshOptions } from '../suites/playlist-refresh.ts';
import { measureLargePlaylistRefreshMemory, type LargePlaylistBenchmarkIo } from '../driver/large-playlist.ts';
import { mergeProfiles, observeWorkers } from '../driver/worker-observer.ts';
import { afterLeaveScenarios, type AfterLeaveIo } from '../suites/after-leave.ts';
import { installWriteProbe, trackWrites } from '../probes/cache-writes.ts';
import { measureWritePhase, runCacheWrites } from '../suites/cache-writes.ts';
import { installRenewalProbe, runCategoryGrid, measureCategoryRenewals, runCatalog } from '../suites/catalog.ts';
import { footprintProfile, selectedGrowthCases } from '../fixtures/profiles.ts';
import { guideSearchSample, runMemoryGrowth, workloadProfiles, type GrowthRss } from '../suites/memory-growth.ts';
import { releaseAppPage, withAppStopped, stopAppPage } from '../driver/app-teardown.ts';
import type { TeardownClient } from '../driver/app-teardown.ts';
import { numberOverride } from '../shared/helpers.ts';
import { INTERACTIVE_DEVICES, INTERACTIVE_FSYNC_MS, interactivePlaylists, interactiveWorkload } from '../fixtures/interactive.ts';
import { interactiveTimeout, measureInteractiveFlow, runInteractive, searchProbe, type FlowMode } from '../suites/interactive.ts';
import { disableInteractivePlayback, installIdbLatency, installInteractiveProbe } from '../probes/interactive.ts';
import { writeBenchmarkReport } from '../report/writer.ts';
import { type InteractiveFlow, type InteractiveServer } from '../fixtures/interactive.ts';
import { selectedPhases } from '../shared/phases.ts';
import { monitorHost } from './desktop-host.ts';
import type { DesktopHost } from '../metrics/desktop-host.ts';

const CPU_RATE = Number(process.env.BENCHMARK_CPU_RATE ?? '4');
const XMLTV_PIPELINE_URL = 'http://host/benchmark-guide.xml.gz';
const PLAYLIST_LOADED = { timeoutMs: 120_000 };
const { full: LARGE_PLAYLIST, filtered: LARGE_PLAYLIST_FILTERED } = largePlaylistOptions();
const LARGE_PLAYLIST_REFRESH = refreshOptions(LARGE_PLAYLIST);
const INTERACTIVE_DEVICE_NAME = process.env.BENCHMARK_INTERACTIVE_DEVICE ?? 'webos4';
if (!(INTERACTIVE_DEVICE_NAME in INTERACTIVE_DEVICES)) {
  throw new Error(`Unknown interactive device ${INTERACTIVE_DEVICE_NAME}`);
}
const INTERACTIVE_DEVICE = {
  ...INTERACTIVE_DEVICES[INTERACTIVE_DEVICE_NAME],
  ...numberOverride('cpuRate', 'BENCHMARK_INTERACTIVE_CPU_RATE'),
  ...numberOverride('idbReadMs', 'BENCHMARK_INTERACTIVE_IDB_READ_MS'),
  ...numberOverride('idbCommitMs', 'BENCHMARK_INTERACTIVE_IDB_COMMIT_MS'),
  fsyncMs: INTERACTIVE_FSYNC_MS,
  ...numberOverride('fsyncMs', 'BENCHMARK_INTERACTIVE_IDB_FSYNC_MS'),
};
// Chromium cannot throttle a worker, so by default the worker runs at desktop
// speed and its critical-path CPU is projected to the device. Throttling it
// through the debugger instead shows ordering effects but inflates its CPU.
const INTERACTIVE_WORKER_THROTTLE = process.env.BENCHMARK_INTERACTIVE_WORKER_THROTTLE === '1';
// A directory here makes every interactive run save a main-thread .cpuprofile.
const INTERACTIVE_PROFILE_DIR = process.env.BENCHMARK_INTERACTIVE_PROFILE_DIR;
const INTERACTIVE_RUN_TIMEOUT_MS = interactiveTimeout();
const selected = selectedSuite();
const partial = selectedPhases(process.env.BENCHMARK_PHASES);
const AFTER_LEAVE_SCENARIOS = afterLeaveScenarios();
// The after-leave phase, with the fixture installed again before it.
const AFTER_LEAVE_TIMEOUT_MS = 600_000;

test(`desktop benchmark: ${selected}`, async ({
  browser,
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'The benchmark uses Chromium heap metrics');
  if (['memory-growth', 'cache-writes', 'interactive'].includes(selected)) test.setTimeout(0);
  const rate = selected === 'core' || selected === 'after-leave' ? CPU_RATE
    : selected === 'interactive' || selected === 'memory-growth' ? INTERACTIVE_DEVICE.cpuRate : 1;
  const host = await monitorHost(browser, rate);
  await collect('desktop', selected, {
    host,
    core: () => desktopCore(browser, page),
    async logos() {
      const png = Buffer.from(await page.evaluate(logoPng), 'base64');
      return runLogos(browser.version(), png, process.env.BENCHMARK_SCENE?.split(',') ?? sceneNames.logos,
        async (origin, scene, mode, keys) => {
          const tab = await browser.newPage({ viewport: { width: 1920, height: 1080 }, timezoneId: 'UTC' });
          try {
            await tab.clock.setFixedTime(new Date('2024-03-09T12:10:00Z'));
            await tab.addInitScript(({ origin, scene }) => {
              localStorage.setItem('iptv_playlists', JSON.stringify([{ id: 'p1', name: 'Test', url: origin + '/list.m3u' }]));
              localStorage.setItem('iptv_guide_layout', JSON.stringify(scene === 'timeline' ? 'timeline' : 'schedule'));
            }, { origin, scene });
            await tab.goto('/');
            return await tab.evaluate(measureLogoScroll, { scene, mode, keys, origin });
          } finally {
            await tab.close();
          }
        });
    },
    async footprint() {
      await page.close();
      return { suites: { memory: { footprint: await runFootprint(browser) } } };
    },
    catalog: () => runCatalog(browser.version(), {
      pages: server => withCategoryGrid(browser, server),
      renewals: server => withCategoryRenewals(browser, server),
    }, process.env.BENCHMARK_SCENE),
    async profiles(name, selection) {
      if (name === 'cache-writes') return desktopCacheWrites(browser, selection, host);
      await page.close();
      const profiles = workloadProfiles(selectedGrowthCases(selection), {
        browserVersion: browser.version(),
        ...INTERACTIVE_DEVICE, workerThrottle: INTERACTIVE_WORKER_THROTTLE,
      });
      await runMemoryGrowth(selection, {
        cpuRate: INTERACTIVE_DEVICE.cpuRate,
        measure: (server, label) => runInteractiveFlow(browser, server, 'searchSteady', 'unthrottled', label, 'growth'),
        writeReport: (name, report) => writeBenchmarkReport(name, { target: 'desktop-chromium', profiles, ...report, host: host() }),
      });
    },
    async interactive() {
      const { config, suite, unsupported } = await runInteractive({
        ...interactiveWorkload(), name: INTERACTIVE_DEVICE_NAME, device: INTERACTIVE_DEVICE,
        workerThrottle: INTERACTIVE_WORKER_THROTTLE,
      }, (...args) => runInteractiveFlow(browser, ...args));
      return { browser: config.browser, interactive: config, suites: { interactive: suite }, unsupported };
    },
  });
  console.log(`Desktop host: ${JSON.stringify(host())}`);
});

async function desktopCore(browser: Browser, page: Page) {
  const loads = {
    largePlaylist: () => withPlaylistPage(browser, io => measureLargePlaylistMemory(LARGE_PLAYLIST, io)),
    filteredPlaylist: () => withPlaylistPage(browser, io => measureLargePlaylistMemory(LARGE_PLAYLIST_FILTERED, io)),
    refresh: () => withPlaylistPage(browser, io => measureLargePlaylistRefreshMemory(LARGE_PLAYLIST_REFRESH, io)),
  };
  if (selected === 'large-playlist') {
    await runLargeLoads(loads, true);
    return;
  }
  test.setTimeout(test.info().timeout + AFTER_LEAVE_TIMEOUT_MS);
  await page.route('**/benchmark-seed.html', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>Benchmark seed</title>',
  }));
  await page.route('http://127.0.0.1:8890/**', (route) => route.abort());
  const cold = coldPlaylist();
  const xmltv = xmltvSource(SCALE);
  await page.route('http://host/**', (route) => {
    const url = route.request().url();
    if (url === cold.url) {
      return route.fulfill({ contentType: cold.contentType, body: cold.body });
    }
    if (url === XMLTV_PIPELINE_URL) {
      return route.fulfill({
        contentType: 'application/gzip',
        body: xmltv.body,
      });
    }
    if (/^\/\d+$/.test(new URL(url).pathname)) {
      return route.fulfill({
        contentType: 'application/vnd.apple.mpegurl',
        body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n',
      });
    }
    return route.fulfill({ contentType: 'application/json', body: '[]' });
  });
  await page.addInitScript(() => {
    // Lets the Search samples wait until the app worker has exited.
    const workers = { live: 0 };
    (window as unknown as { __benchmarkAppWorkers: typeof workers }).__benchmarkAppWorkers = workers;
    const log = console.log;
    console.log = function (...args: unknown[]) {
      if (args.indexOf('event=worker.lifecycle.created') !== -1) workers.live++;
      if (args.indexOf('event=worker.lifecycle.terminated') !== -1) {
        workers.live = Math.max(0, workers.live - 1);
      }
      return log.apply(this, args);
    };
    const error = console.error;
    console.error = function (...args: unknown[]) {
      if (args.indexOf('event=worker.lifecycle.failed') !== -1) {
        workers.live = Math.max(0, workers.live - 1);
      }
      return error.apply(this, args);
    };
  });
  await page.addInitScript(() => {
    const media = HTMLMediaElement.prototype;
    media.load = function () { /* no-op */ };
    media.play = function () { return Promise.resolve(); };
  });
  const cdp = await page.context().newCDPSession(page);
  if (CPU_RATE !== 1) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
  }
  const teardownClient: TeardownClient = {
    call: (method, params) => cdp.send(method as never, params as never),
    on: (method, listener) => {
      cdp.on(method as never, listener);
      return () => { cdp.off(method as never, listener); };
    },
  };
  const stopApp = () => stopAppPage(teardownClient, fn => page.evaluate(fn));

  const installFixture = async () => {
    await page.evaluate(rebuildBenchmarkDatabase);
    return measureFixtureSetup(FIXTURE, {
      installParserBundle: async () => {
        // The stopped app document has no element to hold a script tag.
        const bundle = await readFile('test-output/benchmarks/parser-bundle.js', 'utf8');
        await page.evaluate((source) => { (0, eval)(source); }, bundle);
      },
      evaluate: (fn, options) => page.evaluate(fn, options),
    });
  };
  await page.goto('/benchmark-seed.html');
  const fixtureSetupMs = await installFixture();
  await page.evaluate(rebuildBenchmarkCacheAccounting);
  // Installs the fixture again over the run's state, with `extra` fixture
  // work before the cache accounting is rebuilt.
  const reinstallFixture = async <T>(extra?: () => Promise<T>) => {
    const stopped = await stopApp();
    try {
      await page.evaluate(cleanupBenchmarkFixture, FIXTURE);
      await installFixture();
      const result = extra ? await extra() : undefined;
      await page.evaluate(rebuildBenchmarkCacheAccounting);
      return { url: '/', fixture: result };
    } finally {
      await releaseAppPage(teardownClient, stopped);
    }
  };

  try {
    if (selected === 'after-leave') {
      const afterLeave = await runDesktopAfterLeaveBenchmark(page, cdp);
      return {
        target: 'desktop-chromium',
        generatedAt: new Date().toISOString(),
        scale: SCALE,
        keySamples: KEY_SAMPLES,
        querySamples: QUERY_SAMPLES,
        cpuRate: CPU_RATE,
        browser: await page.evaluate(() => navigator.userAgent),
        suites: { memory: { afterLeave } },
      };
    }
    const launch = async (url: string | null, first: boolean) => {
      if (first && url) await page.goto(url);
      else await page.reload();
      await page.evaluate(waitForPlaylistLoaded, PLAYLIST_LOADED);
    };
    const startupReadyMs = await startupReady(() => launch('/', true));
    const driver = browserDriver(cdp.send.bind(cdp), fn => page.evaluate(fn));
    const xmltvPipelineIo = {
      evaluate: driver.call,
      async startProcessMemorySampling() {
        const session = await browser.newBrowserCDPSession();
        const sampler = startGrowthRss(() => rendererRssMiB(session));
        return async () => {
          try {
            const { peakRssMiB } = await sampler.retained();
            return peakRssMiB === null ? null : { peakRssMiB };
          } finally {
            await session.detach();
          }
        };
      },
      collectGarbage: () => cdp.send('HeapProfiler.collectGarbage'),
      memoryUsed: () => cdp.send('Runtime.getHeapUsage'),
      delay: (milliseconds: number) =>
        new Promise<void>(resolve => setTimeout(resolve, milliseconds)),
    };
    const suites = await runCore({
      ...driver, ...loads,
      launch,
      reload: () => launch(null, false),
      installParser: () => installParser(page),
      pipeline: () => measureXMLTVPipelineBenchmark(xmltv.options(XMLTV_PIPELINE_URL), xmltvPipelineIo),
      async rendererMemory() {
        const session = await browser.newBrowserCDPSession();
        try {
          return { rssMiB: await rendererRssMiB(session), highWaterMiB: null };
        } finally {
          await session.detach();
        }
      },
      reinstall: reinstallFixture,
      afterLeave: () => runDesktopAfterLeaveBenchmark(page, cdp),
      async preload(probe) {
        await page.addInitScript(probe);
        return () => Promise.resolve();
      },
    }, { ...coreOptions, partial });
    const report = {
      target: 'desktop-chromium',
      ...(partial ? { partialSuites: partial } : {}),
      generatedAt: new Date().toISOString(),
      scale: SCALE,
      keySamples: KEY_SAMPLES,
      querySamples: QUERY_SAMPLES,
      cpuRate: CPU_RATE,
      browser: await page.evaluate(() => navigator.userAgent),
      fixtureSetupMs,
      suites: {
        ...suites,
        startup: { readyMs: startupReadyMs, ...suites.startup },
      },
    };
    return report;
  } finally {
    // As on the TV: the app's page stops before the restore, which runs only
    // once that is confirmed, and the page stays stopped if it fails.
    await withAppStopped(
      teardownClient,
      fn => page.evaluate(fn),
      () => page.evaluate(cleanupBenchmarkFixture, FIXTURE),
    );
  }
}

async function withPlaylistPage<T>(browser: Browser, measure: (io: LargePlaylistBenchmarkIo) => Promise<T>) {
  const context = await interactiveContext(browser);
  try {
    const page = await context.newPage();
    const browserCdp = await browser.newBrowserCDPSession();
    const pageCdp = await context.newCDPSession(page);
    return await measure({
      page,
      browserCdp,
      pageCdp,
      collectGarbage: () => pageCdp.send('HeapProfiler.collectGarbage'),
      delay: (milliseconds: number) =>
        new Promise<void>(resolve => setTimeout(resolve, milliseconds)),
    });
  } finally {
    await context.close();
  }
}

async function installParser(page: Page) {
  await page.addScriptTag({ content: await readFile('test-output/benchmarks/parser-bundle.js', 'utf8') });
}

function pageCall(page: Page): AfterLeaveIo['evaluate'] {
  return ((fn: unknown, arg?: unknown) => page.evaluate(fn as never, arg)) as AfterLeaveIo['evaluate'];
}

// What Search, the phone remote's search, Movies and Series, and the guide
// leave behind once the user is back on Live.
async function runDesktopAfterLeaveBenchmark(page: Page, cdp: CDPSession) {
  return measureAfterLeave({ scenarios: AFTER_LEAVE_SCENARIOS }, {
    workers: await observeWorkers(cdp, { cpuRate: 1, profile: false }),
    installParser: () => installParser(page),
    evaluate: pageCall(page),
    // Init scripts stay for the page's life; the probe acts only while
    // its session flag is set.
    addPreloadScript: async source => {
      await page.addInitScript({ content: source });
      return () => Promise.resolve();
    },
    reload: () => page.goto('/'),
    collectGarbage: () => cdp.send('HeapProfiler.collectGarbage'),
    pageHeapBytes: async () => (await cdp.send('Runtime.getHeapUsage')).usedSize,
  });
}

async function interactiveContext(browser: Browser) {
  return browser.newContext({
    baseURL: `http://localhost:${process.env.PREVIEW_PORT || 3000}`,
    viewport: { width: 1920, height: 1080 },
  });
}

async function seedInteractive(page: Page, server: InteractiveServer, flow: InteractiveFlow) {
  const context = page.context();
  await context.route('**/benchmark-seed.html', route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>Benchmark seed</title>',
  }));
  await context.route('http://127.0.0.1:8890/**', route => route.abort());
  await page.goto('/benchmark-seed.html');
  await page.evaluate((playlists) => {
    localStorage.clear();
    localStorage.setItem('iptv_playlists', JSON.stringify(playlists));
  }, interactivePlaylists(server.origin, flow));
}

async function prepareInteractivePage(page: Page, flow: InteractiveFlow) {
  await page.addInitScript(installInteractiveProbe, { ...searchProbe, watchTimeoutMs: INTERACTIVE_RUN_TIMEOUT_MS, flow });
  await disablePlayback(page);
}

async function disablePlayback(page: Page) {
  await page.addInitScript(disableInteractivePlayback);
}

async function runFootprint(browser: Browser) {
  const profile = footprintProfile(browser.version());
  const scenes = footprintScenes(selected === 'footprint' ? process.env.BENCHMARK_SCENE : undefined);
  const content = scenes.m3u || scenes.xmltv ? await readFile('test-output/benchmarks/parser-bundle.js', 'utf8') : undefined;
  const { footprint, samples } = await measureFootprint(profile, {
    timeoutMs: INTERACTIVE_RUN_TIMEOUT_MS,
    async withApp(server, work) {
      const context = await interactiveContext(browser);
      try {
        const page = await context.newPage();
        await seedInteractive(page, server, 'searchSteady');
        await disablePlayback(page);
        const cdp = await context.newCDPSession(page);
        const send = cdp.send.bind(cdp);
        const launch = async (preload?: string) => {
          if (preload) {
            await page.addInitScript(installIdbLatency, profile);
            await page.addInitScript(preload);
          }
          await page.goto('/');
        };
        return await work({
          ...browserDriver(send, fn => page.evaluate(fn)), launch,
          async retainedRss() {
            const session = await browser.newBrowserCDPSession();
            try {
              return await rendererRssMiB(session);
            } finally {
              await session.detach();
            }
          },
          observe: () => observeWorkers(cdp, { cpuRate: 1, profile: false }),
          posterWidth: () => posterWidth(send, listener => {
            cdp.on('Fetch.requestPaused', listener);
            return () => cdp.off('Fetch.requestPaused', listener);
          }, launch),
        });
      } finally {
        await context.close();
      }
    },
    async allocations(kind, origin, preflight) {
      const page = await browser.newPage();
      try {
        await page.goto(`${origin}/player_api.php`);
        await page.addScriptTag({ content });
        const cdp = await page.context().newCDPSession(page);
        const send = cdp.send.bind(cdp);
        if (preflight) await checkAllocationSampling(send);
        return await parserAllocation(send, kind, origin, profile);
      } finally {
        await page.close();
      }
    },
  }, scenes);
  await writeBenchmarkReport('footprint-samples.json', { profile, samples, posterWidthPx: footprint.posterWidthPx });
  return footprint;
}

async function withCategoryGrid(browser: Browser, server: InteractiveServer) {
  const context = await interactiveContext(browser);
  try {
    const page = await context.newPage();
    await seedInteractive(page, server, 'xtreamMovies');
    await disablePlayback(page);
    const cdp = await context.newCDPSession(page);
    const send = cdp.send.bind(cdp);
    await page.goto('/');
    return await runCategoryGrid(server, browserDriver(send, fn => page.evaluate(fn)),
      () => retainedCatalogBytes(send, () => page.workers().length));
  } finally {
    await context.close();
  }
}

async function withCategoryRenewals(browser: Browser, server: InteractiveServer) {
  const context = await interactiveContext(browser);
  try {
    return await measureCategoryRenewals(server, INTERACTIVE_RUN_TIMEOUT_MS, async (cold, measure) => {
      const page = await context.newPage();
      if (cold) await seedInteractive(page, server, 'searchSteady');
      else await page.addInitScript(installRenewalProbe);
      await prepareInteractivePage(page, 'searchSteady');
      const cdp = await context.newCDPSession(page);
      await withCategoryFallback(server.origin, cdp.send.bind(cdp), fn => {
        cdp.on('Fetch.requestPaused', fn);
        return () => cdp.off('Fetch.requestPaused', fn);
      }, async () => {
        await page.goto('/');
        await measure(fn => page.evaluate(fn));
      });
      await page.close();
    });
  } finally {
    await context.close();
  }
}

async function desktopCacheWrites(browser: Browser, selection: string, host: () => DesktopHost) {
  const points = selectedGrowthCases(selection);
  const profiles = workloadProfiles(points, { browserVersion: browser.version() });
  await runCacheWrites(points, {
    async withCase(server, _index, run) {
      const context = await interactiveContext(browser);
      try {
        await run(async (phase, hours) => {
          const page = await context.newPage();
          if (phase === 'cold') await seedInteractive(page, server, 'searchSteady');
          const writes = trackWrites(phase);
          let workers = 0;
          const errors: string[] = [];
          page.on('pageerror', error => errors.push(error.message));
          page.on('worker', worker => {
            if (worker.url().endsWith('/js/app-worker.js')) workers++;
          });
          page.on('console', message => writes.record(message.text()));
          await page.addInitScript(installWriteProbe);
          await page.addInitScript(offset => {
            const now = Date.now;
            Date.now = () => now() + offset;
          }, hours * 3600000);
          await prepareInteractivePage(page, 'searchSteady');
          await page.goto('/', { waitUntil: 'commit' });
          const sample = await measureWritePhase(server, {
            evaluate: fn => page.evaluate(fn),
            timeoutMs: INTERACTIVE_RUN_TIMEOUT_MS,
            async sample() { if (errors.length) throw new Error(errors[0]); },
            quiet: ms => writes.quiet(ms),
            observedWorkers: () => workers,
            report: writes.report,
          });
          await page.close();
          return sample;
        });
      } finally {
        await context.close();
      }
    },
    checkpoint: results => writeBenchmarkReport('cache-writes-latest.json', { target: 'desktop-chromium', profiles, results, host: host() }),
  });
}

// Each run starts from a fresh context with no playlist, catalog, EPG, or
// Search index cache. A Warm flow then launches once at full CPU speed over an
// unthrottled link to fill those caches, and measures the second launch.
async function runInteractiveFlow(
  browser: Browser,
  server: InteractiveServer,
  flow: InteractiveFlow,
  network: string,
  label: string,
  mode: FlowMode = 'interactive',
) {
  const device = INTERACTIVE_DEVICE;
  const context = await interactiveContext(browser);
  let session: CDPSession | undefined;
  let sampler: ReturnType<typeof startGrowthRss> | undefined;
  let rss: GrowthRss | undefined;
  try {
    const page = await context.newPage();
    await seedInteractive(page, server, flow);
    await page.addInitScript(installIdbLatency, device);
    await disablePlayback(page);
    const cdp = await context.newCDPSession(page);
    let probe: Awaited<ReturnType<Page['addInitScript']>> | undefined;
    const result = await measureInteractiveFlow(server, flow, network, label, mode, {
      timeoutMs: INTERACTIVE_RUN_TIMEOUT_MS, cpuRate: device.cpuRate, workerThrottle: INTERACTIVE_WORKER_THROTTLE,
    }, {
      evaluate: fn => page.evaluate(fn),
      snapshot: () => watchWarmCache(cdp.send.bind(cdp), (event, changed) => {
        cdp.on(event, changed);
        return () => cdp.off(event, changed);
      }),
      async launch(phase, appOnly) {
        if (mode === 'growth') {
          const browserCdp = await browser.newBrowserCDPSession();
          session = browserCdp;
          sampler = startGrowthRss(() => rendererRssMiB(browserCdp));
        }
        await probe?.dispose();
        probe = await page.addInitScript(installInteractiveProbe, {
          ...searchProbe, watchTimeoutMs: INTERACTIVE_RUN_TIMEOUT_MS, flow, phase, appOnly,
        });
        return page.goto('/', { waitUntil: 'commit' });
      },
      unload: () => page.goto('/benchmark-seed.html'),
      async observe(options) {
        if (device.cpuRate !== 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: device.cpuRate });
        if (INTERACTIVE_PROFILE_DIR) {
          await cdp.send('Profiler.enable');
          await cdp.send('Profiler.setSamplingInterval', { interval: 1000 });
          await cdp.send('Profiler.start');
        }
        return observeWorkers(cdp, options);
      },
      async navigationStart() {
        await cdp.send('Performance.enable');
        const { metrics } = await cdp.send('Performance.getMetrics');
        return metrics.find(metric => metric.name === 'NavigationStart')?.value ?? 0;
      },
      async stopProfiler(profiles) {
        if (!INTERACTIVE_PROFILE_DIR) return;
        const { profile } = await cdp.send('Profiler.stop');
        if (!profiles) return;
        await mkdir(INTERACTIVE_PROFILE_DIR, { recursive: true });
        await writeFile(path.join(INTERACTIVE_PROFILE_DIR, `${label}.cpuprofile`), JSON.stringify(profile));
        for (const [index, worker] of profiles.entries()) {
          const merged = mergeProfiles(worker.chunks);
          if (!merged) continue;
          await writeFile(
            path.join(INTERACTIVE_PROFILE_DIR, `${label}-worker${String(index + 1)}.cpuprofile`),
            JSON.stringify(merged),
          );
        }
      },
      async pageHeap(collect) {
        if (collect) {
          await cdp.send('HeapProfiler.enable');
          await cdp.send('HeapProfiler.collectGarbage');
        }
        const heap = await cdp.send('Runtime.getHeapUsage');
        if (collect && sampler) rss = await sampler.retained();
        return heap;
      },
      writeReport: writeBenchmarkReport,
    });
    if (mode === 'growth' && !rss) throw new Error('Missing growth RSS sampler');
    let guideSearch;
    if (mode === 'growth' && label === 'growth-epg-sparse') {
      await page.addScriptTag({ content: await readFile('test-output/benchmarks/parser-bundle.js', 'utf8') });
      guideSearch = await page.evaluate(guideSearchSample);
    }
    return { ...result, guideSearch, rss: rss ?? { peakRssMiB: null, retainedRssMiB: null } };
  } finally {
    await sampler?.stop();
    await session?.detach();
    await context.close();
  }
}
