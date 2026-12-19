import { expect, test, type Browser, type CDPSession, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import {
  FIXTURE_FORMATS,
  assertGroupBenchmarkScale,
  assertGuideTimelineBenchmark,
  assertColdLoadBenchmark,
  assertM3USearchBenchmark,
  assertParentalBenchmark,
  assertPointerBenchmark,
  assertStartupHoverBenchmark,
  assertRetainedMemory,
  assertXMLTVCatalogBenchmark,
  assertBenchmarkScale,
  buildM3UFixture,
  buildXMLTVPipelineFixture,
  cleanupBenchmarkFixture,
  measureFixtureSetup,
  installColdLoadFixture,
  installGuideTimelineFixture,
  installM3USearchFixture,
  installMixedScriptSearchFixture,
  rebuildBenchmarkCacheAccounting,
  installSettledWorkerProbe,
  installUniqueGroupFixture,
  inspectPointerBenchmark,
  measureDerivedIndexBenchmark,
  measureStartupHoverBenchmark,
  waitForStartupSettled,
  preparePointerBenchmark,
  rebuildBenchmarkDatabase,
  restoreGuideTimelineFixture,
  runGroupBenchmark,
  runGuideTimelineBenchmark,
  runM3USearchBenchmark,
  runSettledSearchBenchmark,
  assertSettledSearchBenchmark,
  runParentalBenchmark,
  measureXMLTVPipelineBenchmark,
  measureXMLTVCatalogBenchmark,
  runRawParserBenchmarks,
  runBenchmarkSuites,
  runViewReopenCycle,
  summarizeRetainedMemory,
  waitForPlaylistLoaded,
} from './benchmark-suite.mjs';
import {
  largePlaylistCategoryFilter,
  largePlaylistFilteredChannels,
  measureLargePlaylistMemory,
  LARGE_PLAYLIST_REFRESH_ACCOUNT_ID,
  largePlaylistRefreshRounds,
  measureLargePlaylistRefreshMemory,
} from './large-playlist-suite.mjs';
import type { LargePlaylistBenchmarkOptions } from './large-playlist-suite.mjs';
import { mergeProfiles, observeWorkers, workerBusySamples, type WorkerObserver } from './worker-observer.mjs';
import { afterLeaveScenarios, runAfterLeaveBenchmark } from './after-leave-suite.mjs';
import type { AfterLeaveIo } from './after-leave-suite.mjs';
import { installWriteProbe, trackWrites } from './cache-writes.mjs';
import {
  growthHeap,
  readGrowthStorage,
  runMemoryGrowth,
  selectedGrowthCases,
  searchHeapTimeline,
  type SearchHeapSample,
} from './memory-growth-suite.mjs';
import { releaseAppPage, withAppStopped, stopAppPage } from './app-teardown.mjs';
import type { TeardownClient } from './app-teardown.mjs';
import {
  listEnv,
  nonNegativeIntegerEnv,
  numberOverride,
  positiveIntegerEnv,
} from './benchmark-shared.mjs';
import {
  INTERACTIVE_DEFAULT_NETWORKS,
  INTERACTIVE_DEVICES,
  INTERACTIVE_FLOWS,
  INTERACTIVE_FSYNC_MS,
  INTERACTIVE_NEEDLE,
  INTERACTIVE_NETWORKS,
  aggregateInteractiveRuns,
  assertInteractiveFlow,
  installIdbLatency,
  installInteractiveProbe,
  interactiveBaseFlow,
  interactivePlaylists,
  readInteractiveProbe,
  readInteractiveProbeStatus,
  startInteractiveBenchmarkServer,
  summarizeInteractiveRun,
} from './interactive-suite.mjs';
import type {
  InteractiveFlow,
  InteractiveProbeConfig,
  InteractiveServer,
} from './interactive-suite.mjs';

const SCALE = Number(process.env.BENCHMARK_SCALE ?? '50000');
const KEY_SAMPLES = Number(process.env.BENCHMARK_KEY_SAMPLES ?? '30');
const QUERY_SAMPLES = Number(process.env.BENCHMARK_QUERY_SAMPLES ?? '5');
const CPU_RATE = Number(process.env.BENCHMARK_CPU_RATE ?? '4');
const FIXTURE = {
  scale: SCALE,
  ...FIXTURE_FORMATS,
  accountId: 'benchmark-x1',
  epgUrl: 'http://host/benchmark-epg',
  backupKey: '__tv_benchmark_backup__',
};
const COLD_PLAYLIST_URL = 'http://host/cold-list.m3u';
const XMLTV_PIPELINE_URL = 'http://host/benchmark-guide.xml.gz';
const PLAYLIST_LOADED = { timeoutMs: 120_000 };
const LARGE_PLAYLIST_ENTRIES = positiveIntegerEnv(
  'BENCHMARK_LARGE_PLAYLIST_ENTRIES',
  400_000,
);
const LARGE_PLAYLIST_LIVE = positiveIntegerEnv(
  'BENCHMARK_LARGE_PLAYLIST_LIVE',
  50_000,
);
const LARGE_PLAYLIST = {
  totalEntries: LARGE_PLAYLIST_ENTRIES,
  liveEntries: LARGE_PLAYLIST_LIVE,
  playlistBytes: positiveIntegerEnv(
    'BENCHMARK_LARGE_PLAYLIST_BYTES',
    128 * 1024 * 1024,
  ),
  sampleIntervalMs: positiveIntegerEnv('BENCHMARK_LARGE_PLAYLIST_SAMPLE_MS', 25),
  chunkBytes: positiveIntegerEnv('BENCHMARK_LARGE_PLAYLIST_CHUNK_BYTES', 64 * 1024),
  chunkDelayMs: nonNegativeIntegerEnv('BENCHMARK_LARGE_PLAYLIST_CHUNK_DELAY_MS', 0),
  expectedChannels: positiveIntegerEnv(
    'BENCHMARK_LARGE_PLAYLIST_EXPECTED_CHANNELS',
    LARGE_PLAYLIST_LIVE,
  ),
  timeoutMs: positiveIntegerEnv('BENCHMARK_LARGE_PLAYLIST_TIMEOUT_MS', 600_000),
  accountId: 'benchmark-large-playlist',
};
const LARGE_PLAYLIST_FILTER = largePlaylistCategoryFilter();
const LARGE_PLAYLIST_FILTERED = {
  ...LARGE_PLAYLIST,
  liveCategories: LARGE_PLAYLIST_FILTER,
  expectedChannels: largePlaylistFilteredChannels(LARGE_PLAYLIST_LIVE, LARGE_PLAYLIST_FILTER),
};
const LARGE_PLAYLIST_REFRESH = {
  ...LARGE_PLAYLIST,
  accountId: LARGE_PLAYLIST_REFRESH_ACCOUNT_ID,
  sampleIntervalMs: 250,
  refreshRounds: largePlaylistRefreshRounds(),
};
const LARGE_PLAYLIST_ONLY = process.env.BENCHMARK_LARGE_PLAYLIST_ONLY === '1';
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
const INTERACTIVE_RUNS = positiveIntegerEnv('BENCHMARK_INTERACTIVE_RUNS', 5);
// Chromium cannot throttle a worker, so by default the worker runs at desktop
// speed and its critical-path CPU is projected to the device. Throttling it
// through the debugger instead shows ordering effects but inflates its CPU.
const INTERACTIVE_WORKER_THROTTLE = process.env.BENCHMARK_INTERACTIVE_WORKER_THROTTLE === '1';
const INTERACTIVE_FIXTURE = {
  liveEntries: positiveIntegerEnv('BENCHMARK_INTERACTIVE_LIVE', 50_000),
  movies: positiveIntegerEnv('BENCHMARK_INTERACTIVE_MOVIES', 200_000),
  series: positiveIntegerEnv('BENCHMARK_INTERACTIVE_SERIES', 200_000),
  categories: positiveIntegerEnv('BENCHMARK_INTERACTIVE_CATEGORIES', 5_000),
  m3uChannels: positiveIntegerEnv('BENCHMARK_INTERACTIVE_M3U_CHANNELS', 200_000),
  epgProgrammes: positiveIntegerEnv('BENCHMARK_INTERACTIVE_EPG_PROGRAMMES', 2),
  ...(process.env.BENCHMARK_INTERACTIVE_M3U_HEADER
    ? { m3uHeader: process.env.BENCHMARK_INTERACTIVE_M3U_HEADER }
    : {}),
};
const INTERACTIVE_NETWORK_NAMES = listEnv(
  'BENCHMARK_INTERACTIVE_NETWORKS',
  INTERACTIVE_DEFAULT_NETWORKS,
);
for (const network of INTERACTIVE_NETWORK_NAMES) {
  if (!(network in INTERACTIVE_NETWORKS)) throw new Error(`Unknown network ${network}`);
}
const INTERACTIVE_FLOW_NAMES = listEnv(
  'BENCHMARK_INTERACTIVE_FLOWS',
  INTERACTIVE_FLOWS,
) as InteractiveFlow[];
// A directory here makes every interactive run save a main-thread .cpuprofile.
const INTERACTIVE_PROFILE_DIR = process.env.BENCHMARK_INTERACTIVE_PROFILE_DIR;
const INTERACTIVE_RUN_TIMEOUT_MS = positiveIntegerEnv(
  'BENCHMARK_INTERACTIVE_RUN_TIMEOUT_MS',
  600_000,
);
const INTERACTIVE_PROBE: Omit<InteractiveProbeConfig, 'flow'> = {
  needle: INTERACTIVE_NEEDLE,
  watchTimeoutMs: INTERACTIVE_RUN_TIMEOUT_MS,
  keyIntervalMs: 500,
  quietMs: 3_000,
  quietMaxBusyMs: 1_000,
  minSettleMs: 6_000,
  settleTimeoutMs: 180_000,
};
const INTERACTIVE_ONLY = process.env.BENCHMARK_INTERACTIVE_ONLY === '1';
const CATALOG_ONLY = process.env.BENCHMARK_CATALOG_ONLY === '1';
const MEMORY_GROWTH = process.env.BENCHMARK_MEMORY_GROWTH;
const CACHE_WRITES = process.env.BENCHMARK_CACHE_WRITES;
const AFTER_LEAVE_ONLY = process.env.BENCHMARK_AFTER_LEAVE_ONLY === '1';
const AFTER_LEAVE_SCENARIOS = afterLeaveScenarios();
// The after-leave phase, with the fixture installed again before it.
const AFTER_LEAVE_TIMEOUT_MS = 600_000;

test('records 50,000-item application benchmarks', async ({
  browser,
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'The benchmark uses Chromium heap metrics');
  if (CATALOG_ONLY) {
    if (MEMORY_GROWTH || CACHE_WRITES || INTERACTIVE_ONLY || AFTER_LEAVE_ONLY || LARGE_PLAYLIST_ONLY) {
      throw new Error('Run catalog benchmarks separately');
    }
    await runCatalogBenchmark(browser);
    return;
  }
  if (CACHE_WRITES) {
    if (MEMORY_GROWTH) throw new Error('Run cache writes separately from memory growth');
    test.setTimeout(0);
    await runCacheWrites(browser, CACHE_WRITES);
    return;
  }
  if (MEMORY_GROWTH) {
    test.setTimeout(0);
    const profiles = workloadProfiles(MEMORY_GROWTH, browser, {
      ...INTERACTIVE_DEVICE, workerThrottle: INTERACTIVE_WORKER_THROTTLE,
    });
    await runMemoryGrowth(MEMORY_GROWTH, {
      cpuRate: INTERACTIVE_DEVICE.cpuRate,
      measure: (server, label) => runInteractiveFlow(browser, server, 'searchSteady', 'unthrottled', label, 'growth'),
      writeReport: (name, report) => writeBenchmarkReport(name, { profiles, ...report }),
    });
    return;
  }
  if (LARGE_PLAYLIST_ONLY) {
    const result = await runDesktopLargePlaylistBenchmark(browser, LARGE_PLAYLIST);
    console.log(`Large playlist benchmark result: ${JSON.stringify(result)}`);
    const filtered = await runDesktopLargePlaylistBenchmark(browser, LARGE_PLAYLIST_FILTERED);
    console.log(`Filtered large playlist benchmark result: ${JSON.stringify(filtered)}`);
    const refresh = await runDesktopLargePlaylistRefreshBenchmark(browser);
    console.log(`Large playlist refresh benchmark result: ${JSON.stringify(refresh)}`);
    return;
  }
  // The cold-launch phase takes many minutes at full scale, so it runs only on
  // request.
  if (INTERACTIVE_ONLY) {
    test.setTimeout(0);
    const { config, suite } = await runDesktopInteractiveBenchmark(browser);
    await writeBenchmarkReport('interactive-latest.json', {
      version: 1,
      target: 'desktop-chromium',
      generatedAt: new Date().toISOString(),
      browser: config.browser,
      interactive: config,
      suites: { interactive: suite },
    });
    return;
  }
  test.setTimeout(test.info().timeout + AFTER_LEAVE_TIMEOUT_MS);
  await page.route('**/benchmark-seed.html', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>Benchmark seed</title>',
  }));
  await page.route('http://127.0.0.1:8890/**', (route) => route.abort());
  const coldPlaylist = buildM3UFixture(SCALE);
  const xmltvPipelineFixture = buildXMLTVPipelineFixture(SCALE);
  const compressedXMLTV = gzipSync(Buffer.from(xmltvPipelineFixture.text));
  await page.route('http://host/**', (route) => {
    const url = route.request().url();
    if (url === COLD_PLAYLIST_URL) {
      return route.fulfill({
        contentType: 'application/vnd.apple.mpegurl',
        body: coldPlaylist,
      });
    }
    if (url === XMLTV_PIPELINE_URL) {
      return route.fulfill({
        contentType: 'application/gzip',
        body: compressedXMLTV,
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
      return result;
    } finally {
      await releaseAppPage(teardownClient, stopped);
    }
  };

  try {
    if (AFTER_LEAVE_ONLY) {
      const afterLeave = await runDesktopAfterLeaveBenchmark(page, cdp);
      await writeBenchmarkReport('after-leave-latest.json', {
        version: 1,
        target: 'desktop-chromium',
        generatedAt: new Date().toISOString(),
        scale: SCALE,
        keySamples: KEY_SAMPLES,
        querySamples: QUERY_SAMPLES,
        cpuRate: CPU_RATE,
        browser: await page.evaluate(() => navigator.userAgent),
        suites: { memory: { afterLeave } },
      });
      return;
    }
    const startupStarted = Date.now();
    await page.goto('/');
    await page.evaluate(waitForPlaylistLoaded, PLAYLIST_LOADED);
    const startupReadyMs = Date.now() - startupStarted;
    const startupSettle = await page.evaluate(waitForStartupSettled, {});
    const startupHover = await page.evaluate(measureStartupHoverBenchmark);
    assertStartupHoverBenchmark(startupHover);
    await page.addScriptTag({
      content: await readFile('test-output/benchmarks/parser-bundle.js', 'utf8'),
    });
    const parsers = await page.evaluate(runRawParserBenchmarks, { scale: SCALE });
    await cdp.send('HeapProfiler.collectGarbage');
    const xmltvPipelineOptions = {
      url: XMLTV_PIPELINE_URL,
      compressedBytes: compressedXMLTV.byteLength,
      uncompressedBytes: Buffer.byteLength(xmltvPipelineFixture.text),
      channelIds: xmltvPipelineFixture.channelIds,
      channelNames: xmltvPipelineFixture.channelNames,
    };
    const xmltvPipelineIo = {
      evaluate: (fn: unknown, arg?: unknown) => page.evaluate(fn as never, arg),
      collectGarbage: () => cdp.send('HeapProfiler.collectGarbage'),
      memoryUsed: () => cdp.send('Runtime.getHeapUsage'),
      delay: (milliseconds: number) =>
        new Promise<void>(resolve => setTimeout(resolve, milliseconds)),
    };
    parsers.xmltvPipeline = await measureXMLTVPipelineBenchmark(
      xmltvPipelineOptions,
      xmltvPipelineIo,
    );
    await cdp.send('HeapProfiler.collectGarbage');
    const suites = await page.evaluate(runBenchmarkSuites, {
      keySamples: KEY_SAMPLES,
      querySamples: QUERY_SAMPLES,
    });
    suites.parsers = parsers;
    const pointer = await page.evaluate(preparePointerBenchmark);
    await page.mouse.move(pointer.x, pointer.y);
    await page.mouse.down();
    await page.mouse.up();
    const pointerReport = await page.evaluate(inspectPointerBenchmark);
    assertPointerBenchmark(pointerReport, SCALE);
    suites.interactions.magicRemote = pointerReport;

    await cdp.send('HeapProfiler.collectGarbage');
    const beforeReopen = await cdp.send('Runtime.getHeapUsage');
    const reopenHeap: number[] = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      await page.evaluate(runViewReopenCycle);
      await cdp.send('HeapProfiler.collectGarbage');
      reopenHeap.push((await cdp.send('Runtime.getHeapUsage')).usedSize);
    }
    const retained = summarizeRetainedMemory(beforeReopen.usedSize, reopenHeap);
    assertRetainedMemory(retained);
    const heap = await cdp.send('Runtime.getHeapUsage');
    // Runs last of the in-page work: its multi-megabyte feed would otherwise
    // skew the reopen heap samples measured above.
    parsers.xmltvCatalog = await measureXMLTVCatalogBenchmark(SCALE, {
      evaluate: (fn, arg) => page.evaluate(fn as never, arg),
      collectGarbage: () => cdp.send('HeapProfiler.collectGarbage'),
      heapUsed: async () => (await cdp.send('Runtime.getHeapUsage')).usedSize,
    });
    assertXMLTVCatalogBenchmark(parsers.xmltvCatalog);
    const parental = await runDesktopParentalBenchmark(page);
    assertParentalBenchmark(parental, SCALE);
    suites.parental = parental;
    // The Timeline swaps in its own guide, so it runs on a reload of its own
    // after the suites that use the main guide and restores that guide after.
    const timelineGuide = await page.evaluate(installGuideTimelineFixture, FIXTURE);
    await page.reload();
    await page.evaluate(waitForPlaylistLoaded, PLAYLIST_LOADED);
    // A name-matched channel's programme in Live means the guide is restored.
    await page.locator('#view-channels .channel-item[data-channel-index="2"] .channel-now')
      .waitFor({ timeout: PLAYLIST_LOADED.timeoutMs });
    await page.evaluate(waitForStartupSettled, {});
    const timeline = await page.evaluate(runGuideTimelineBenchmark, { keySamples: KEY_SAMPLES });
    assertGuideTimelineBenchmark(timeline, SCALE);
    (suites.epg as Record<string, unknown>).timeline = {
      ...timeline,
      programmesInGuide: timelineGuide.programmes,
    };
    await page.evaluate(restoreGuideTimelineFixture, timelineGuide.original);
    await page.evaluate(installM3USearchFixture, FIXTURE);
    await page.reload();
    await page.evaluate(waitForPlaylistLoaded, PLAYLIST_LOADED);
    suites.search.m3u = await page.evaluate(
      runM3USearchBenchmark,
      { querySamples: QUERY_SAMPLES },
    );
    assertM3USearchBenchmark(suites.search.m3u);
    await page.evaluate(installUniqueGroupFixture, FIXTURE);
    const groupStartupStarted = Date.now();
    await page.reload();
    await page.evaluate(waitForPlaylistLoaded, PLAYLIST_LOADED);
    const groups = await page.evaluate(runGroupBenchmark, { keySamples: KEY_SAMPLES });
    groups.startupMs = Date.now() - groupStartupStarted;
    assertGroupBenchmarkScale(groups, SCALE);
    suites.groups = groups;
    await page.evaluate(installColdLoadFixture, {
      accountId: FIXTURE.accountId,
      url: COLD_PLAYLIST_URL,
    });
    const coldStarted = performance.now();
    await page.reload();
    await page.evaluate(waitForPlaylistLoaded, PLAYLIST_LOADED);
    const coldResult = await page.evaluate(() => {
      const totalSize = parseFloat(
        document.querySelector<HTMLElement>('.channel-list-spacer')?.style.height || '0',
      );
      return {
        rendered: document.querySelectorAll('.channel-item').length,
        channels: Math.round(totalSize / 88),
      };
    });
    const coldLoad = {
      readyMs: Math.round((performance.now() - coldStarted) * 10) / 10,
      ...coldResult,
    };
    assertColdLoadBenchmark(coldLoad, SCALE);
    suites.coldLoad = coldLoad;
    const largePlaylist = await runDesktopLargePlaylistBenchmark(browser, LARGE_PLAYLIST);
    const largePlaylistFiltered = await runDesktopLargePlaylistBenchmark(
      browser,
      LARGE_PLAYLIST_FILTERED,
    );
    const largePlaylistRefresh = await runDesktopLargePlaylistRefreshBenchmark(browser);
    await page.addScriptTag({
      content: await readFile('test-output/benchmarks/parser-bundle.js', 'utf8'),
    });
    parsers.derivedIndexes = await measureDerivedIndexBenchmark(
      { scale: SCALE },
      {
        evaluate: (fn, arg) => page.evaluate(fn as never, arg),
        collectGarbage: () => cdp.send('HeapProfiler.collectGarbage'),
      },
    );
    assertBenchmarkScale(suites, SCALE);
    // The earlier suites changed the account and the guide.
    await reinstallFixture();
    const afterLeave = await runDesktopAfterLeaveBenchmark(page, cdp);
    // Settled Search runs last, on a fixture installed again, so its renamed
    // channels and stored indexes reach no other suite.
    const settledFixture = (await reinstallFixture(() =>
      page.evaluate(installMixedScriptSearchFixture, FIXTURE)))!;
    await page.addInitScript(installSettledWorkerProbe);
    const runSettledSearch = async (label: string, catalogs: boolean) => {
      if (catalogs) await page.goto('/');
      else await page.reload();
      await page.evaluate(waitForPlaylistLoaded, PLAYLIST_LOADED);
      await page.evaluate(waitForStartupSettled, {});
      const settled = await page.evaluate(runSettledSearchBenchmark, {
        querySamples: QUERY_SAMPLES,
        catalogs,
        channels: settledFixture.channels,
        programmes: settledFixture.programmes,
        guideTitle: settledFixture.guideTitle,
        expected: settledFixture.expected,
      });
      assertSettledSearchBenchmark(label, settled, settledFixture);
      return settled;
    };
    suites.search.xtream.settled = await runSettledSearch('Xtream', true);
    await page.evaluate(installM3USearchFixture, FIXTURE);
    suites.search.m3u.settled = await runSettledSearch('M3U', false);
    const report = {
      version: 1,
      target: 'desktop-chromium',
      generatedAt: new Date().toISOString(),
      scale: SCALE,
      keySamples: KEY_SAMPLES,
      querySamples: QUERY_SAMPLES,
      cpuRate: CPU_RATE,
      browser: await page.evaluate(() => navigator.userAgent),
      fixtureSetupMs,
      suites: {
        startup: {
          readyMs: startupReadyMs,
          rendered: suites.channelList.rendered,
          ...startupHover,
          settle: startupSettle,
        },
        ...suites,
        memory: {
          usedHeapMiB: Math.round(heap.usedSize / 1_048_576 * 10) / 10,
          totalHeapMiB: Math.round(heap.totalSize / 1_048_576 * 10) / 10,
          retained,
          largePlaylist,
          largePlaylistFiltered,
          largePlaylistRefresh,
          afterLeave,
        },
      },
    };
    await writeBenchmarkReport('latest.json', report);
  } finally {
    // As on the TV: the app's page stops before the restore, which runs only
    // once that is confirmed, and the page stays stopped if it fails.
    await withAppStopped(
      teardownClient,
      fn => page.evaluate(fn),
      () => page.evaluate(cleanupBenchmarkFixture, FIXTURE),
    );
  }
});

// The PIN is set through the UI, and parental controls are turned off again
// afterwards so the later suites run without them. The TV uses runParental
// in tv-runner.mjs, which restores the device's own record.
async function runDesktopParentalBenchmark(page: Page) {
  await page.locator('.tab-bar-item[data-section="settings"]').click();
  await page.locator('#manage-parental-controls').click();
  const prompt = page.locator('.parental-pin-prompt');
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(prompt.locator('h2')).toContainText('Confirm');
  await prompt.locator('.parental-pin-input').fill('1234');
  await expect(page.locator('#view-parental-controls')).toBeVisible();
  const report = await page.evaluate(runParentalBenchmark, { keySamples: KEY_SAMPLES });
  await page.locator('[data-parental-tab="options"]').click();
  const power = page.locator('#view-parental-controls .source-toggle');
  await power.click();
  await expect(power).toHaveAttribute('aria-pressed', 'false');
  await page.locator('[data-parental-back]').click();
  return report;
}

async function runDesktopLargePlaylistBenchmark(
  browser: Browser,
  options: LargePlaylistBenchmarkOptions,
) {
  const context = await browser.newContext({
    baseURL: `http://localhost:${process.env.PREVIEW_PORT || 3000}`,
    viewport: { width: 1920, height: 1080 },
  });
  try {
    const page = await context.newPage();
    const browserCdp = await browser.newBrowserCDPSession();
    const pageCdp = await context.newCDPSession(page);
    return await measureLargePlaylistMemory(options, {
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

async function runDesktopLargePlaylistRefreshBenchmark(browser: Browser) {
  const context = await browser.newContext({
    baseURL: `http://localhost:${process.env.PREVIEW_PORT || 3000}`,
    viewport: { width: 1920, height: 1080 },
  });
  try {
    const page = await context.newPage();
    const browserCdp = await browser.newBrowserCDPSession();
    const pageCdp = await context.newCDPSession(page);
    return await measureLargePlaylistRefreshMemory(LARGE_PLAYLIST_REFRESH, {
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

// What Search, the phone remote's search, Movies and Series, and the guide
// leave behind once the user is back on Live.
async function runDesktopAfterLeaveBenchmark(page: Page, cdp: CDPSession) {
  const workers = await observeWorkers(cdp, { cpuRate: 1, profile: false });
  try {
    return await runAfterLeaveBenchmark({
      accountId: FIXTURE.accountId,
      epgUrl: FIXTURE.epgUrl,
      scenarios: AFTER_LEAVE_SCENARIOS,
    }, {
      evaluate: ((fn: unknown, arg?: unknown) => page.evaluate(fn as never, arg)) as AfterLeaveIo['evaluate'],
      delay: (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds)),
      // Init scripts stay for the page's life; the probe acts only while
      // its session flag is set.
      addPreloadScript: async (source: string) => {
        await page.addInitScript({ content: source });
        return () => Promise.resolve();
      },
      reload: () => page.goto('/'),
      collectGarbage: () => cdp.send('HeapProfiler.collectGarbage'),
      pageHeapBytes: async () => (await cdp.send('Runtime.getHeapUsage')).usedSize,
      workers,
      log: message => console.log(message),
    });
  } finally {
    await workers.stop();
  }
}

async function writeBenchmarkReport(name: string, report: unknown) {
  const outputDir = path.join(process.cwd(), 'test-output', 'benchmarks');
  await mkdir(outputDir, { recursive: true });
  const outputPath = path.join(outputDir, name);
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Benchmark report: ${outputPath}`);
}

// Cold-launch time-to-interactive: each flow starts the app with an empty
// profile against a local Xtream/M3U/XMLTV server at TV CPU and storage speed.
async function runDesktopInteractiveBenchmark(browser: Browser) {
  const server = await startInteractiveBenchmarkServer(INTERACTIVE_FIXTURE);
  console.log(`Interactive fixture: ${JSON.stringify(server.fixture)}`);
  console.log(
    `Interactive device: ${INTERACTIVE_DEVICE_NAME} ${JSON.stringify(INTERACTIVE_DEVICE)}`,
  );
  let userAgent = '';
  try {
    const suite: Record<string, Record<string, unknown>> = {};
    for (const network of INTERACTIVE_NETWORK_NAMES) {
      const flows: Record<string, unknown> = {};
      for (const flow of INTERACTIVE_FLOW_NAMES) {
        const runs = [];
        for (let run = 0; run < INTERACTIVE_RUNS; run++) {
          const label = `${network}-${flow}-${String(run + 1)}`;
          const result = await runInteractiveFlow(browser, server, flow, network, label);
          // The app-only launch below resets the request stats.
          const { byRoute, timeline } = server.stats;
          const app = await runInteractiveFlow(browser, server, flow, network, label, 'appOnly');
          userAgent = result.userAgent;
          runs.push(withCatalogRequestRates(
            summarizeInteractiveRun(result.raw, app.raw),
            byRoute,
          ));
          console.log(
            `Interactive ${network} ${flow} run ${String(run + 1)}/${String(INTERACTIVE_RUNS)}: `
              + JSON.stringify(runs[runs.length - 1]),
          );
          console.log(`Interactive requests: ${JSON.stringify(byRoute)}`);
          if (INTERACTIVE_PROFILE_DIR) {
            console.log(`Interactive request timeline: ${JSON.stringify(timeline)}`);
          }
        }
        const report = aggregateInteractiveRuns(runs);
        if (!process.env.BENCHMARK_INTERACTIVE_ALLOW_INCOMPLETE) {
          assertInteractiveFlow(flow, report, server.fixture);
        }
        flows[flow] = report;
      }
      suite[network] = flows;
    }
    return {
      config: {
        browser: userAgent,
        device: INTERACTIVE_DEVICE_NAME,
        cpuRate: INTERACTIVE_DEVICE.cpuRate,
        workerThrottle: INTERACTIVE_WORKER_THROTTLE,
        idbLatency: {
          readMs: INTERACTIVE_DEVICE.idbReadMs,
          commitMs: INTERACTIVE_DEVICE.idbCommitMs,
          fsyncMs: INTERACTIVE_DEVICE.fsyncMs,
        },
        runs: INTERACTIVE_RUNS,
        fixture: server.fixture,
        networks: INTERACTIVE_NETWORK_NAMES,
        flows: INTERACTIVE_FLOW_NAMES,
      },
      suite,
    };
  } finally {
    await server.close();
  }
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

async function prepareInteractivePage(page: Page, flow: InteractiveFlow, appOnly = false) {
  await page.addInitScript(installInteractiveProbe, { ...INTERACTIVE_PROBE, flow, appOnly });
  await disablePlayback(page);
}

async function disablePlayback(page: Page) {
  await page.addInitScript(() => {
    const media = HTMLMediaElement.prototype;
    media.load = function () { /* no-op */ };
    media.play = function () { return Promise.resolve(); };
  });
}

const CATALOG_FIXTURE = {
  liveEntries: 50, movies: 100_000, series: 50, m3uChannels: 1, epgProgrammes: 2,
  exportMovies: 0, exportSeries: 0,
};

async function runCatalogBenchmark(browser: Browser) {
  const categories = 100;
  const measure = async <T>(count: number, run: (server: InteractiveServer) => Promise<T>) => {
    const server = await startInteractiveBenchmarkServer({ ...CATALOG_FIXTURE, categories: count });
    try {
      return await run(server);
    } finally {
      await server.close();
    }
  };
  const pages = await measure(1, server => measureCategoryPages(browser, server));
  const renewals = await measure(categories, server => measureCategoryRenewals(browser, server));
  const profile = { ...CATALOG_FIXTURE, categories, browserVersion: browser.version() };
  const result = { label: 'movies', ...pages, ...renewals };
  console.log(`Catalog: ${JSON.stringify(result)}`);
  await writeBenchmarkReport('catalog-latest.json', { profiles: { movies: profile }, results: [result] });
}

async function measureCategoryPages(browser: Browser, server: InteractiveServer) {
  const context = await interactiveContext(browser);
  try {
    const page = await context.newPage();
    await seedInteractive(page, server, 'xtreamMovies');
    await disablePlayback(page);
    const cdp = await context.newCDPSession(page);
    const retained = async () => {
      await expect.poll(() => page.workers().length, { timeout: 30_000 }).toBe(0);
      await cdp.send('HeapProfiler.collectGarbage');
      const heap = await cdp.send('Runtime.getHeapUsage');
      if (!Number.isFinite(heap.backingStorageSize)) throw new Error('Missing page backing store size');
      return heap.usedSize + heap.backingStorageSize;
    };
    const grid = page.locator('#view-movies .catalog-grid');
    const open = async () => {
      await page.locator('.tab-bar-item[data-section="movies"]').click();
      await page.locator('#view-movies .catalog-see-all').waitFor({ state: 'attached' });
      await page.locator('#view-movies [data-rail-see-all]').click();
      await grid.locator('[data-grid-index="0"]').waitFor();
      await expect(page.locator('#view-movies .catalog-sidebar-item.active .catalog-sidebar-count'))
        .toHaveText(String(CATALOG_FIXTURE.movies));
    };
    await page.goto('/');
    const live = page.locator('#view-channels .channel-item').first();
    await live.waitFor();
    await page.evaluate(waitForStartupSettled, { timeoutMs: 60_000 });
    const delta = (bytes: number) => Math.round(bytes / 1_048_576 * 100) / 100;
    const first = await retained();
    await open();
    const coldMiB = delta(await retained() - first);
    await page.locator('.tab-bar-item[data-section="live"]').click();
    await live.waitFor();
    const before = await retained();
    await open();
    const warmMiB = delta(await retained() - before);
    for (const index of [CATALOG_FIXTURE.movies / 2, CATALOG_FIXTURE.movies - 1, 0]) {
      await grid.evaluate((el, fraction) => { el.scrollTop = el.scrollHeight * fraction; },
        index === 0 ? 0 : index === CATALOG_FIXTURE.movies - 1 ? 1 : 0.5);
      await grid.locator(`[data-grid-index="${index}"]`).waitFor({ state: 'attached' });
    }
    const jumpMiB = delta(await retained() - before);
    expect(server.stats.byRoute['get_vod_streams&category_id']).toBe(1);
    return { coldMiB, warmMiB, jumpMiB };
  } finally {
    await context.close();
  }
}

async function measureCategoryRenewals(browser: Browser, server: InteractiveServer) {
  const context = await interactiveContext(browser);
  try {
    // A panel returning no unfiltered titles forces the production partition fallback.
    await context.route(`${server.origin}/player_api.php*`, route => {
      const params = new URL(route.request().url()).searchParams;
      return params.get('action') === 'get_vod_streams' && !params.has('category_id')
        ? route.fulfill({ json: [], headers: { 'access-control-allow-origin': '*' } }) : route.continue();
    });
    let renewalTx = 0;
    const renewed = new Set<string>();
    for (const cold of [true, false]) {
      const page = await context.newPage();
      if (cold) await seedInteractive(page, server, 'searchSteady');
      server.setNetwork(INTERACTIVE_NETWORKS.unthrottled);
      if (!cold) {
        page.on('console', message => {
          const prefix = 'benchmark:renewed:';
          if (!message.text().startsWith(prefix)) return;
          renewalTx++;
          for (const key of JSON.parse(message.text().slice(prefix.length))) renewed.add(key);
        });
        await page.addInitScript(() => {
          const now = Date.now;
          Date.now = () => now() + 7 * 3600000;
          const transactions = new WeakMap<IDBTransaction, string[]>();
          const put = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function (value, key) {
            const request = put.call(this, value, key);
            if (this.name === 'cache-meta' && typeof value.key === 'string'
              && value.key.includes('|vod_streams|') && value.state?.freshSince > value.timestamp) {
              const tx = this.transaction;
              let keys = transactions.get(tx);
              if (!keys) {
                keys = [];
                transactions.set(tx, keys);
                tx.addEventListener('complete', () => console.debug('benchmark:renewed:' + JSON.stringify(keys)));
              }
              keys.push(value.key);
            }
            return request;
          };
        });
      }
      await prepareInteractivePage(page, 'searchSteady');
      await page.goto('/');
      await expect.poll(async () => {
        const state = await page.evaluate(readInteractiveProbeStatus);
        if (state?.error) throw new Error(state.error);
        return state?.done && !state.pending.length && (cold || renewed.size === server.fixture.categories);
      }, { timeout: INTERACTIVE_RUN_TIMEOUT_MS }).toBe(true);
      const raw = (await page.evaluate(readInteractiveProbe))!;
      const run = summarizeInteractiveRun(raw);
      assertInteractiveFlow('searchSteady', aggregateInteractiveRuns([run]), server.fixture);
      expect(run.search.partialCatalogs).toBe(0);
      expect(server.stats.byRoute['get_vod_streams&category_id']).toBe(server.fixture.categories);
      await page.close();
    }
    return { renewalTx, renewed: renewed.size };
  } finally {
    await context.close();
  }
}

// Include every requested case even in a checkpoint written mid-sweep.
function workloadProfiles(selection: string, browser: Browser, settings = {}) {
  return Object.fromEntries(selectedGrowthCases(selection).map(({ label, ...fixture }) =>
    [label, { ...fixture, browserVersion: browser.version(), ...settings }]));
}

async function runCacheWrites(browser: Browser, selection: string) {
  const profiles = workloadProfiles(selection, browser);
  const results = [];
  for (const point of selectedGrowthCases(selection)) {
    const server = await startInteractiveBenchmarkServer(point);
    const context = await interactiveContext(browser);
    try {
      for (const [phase, hours] of [
        ['cold', 0], ['warm', 0], ['unchanged', 7], ['renewed', 7], ['changed', 14],
      ] as const) {
        const page = await context.newPage();
        if (phase === 'cold') await seedInteractive(page, server, 'searchSteady');
        if (phase === 'changed') server.changeGuideTitle();
        server.setNetwork(INTERACTIVE_NETWORKS.unthrottled);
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
        const started = performance.now();
        let idleSince = 0;
        for (;;) {
          const status = await page.evaluate(readInteractiveProbeStatus);
          if (errors.length || status?.error) throw new Error(errors[0] ?? status?.error);
          const now = performance.now();
          if (now - started > INTERACTIVE_RUN_TIMEOUT_MS) throw new Error(`Write probe timed out: ${point.label}/${phase}`);
          if (!status?.done || status.pending.length) idleSince = 0;
          else if (!idleSince) idleSince = now;
          else if (now - idleSince >= INTERACTIVE_PROBE.quietMs && writes.quiet(INTERACTIVE_PROBE.quietMs)) break;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        const raw = (await page.evaluate(readInteractiveProbe))!;
        const run = summarizeInteractiveRun(raw);
        assertInteractiveFlow('searchSteady', aggregateInteractiveRuns([run]), server.fixture);
        const requests = server.stats.byRoute;
        const refresh = phase === 'unchanged' || phase === 'changed';
        if (raw.channels !== point.liveEntries || run.search.partialCatalogs || !raw.marks.allResults
          || (refresh && (!requests['/xmltv.php'] || !requests['/get.php']))) {
          throw new Error(`Incomplete write sample: ${point.label}/${phase}`);
        }
        const storage = await page.evaluate(readGrowthStorage);
        const totals = writes.report(workers);
        results.push({ label: point.label, phase, ...totals, requests, storage });
        console.log(`Writes ${point.label}/${phase}: ${totals.cacheTx} cache transactions, `
          + `${totals.userTx} user transactions, ${totals.writeRequests} cache requests, `
          + `${totals.logicalWriteBytes} logical bytes`);
        await page.close();
        await writeBenchmarkReport('cache-writes-latest.json', { profiles, results });
      }
    } finally {
      await context.close();
      await server.close();
    }
  }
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
  mode: 'interactive' | 'appOnly' | 'growth' = 'interactive',
) {
  const appOnly = mode === 'appOnly';
  const measureGrowth = mode === 'growth';
  const context = await interactiveContext(browser);
  try {
    const page = await context.newPage();
    await seedInteractive(page, server, flow);
    await page.addInitScript(installIdbLatency, INTERACTIVE_DEVICE);
    await prepareInteractivePage(page, flow, appOnly);
    const cdp = await context.newCDPSession(page);
    const samples: SearchHeapSample[] = [];
    const heap = { peak: 0, workerPeak: 0, totalPeak: 0 };
    const waitForProbe = async (observer?: WorkerObserver) => {
      const started = Date.now();
      let idleSince: number | undefined;
      for (;;) {
        await new Promise(resolve => setTimeout(resolve, 250));
        const status = await page.evaluate(readInteractiveProbeStatus);
        if (observer) {
          const { usedSize, backingStorageSize } = await cdp.send('Runtime.getHeapUsage');
          const worker = await observer.sampleMemory();
          const workerUsed = worker.usedSize;
          if (!measureGrowth || (Number.isFinite(worker.backingStorageSize) && Number.isFinite(backingStorageSize))) {
            heap.peak = Math.max(heap.peak, usedSize);
            heap.workerPeak = Math.max(heap.workerPeak, workerUsed);
            heap.totalPeak = Math.max(heap.totalPeak, usedSize + workerUsed);
          }
          if (!appOnly && flow.startsWith('search') && status) {
            const endMs = await page.evaluate(() => performance.now());
            samples.push({
              atMs: status.atMs, endMs, pending: status.pending, pageBytes: usedSize, workerBytes: workerUsed,
              ...(measureGrowth && {
                pageBackingBytes: backingStorageSize, workerBackingBytes: worker.backingStorageSize,
              }),
            });
          }
        }
        if (status?.done) {
          // Keep sampling delayed writes without moving the UI timing marks.
          if (!measureGrowth || status.error) return (await page.evaluate(readInteractiveProbe))!;
          if (status.pending.includes('search.persist')) idleSince = undefined;
          else if (idleSince === undefined) idleSince = status.atMs;
          else if (status.atMs - idleSince >= INTERACTIVE_PROBE.quietMs) return (await page.evaluate(readInteractiveProbe))!;
        }
        if (Date.now() - started > INTERACTIVE_RUN_TIMEOUT_MS) {
          const raw = await page.evaluate(readInteractiveProbe);
          throw new Error(`Interactive ${flow} run timed out: ${JSON.stringify(raw?.marks)}`);
        }
      }
    };
    if (interactiveBaseFlow(flow) !== flow) {
      server.setNetwork(INTERACTIVE_NETWORKS.unthrottled);
      await page.goto('/', { waitUntil: 'commit' });
      const seeded = await waitForProbe();
      if (seeded.error) throw new Error(`Interactive ${flow} seed launch failed: ${seeded.error}`);
      if (!seeded.seeded) {
        throw new Error(`Interactive ${flow} seed launch did not settle with its caches written`);
      }
      // Unload the seeded app at full speed, so its teardown and last writes
      // stay out of the measured launch, which then starts from a blank page
      // as a cold flow's does.
      await page.goto('/benchmark-seed.html');
    }
    server.setNetwork(INTERACTIVE_NETWORKS[network]);
    if (INTERACTIVE_DEVICE.cpuRate !== 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: INTERACTIVE_DEVICE.cpuRate });
    if (INTERACTIVE_PROFILE_DIR) {
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.setSamplingInterval', { interval: 1000 });
      await cdp.send('Profiler.start');
    }
    const workers = await observeWorkers(cdp, {
      cpuRate: INTERACTIVE_WORKER_THROTTLE ? INTERACTIVE_DEVICE.cpuRate : 1,
      profile: !measureGrowth,
    });
    await page.goto('/', { waitUntil: 'commit' });
    const raw = await waitForProbe(workers);
    if (appOnly) {
      await workers.stop();
      if (INTERACTIVE_PROFILE_DIR) await cdp.send('Profiler.stop');
      return { raw, userAgent: '', growth: null, storage: null };
    }
    // Taken before the observer detaches; a worker the app already stopped
    // when idle retains nothing.
    const workerMemory = await workers.sampleMemory({ collect: true });
    const workerRetained = workerMemory.usedSize;
    const workerProfiles = await workers.stop();
    await cdp.send('Performance.enable');
    const { metrics } = await cdp.send('Performance.getMetrics');
    const navigationStart = metrics.find(metric => metric.name === 'NavigationStart')?.value ?? 0;
    raw.workerBusy = workerBusySamples(workerProfiles.flatMap(worker => worker.chunks), navigationStart);
    raw.workerCpu = {
      cpuMs: workerProfiles.reduce((sum, worker) => sum + worker.cpuMs, 0),
      pausedMs: workerProfiles.reduce((sum, worker) => sum + worker.pausedMs, 0),
      rate: INTERACTIVE_DEVICE.cpuRate,
      throttled: INTERACTIVE_WORKER_THROTTLE,
    };
    if (INTERACTIVE_PROFILE_DIR) {
      const { profile } = await cdp.send('Profiler.stop');
      await mkdir(INTERACTIVE_PROFILE_DIR, { recursive: true });
      await writeFile(path.join(INTERACTIVE_PROFILE_DIR, `${label}.cpuprofile`), JSON.stringify(profile));
      for (const [index, worker] of workerProfiles.entries()) {
        const merged = mergeProfiles(worker.chunks);
        if (!merged) continue;
        await writeFile(
          path.join(INTERACTIVE_PROFILE_DIR, `${label}-worker${String(index + 1)}.cpuprofile`),
          JSON.stringify(merged),
        );
      }
    }
    await cdp.send('HeapProfiler.enable');
    await cdp.send('HeapProfiler.collectGarbage');
    const pageMemory = await cdp.send('Runtime.getHeapUsage');
    const { usedSize } = pageMemory;
    const mib = (bytes: number) => Math.round(bytes / 1024 / 1024 * 10) / 10;
    raw.heap = {
      peakMiB: mib(Math.max(heap.peak, usedSize)),
      retainedMiB: mib(usedSize),
      workerPeakMiB: mib(heap.workerPeak),
      workerRetainedMiB: mib(workerRetained),
      totalPeakMiB: mib(heap.totalPeak),
      totalRetainedMiB: mib(usedSize + workerRetained),
    };
    if (samples.length) {
      await writeBenchmarkReport(`${label}-heap.json`, searchHeapTimeline(samples, raw));
    }
    const growth = measureGrowth ? growthHeap(samples, pageMemory, workerMemory) : null;
    const storage = measureGrowth ? await page.evaluate(readGrowthStorage) : null;
    return { raw, growth, storage, userAgent: await page.evaluate(() => navigator.userAgent) };
  } finally {
    await context.close();
  }
}

// A Search load stops at its time budget, so a faster app fetches more
// categories and does more IndexedDB work; per-request rates stay comparable.
function withCatalogRequestRates(
  run: Record<string, any>,
  byRoute: Record<string, number>,
): Record<string, any> {
  const requests = (byRoute['get_vod_streams&category_id'] ?? 0)
    + (byRoute['get_series&category_id'] ?? 0);
  if (!run.search || !run.idb || !requests) return run;
  const rate = (count: number) => Math.round(count / requests * 100) / 100;
  run.idb.catalogRequests = requests;
  run.idb.readsPerCatalogRequest = rate(run.idb.reads);
  run.idb.commitsPerCatalogRequest = rate(run.idb.commits);
  return run;
}
