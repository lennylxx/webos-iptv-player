#!/usr/bin/env node
// Node/CDP orchestration for the LG webOS TV benchmark. Connects to the
// already-running, already-installed app over the CDP endpoint used by
// `scripts/tv.sh`, injects the shared fixtures/measurements from
// `benchmark-suite.mjs` via `Runtime.evaluate`, and writes the TV report.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { xtreamEpgUrl } from '../src/utils/xtream-url.ts';
import {
  connectCdpWithAresFallback,
  resolveConfiguredDeviceIp,
} from '../scripts/cdp-client.mjs';
import {
  FIXTURE_FORMATS,
  measureFixtureSetup,
  installColdLoadFixture,
  buildM3UFixture,
  cleanupBenchmarkFixture,
  measureDerivedIndexBenchmark,
  measureXMLTVCatalogBenchmark,
  runRawParserBenchmarks,
  runViewReopenCycle,
  installUniqueGroupFixture,
  installM3USearchFixture,
  installMixedScriptSearchFixture,
  rebuildBenchmarkCacheAccounting,
  installSettledWorkerProbe,
  measureHostedXMLTVPipelineBenchmark,
  startTvRendererRssSampler,
  runM3USearchBenchmark,
  runSettledSearchBenchmark,
  assertSettledSearchBenchmark,
  assertM3USearchBenchmark,
  assertPointerBenchmark,
  assertStartupHoverBenchmark,
  runGroupBenchmark,
  summarizeRetainedMemory,
  waitForPlaylistLoaded,
  assertRetainedMemory,
  assertParentalBenchmark,
  assertXMLTVCatalogBenchmark,
  assertGroupBenchmarkScale,
  runBenchmarkSuites,
  inspectPointerBenchmark,
  measureStartupHoverBenchmark,
  waitForStartupSettled,
  preparePointerBenchmark,
  assertBenchmarkScale,
  assertColdLoadBenchmark,
  clearParentalConfig,
  openParentalControls,
  runParentalBenchmark,
} from './benchmark-suite.mjs';
import {
  installLargePlaylistSource,
  LARGE_PLAYLIST_CATEGORIES,
  LARGE_PLAYLIST_REFRESH_ACCOUNT_ID,
  largePlaylistRefreshRounds,
  liveCategorySnapshotKey,
  runLargePlaylistRefreshBenchmark,
  largePlaylistCategoryFilter,
  largePlaylistFilteredChannels,
  readLargePlaylistChannelCount,
  startLargePlaylistBenchmarkServer,
  waitForLargePlaylistChannelCount,
} from './large-playlist-suite.mjs';
import { afterLeaveScenarios, runAfterLeaveBenchmark } from './after-leave-suite.mjs';
import { observeWorkers } from './worker-observer.mjs';
import {
  automaticCleanup,
  bounded,
  boundedCall,
  checkDebuggerSupport,
  errorMessage,
  navigateWithoutCache,
  waitForLoad,
  withAppStopped,
} from './app-teardown.mjs';

const APP_ID = 'com.lennylxx.iptv';
const ACCOUNT_ID = 'benchmark-x1';
const EPG_URL = 'http://host/benchmark-epg';
const BACKUP_KEY = '__tv_benchmark_backup__';
const COLD_PLAYLIST_URL = 'http://host/cold-list.m3u';
const SCALE = Number(process.env.BENCHMARK_SCALE ?? '50000');
const KEY_SAMPLES = Number(process.env.BENCHMARK_KEY_SAMPLES ?? '30');
const QUERY_SAMPLES = Number(process.env.BENCHMARK_QUERY_SAMPLES ?? '5');
const LARGE_PLAYLIST = {
  totalEntries: Number(process.env.BENCHMARK_LARGE_PLAYLIST_ENTRIES ?? '400000'),
  liveEntries: Number(process.env.BENCHMARK_LARGE_PLAYLIST_LIVE ?? '50000'),
  playlistBytes: Number(
    process.env.BENCHMARK_LARGE_PLAYLIST_BYTES ?? String(128 * 1024 * 1024),
  ),
  sampleIntervalMs: Number(process.env.BENCHMARK_LARGE_PLAYLIST_SAMPLE_MS ?? '100'),
  chunkBytes: Number(process.env.BENCHMARK_LARGE_PLAYLIST_CHUNK_BYTES ?? String(64 * 1024)),
  chunkDelayMs: Number(process.env.BENCHMARK_LARGE_PLAYLIST_CHUNK_DELAY_MS ?? '0'),
  expectedChannels: Number(process.env.BENCHMARK_LARGE_PLAYLIST_EXPECTED_CHANNELS ?? '50000'),
  timeoutMs: Number(process.env.BENCHMARK_LARGE_PLAYLIST_TIMEOUT_MS ?? '600000'),
  accountId: 'benchmark-large-playlist',
};
const LARGE_PLAYLIST_REFRESH_ROUNDS = largePlaylistRefreshRounds();
const PORT = Number(process.env.TV_CDP_PORT ?? '9998');
const SERVER_HOST = process.env.BENCHMARK_SERVER_HOST;
const SERVER_PORT_VALUE = process.env.BENCHMARK_SERVER_PORT;
const SERVER_PORT = SERVER_PORT_VALUE === undefined ? undefined : Number(SERVER_PORT_VALUE);
const cleanupOnly = process.argv.includes('--cleanup');
const LARGE_PLAYLIST_ONLY = process.env.BENCHMARK_LARGE_PLAYLIST_ONLY === '1';
const AFTER_LEAVE_ONLY = process.env.BENCHMARK_AFTER_LEAVE_ONLY === '1';
const AFTER_LEAVE_SCENARIOS = afterLeaveScenarios();
// The TV run's phases, in the order a full run measures them.
const TV_SUITE_NAMES = [
  'hover',
  'rawParsers',
  'core',
  'pointer',
  'reopen',
  'xmltv',
  'xmltvCatalog',
  'parental',
  'm3uSearch',
  'groups',
  'coldLoad',
  'largePlaylist',
  'derivedIndexes',
  'afterLeave',
  'settledSearch',
];

// BENCHMARK_TV_SUITES=core,parental runs only the named phases. Unset, or
// naming every phase, it is a full run and this returns null; a list makes
// the report partial (`partialSuites`).
function tvSuites(value = process.env.BENCHMARK_TV_SUITES) {
  if (value === undefined) return null;
  const names = value.split(',').map(name => name.trim()).filter(Boolean);
  for (const name of names) {
    if (TV_SUITE_NAMES.indexOf(name) < 0) {
      throw new Error(`Unknown TV suite ${name}; expected some of ${TV_SUITE_NAMES.join(',')}`);
    }
  }
  if (!names.length) {
    throw new Error(`BENCHMARK_TV_SUITES names no suite; expected some of ${TV_SUITE_NAMES.join(',')}`);
  }
  const selected = TV_SUITE_NAMES.filter(name => names.indexOf(name) >= 0);
  return selected.length === TV_SUITE_NAMES.length ? null : selected;
}

const TV_SUITES = tvSuites();
const runs = (phase) => !TV_SUITES || TV_SUITES.indexOf(phase) >= 0;
if (TV_SUITES && (LARGE_PLAYLIST_ONLY || AFTER_LEAVE_ONLY)) {
  throw new Error(
    'BENCHMARK_TV_SUITES cannot be combined with BENCHMARK_LARGE_PLAYLIST_ONLY or BENCHMARK_AFTER_LEAVE_ONLY',
  );
}

for (const [name, value] of [
  ['BENCHMARK_SCALE', SCALE],
  ['BENCHMARK_KEY_SAMPLES', KEY_SAMPLES],
  ['BENCHMARK_QUERY_SAMPLES', QUERY_SAMPLES],
  ['BENCHMARK_LARGE_PLAYLIST_ENTRIES', LARGE_PLAYLIST.totalEntries],
  ['BENCHMARK_LARGE_PLAYLIST_LIVE', LARGE_PLAYLIST.liveEntries],
  ['BENCHMARK_LARGE_PLAYLIST_BYTES', LARGE_PLAYLIST.playlistBytes],
  ['BENCHMARK_LARGE_PLAYLIST_SAMPLE_MS', LARGE_PLAYLIST.sampleIntervalMs],
  ['BENCHMARK_LARGE_PLAYLIST_CHUNK_BYTES', LARGE_PLAYLIST.chunkBytes],
  ['BENCHMARK_LARGE_PLAYLIST_EXPECTED_CHANNELS', LARGE_PLAYLIST.expectedChannels],
  ['BENCHMARK_LARGE_PLAYLIST_TIMEOUT_MS', LARGE_PLAYLIST.timeoutMs],
  ['TV_CDP_PORT', PORT],
]) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
}
if (!Number.isInteger(LARGE_PLAYLIST.chunkDelayMs)
    || LARGE_PLAYLIST.chunkDelayMs < 0) {
  throw new Error('BENCHMARK_LARGE_PLAYLIST_CHUNK_DELAY_MS must be a non-negative integer');
}
if (SERVER_PORT_VALUE !== undefined
    && (!/^\d+$/.test(SERVER_PORT_VALUE)
      || !Number.isInteger(SERVER_PORT)
      || SERVER_PORT < 1
      || SERVER_PORT > 65535)) {
  throw new Error('BENCHMARK_SERVER_PORT must be an integer from 1 to 65535');
}
if (SERVER_HOST !== undefined) {
  let valid = SERVER_HOST.length > 0 && SERVER_HOST.trim() === SERVER_HOST;
  try {
    const url = new URL(`http://${SERVER_HOST}`);
    valid = valid
      && url.pathname === '/'
      && url.search === ''
      && url.hash === ''
      && url.port === '';
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new Error('BENCHMARK_SERVER_HOST must be a hostname or IP address');
  }
}

async function connect() {
  const ip = resolveConfiguredDeviceIp();
  return connectCdpWithAresFallback({
    appId: APP_ID,
    device: process.env.TV_DEVICE,
    host: ip,
    port: PORT,
    target: APP_ID,
    targetSelection: 'legacy-tv-app',
  });
}

// With `timeoutMs`, the evaluation fails once that passes without an answer.
async function evaluate(client, fn, argument, timeoutMs = null) {
  const expression = `(${fn.toString()})(${JSON.stringify(argument)})`;
  // A transport failure after the command went out leaves its outcome unknown.
  const evaluated = client.call('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }).catch((error) => {
    const lost = new Error(`The TV did not answer ${fn.name || 'a page function'} (${errorMessage(error)})`);
    lost.outcomeUnknown = true;
    throw lost;
  });
  const { result, exceptionDetails } = timeoutMs === null
    ? await evaluated
    : await bounded(evaluated, timeoutMs, `Evaluating ${fn.name || 'a page function'}`);
  if (exceptionDetails) {
    throw new Error(
      exceptionDetails.exception?.description
        || exceptionDetails.text
        || 'TV evaluation failed',
    );
  }
  return result.value;
}

// The functions a benchmark run injects use syntax from Chromium 80
// (optional chaining). Cleanup injects only plain code, so it needs no more
// than the debugger support `checkDebuggerSupport` probes.
const MIN_CHROMIUM = 80;

// Limits for the page work on the install, restore, and cleanup paths, so
// a TV that stops answering fails them instead of stalling the run.
const INSTALL_TIMEOUT_MS = 300_000;
const RESTORE_TIMEOUT_MS = 120_000;
const LOOKUP_TIMEOUT_MS = 10_000;
// A forced GC over the large playlist's heap is slow on a TV.
const GC_TIMEOUT_MS = 60_000;
// The settled Search samples: their startup waits (guide, idle worker,
// index), then for each probe and sample its own waits (the cleared query,
// the answer, the shown query), generous for a slow TV.
const STARTUP_SETTLE_TIMEOUT_MS = 180_000;
const SETTLED_RUN_TIMEOUT_MS = 300_000;
const SETTLED_TIMEOUT_MS = 420_000 + SETTLED_RUN_TIMEOUT_MS * (3 + 2 * (1 + QUERY_SAMPLES));

// The fixture leaves the app's cache accounting to be rebuilt; this has the
// benchmark bundle's copy of the app's storage code do it before the app
// starts again, so no timed suite pays for it.
async function rebuildCacheAccounting(client) {
  return evaluate(client, rebuildBenchmarkCacheAccounting, undefined, INSTALL_TIMEOUT_MS);
}

async function installParserBundle(client) {
  const parserBundle = await readFile(
    path.join(process.cwd(), 'test-output', 'benchmarks', 'parser-bundle.js'),
    'utf8',
  );
  const parserInstall = await boundedCall(client, 'Runtime.evaluate', {
    expression: parserBundle,
    returnByValue: true,
  }, 60_000);
  if (parserInstall.exceptionDetails) {
    throw new Error(
      parserInstall.exceptionDetails.exception?.description
        || parserInstall.exceptionDetails.text
        || 'Parser benchmark bundle injection failed',
    );
  }
}

async function readDevice(client) {
  return evaluate(client, async () => {
    let deviceInfo = {};
    try {
      deviceInfo = JSON.parse(window.PalmSystem && window.PalmSystem.deviceInfo || '{}');
    } catch (_error) {
      deviceInfo = {};
    }
    const systemInfo = await new Promise((resolve) => {
      if (typeof window.PalmServiceBridge !== 'function') {
        resolve({});
        return;
      }
      const bridge = new window.PalmServiceBridge();
      const timer = setTimeout(() => {
        try { bridge.cancel(); } catch (_error) { /* best-effort diagnostic cleanup */ }
        resolve({});
      }, 2000);
      bridge.onservicecallback = (message) => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(message) || {});
        } catch (_error) {
          resolve({});
        }
        try { bridge.cancel(); } catch (_error) { /* best-effort diagnostic cleanup */ }
      };
      bridge.call(
        'luna://com.webos.service.tv.systemproperty/getSystemInfo',
        JSON.stringify({ keys: ['modelName', 'sdkVersion'] }),
      );
    });
    return {
      modelName: systemInfo.modelName || deviceInfo.modelName || '',
      sdkVersion: systemInfo.sdkVersion || '',
      screen: `${String(screen.width)}x${String(screen.height)}`,
      userAgent: navigator.userAgent,
    };
  });
}

const CHANNEL_ROW = '#view-channels:not(.hidden) .channel-main .channel-item';

// By default waits for the whole playlist, as an older build's Live view did.
// Loads the app from `url` or reloads it, either way bypassing the cache.
// Every debugger command on the way is bounded, as this is also how cleanup
// loads the app again.
async function reloadApp(client, selectors = [CHANNEL_ROW], { loaded = true, url = null } = {}) {
  if (url) {
    await navigateWithoutCache(client, url);
  } else {
    await waitForLoad(client, () => client.call('Page.reload', { ignoreCache: true }));
  }
  await bounded(evaluate(client, async (readySelectors) => {
    const started = Date.now();
    while (Date.now() - started < 30_000) {
      for (const selector of readySelectors) {
        const element = document.querySelector(selector);
        if (element && !element.classList.contains('hidden')) return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for ${readySelectors.join(' or ')}`);
  }, selectors), 45_000, 'Waiting for the app to show');
  if (loaded) await evaluate(client, waitForPlaylistLoaded, undefined, 180_000);
}

// Whether a benchmark backup is left on the TV, which cleanup restores.
async function hasBenchmarkBackup({ backupKey }) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const stores = ['user-meta', 'catalog-cache'].filter((name) => db.objectStoreNames.contains(name));
    if (!stores.length) return false;
    const tx = db.transaction(stores, 'readonly');
    const found = await Promise.all(stores.map((name) => new Promise((resolve, reject) => {
      const request = tx.objectStore(name).get(backupKey);
      request.onsuccess = () => resolve(!!request.result);
      request.onerror = () => reject(request.error);
    })));
    return found.indexOf(true) >= 0;
  } finally {
    db.close();
  }
}

async function installFixture(client, { keepBackup = false, profilePlaylist } = {}) {
  return measureFixtureSetup({
    scale: SCALE,
    ...FIXTURE_FORMATS,
    accountId: profilePlaylist ? profilePlaylist.id : ACCOUNT_ID,
    epgUrl: profilePlaylist ? xtreamEpgUrl({ baseUrl: profilePlaylist.url, ...profilePlaylist.xtream }) : EPG_URL,
    backupKey: BACKUP_KEY,
    keepBackup,
    profilePlaylist,
    channelStateKeys: [LARGE_PLAYLIST.accountId, LARGE_PLAYLIST_REFRESH_ACCOUNT_ID]
      .map(liveCategorySnapshotKey),
  }, {
    installParserBundle: () => installParserBundle(client),
    evaluate: (fn, options) => evaluate(client, fn, options, INSTALL_TIMEOUT_MS),
  });
}

// Stops the app's page first, so nothing it had running can write after
// the restore; when that cannot be confirmed, nothing is restored and the
// app loads again. The app loads again after a restore only once it
// succeeded; after a failed one it stays stopped with the backup kept, for
// `benchmark:tv:cleanup` to finish. Automatic and manual cleanup both end
// this way.
async function cleanupFixture(client) {
  return withAppStopped(
    client,
    (fn) => evaluate(client, fn),
    () => evaluate(client, cleanupBenchmarkFixture, {
      playlistKey: FIXTURE_FORMATS.playlistKey,
      accountId: ACCOUNT_ID,
      epgUrl: EPG_URL,
      backupKey: BACKUP_KEY,
    }, RESTORE_TIMEOUT_MS),
    {
      retry: 'npm run benchmark:tv:cleanup',
      reload: (url) => reloadApp(client, ['#view-channels', '#view-settings'], { loaded: false, url }),
    },
  );
}


async function runSuites(client) {
  return evaluate(client, runBenchmarkSuites, {
    keySamples: KEY_SAMPLES,
    querySamples: QUERY_SAMPLES,
  });
}

// Sets a throwaway PIN through the UI and drops it afterwards. The TV's own
// Parental Controls record, PIN included, is part of the fixture backup.
async function runParental(client) {
  try {
    await reloadApp(client);
    await evaluate(client, openParentalControls, { pin: '1234' });
    return await evaluate(client, runParentalBenchmark, { keySamples: KEY_SAMPLES });
  } finally {
    await evaluate(client, clearParentalConfig);
    await reloadApp(client);
  }
}

async function runColdLoad(client) {
  const body = Buffer.from(buildM3UFixture(SCALE)).toString('base64');
  await evaluate(client, installColdLoadFixture, {
    accountId: ACCOUNT_ID,
    url: COLD_PLAYLIST_URL,
  });
  await client.call('Fetch.enable', {
    patterns: [{ urlPattern: 'http://host/*', requestStage: 'Request' }],
  });
  const pending = new Set();
  const removeListener = client.on('Fetch.requestPaused', (event) => {
    const operation = event.request.url === COLD_PLAYLIST_URL
      ? client.call('Fetch.fulfillRequest', {
          requestId: event.requestId,
          responseCode: 200,
          responseHeaders: [{
            name: 'Content-Type',
            value: 'application/vnd.apple.mpegurl',
          }],
          body,
        })
      : client.call('Fetch.continueRequest', { requestId: event.requestId });
    pending.add(operation);
    void operation.then(
      () => pending.delete(operation),
      () => pending.delete(operation),
    );
  });
  let coldError = null;
  try {
    const started = performance.now();
    await reloadApp(client);
    const result = await evaluate(client, () => {
      const totalSize = parseFloat(
        document.querySelector('.channel-list-spacer')?.style.height || '0',
      );
      return {
        rendered: document.querySelectorAll('.channel-item').length,
        channels: Math.round(totalSize / 88),
      };
    });
    return {
      readyMs: Math.round((performance.now() - started) * 10) / 10,
      ...result,
    };
  } catch (error) {
    coldError = error;
    throw error;
  } finally {
    // Draining the paused requests and turning interception off are each
    // bounded and both tried; a failure in either goes with the cold load's
    // own error rather than replacing it.
    removeListener();
    const teardown = [];
    await bounded(Promise.allSettled([...pending]), 30_000, 'Answering the paused requests')
      .catch((error) => teardown.push(errorMessage(error)));
    await boundedCall(client, 'Fetch.disable').catch((error) => teardown.push(errorMessage(error)));
    if (teardown.length) {
      if (coldError && coldError instanceof Error) {
        coldError.message += ` (ending request interception also failed: ${teardown.join('; ')})`;
      } else if (!coldError) {
        throw new Error(`Ending request interception failed: ${teardown.join('; ')}`);
      }
    }
  }
}

function readRendererMemory() {
  try {
    const command =
      `pid=$(ps -ef | grep -- '--app-id=${APP_ID}' | grep -v grep | awk 'NR==1{print $2}'); `
      + "[ -n \"$pid\" ] && grep -E '^(VmRSS|VmHWM):' /proc/$pid/status";
    const output = execFileSync(
      path.join(process.cwd(), 'scripts', 'tv.sh'),
      ['run', command],
      { encoding: 'utf8', timeout: 120_000 },
    );
    const value = (name) => {
      const match = output.match(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm'));
      return match ? Math.round(Number(match[1]) / 1024 * 10) / 10 : null;
    };
    return { rssMiB: value('VmRSS'), highWaterMiB: value('VmHWM') };
  } catch {
    return { rssMiB: null, highWaterMiB: null };
  }
}

async function verifyInstalledBuild(client) {
  const installed = await evaluate(client, async function readInstalledBuild() {
    const appInfoResponse = await fetch(`appinfo.json?benchmark=${String(Date.now())}`);
    if (!appInfoResponse.ok) throw new Error('Cannot read installed appinfo.json');
    const appInfo = await appInfoResponse.json();
    const bundleResponse = await fetch(`js/app.js?benchmark=${String(Date.now())}`);
    if (!bundleResponse.ok) throw new Error('Cannot read installed js/app.js');
    const digest = await crypto.subtle.digest('SHA-256', await bundleResponse.arrayBuffer());
    const bundleSha256 = Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    return {
      version: String(appInfo.version || ''),
      bundleSha256,
    };
  }, undefined, 30_000);
  const packageJson = JSON.parse(await readFile(
    path.join(process.cwd(), 'package.json'),
    'utf8',
  ));
  const localBundle = await readFile(
    path.join(process.cwd(), 'dist', 'js', 'app.js'),
  );
  const localBundleSha256 = createHash('sha256').update(localBundle).digest('hex');
  if (installed.version !== packageJson.version) {
    throw new Error(
      `Installed app version ${installed.version} does not match local ${packageJson.version}`,
    );
  }
  if (installed.bundleSha256 !== localBundleSha256) {
    throw new Error(
      'Installed app bundle does not match dist/js/app.js. Reinstall before benchmarking.',
    );
  }
  return {
    appVersion: installed.version,
    bundleSha256: installed.bundleSha256,
  };
}

async function runLargePlaylistMemory(client, liveCategories) {
  const server = await startLargePlaylistBenchmarkServer({
    ...LARGE_PLAYLIST,
    deviceIp: resolveConfiguredDeviceIp(),
    advertisedHost: SERVER_HOST,
    port: SERVER_PORT,
  });
  try {
    await evaluate(client, installLargePlaylistSource, {
      id: 'benchmark-control',
      name: 'Control',
      url: `${server.origin}/tiny.m3u`,
      source: 'url',
    });
    await reloadApp(client);
    await evaluate(client, waitForLargePlaylistChannelCount, {
      expected: 1,
      timeoutMs: LARGE_PLAYLIST.timeoutMs,
    });
    await new Promise(resolve => setTimeout(resolve, 1500));
    await client.call('HeapProfiler.collectGarbage');
    const baselineHeap = await client.call('Runtime.getHeapUsage');
    const baselineMemory = readRendererMemory();

    await evaluate(client, installLargePlaylistSource, {
      id: LARGE_PLAYLIST.accountId,
      name: 'Large Playlist',
      url: server.origin,
      source: 'xtream',
      xtream: {
        username: 'u',
        password: 'p',
        liveOutput: 'ts',
        ...(liveCategories ? { liveCategories } : {}),
      },
    });

    const heapSamples = [baselineHeap.usedSize];
    let sampling = true;
    const heapSampler = (async () => {
      while (sampling) {
        await new Promise(resolve => setTimeout(
          resolve,
          LARGE_PLAYLIST.sampleIntervalMs,
        ));
        const sample = await client.call('Runtime.getHeapUsage').catch(() => null);
        if (sample) heapSamples.push(sample.usedSize);
      }
    })();
    const stopRssSampler = await startTvRendererRssSampler(
      APP_ID,
      LARGE_PLAYLIST.sampleIntervalMs,
    );
    let readyMs;
    let processMemory;
    try {
      const started = performance.now();
      await waitForLoad(client, () => client.call('Page.reload', { ignoreCache: true }));
      await evaluate(
        client,
        waitForLargePlaylistChannelCount,
        {
          expected: liveCategories
            ? largePlaylistFilteredChannels(LARGE_PLAYLIST.liveEntries, liveCategories)
            : LARGE_PLAYLIST.expectedChannels,
          timeoutMs: LARGE_PLAYLIST.timeoutMs,
        },
      );
      readyMs = performance.now() - started;
      await new Promise(resolve => setTimeout(resolve, 1500));
      await client.call('HeapProfiler.collectGarbage');
      heapSamples.push((await client.call('Runtime.getHeapUsage')).usedSize);
    } finally {
      sampling = false;
      await heapSampler;
      processMemory = await stopRssSampler();
    }

    const retainedMemory = readRendererMemory();
    const retainedHeap = heapSamples[heapSamples.length - 1];
    const peakHeap = Math.max(...heapSamples);
    const mib = bytes => Math.round(bytes / 1_048_576 * 100) / 100;
    return {
      totalEntries: LARGE_PLAYLIST.totalEntries,
      liveEntries: LARGE_PLAYLIST.liveEntries,
      keptCategories: liveCategories?.ids.length ?? LARGE_PLAYLIST_CATEGORIES,
      playlistBytes: LARGE_PLAYLIST.playlistBytes,
      playlistMiB: mib(LARGE_PLAYLIST.playlistBytes),
      catalogBytes: server.stats.catalogBytes,
      catalogMiB: mib(server.stats.catalogBytes),
      chunkBytes: LARGE_PLAYLIST.chunkBytes,
      chunkDelayMs: LARGE_PLAYLIST.chunkDelayMs,
      playlistDurationMs: Math.round(server.stats.playlistDurationMs * 100) / 100,
      readyMs: Math.round(readyMs * 100) / 100,
      channels: await evaluate(client, readLargePlaylistChannelCount),
      samples: heapSamples.length,
      baselineRendererProcesses: 1,
      peakRendererProcesses: 1,
      baselineRssMiB: processMemory?.startRssMiB ?? baselineMemory.rssMiB,
      peakRssMiB: processMemory?.peakRssMiB ?? retainedMemory.highWaterMiB,
      peakRssDeltaMiB: processMemory?.peakRssDeltaMiB ?? null,
      retainedRssMiB: retainedMemory.rssMiB,
      retainedRssDeltaMiB: baselineMemory.rssMiB === null
        || retainedMemory.rssMiB === null
        ? null
        : Math.round((retainedMemory.rssMiB - baselineMemory.rssMiB) * 100) / 100,
      baselineHeapMiB: mib(baselineHeap.usedSize),
      peakHeapMiB: mib(peakHeap),
      peakHeapDeltaMiB: mib(peakHeap - baselineHeap.usedSize),
      retainedHeapMiB: mib(retainedHeap),
      retainedHeapDeltaMiB: mib(retainedHeap - baselineHeap.usedSize),
      rendererHighWaterMiB: processMemory?.rendererHighWaterMiB
        ?? retainedMemory.highWaterMiB,
    };
  } finally {
    await server.close();
  }
}

// The TV side of runLargePlaylistRefreshBenchmark, over CDP.
async function runLargePlaylistRefreshMemory(client) {
  const result = await runLargePlaylistRefreshBenchmark({
    ...LARGE_PLAYLIST,
    accountId: LARGE_PLAYLIST_REFRESH_ACCOUNT_ID,
    refreshRounds: LARGE_PLAYLIST_REFRESH_ROUNDS,
    deviceIp: resolveConfiguredDeviceIp(),
    advertisedHost: SERVER_HOST,
    port: SERVER_PORT,
  }, {
    evaluate: (fn, arg, timeoutMs = LOOKUP_TIMEOUT_MS) => evaluate(client, fn, arg, timeoutMs),
    delay: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    addPreloadScript: async (source) => {
      await boundedCall(client, 'Page.enable');
      const { identifier } = await boundedCall(client, 'Page.addScriptToEvaluateOnNewDocument', { source });
      return () => boundedCall(client, 'Page.removeScriptToEvaluateOnNewDocument', { identifier });
    },
    reload: () => waitForLoad(client, () => boundedCall(client, 'Page.reload', { ignoreCache: true })),
    collectGarbage: () => boundedCall(client, 'HeapProfiler.collectGarbage', {}, GC_TIMEOUT_MS),
    sampleMemory: async () => {
      const heap = await boundedCall(client, 'Runtime.getHeapUsage');
      const { rssMiB } = readRendererMemory();
      return {
        heapUsedBytes: heap.usedSize,
        rssBytes: rssMiB === null ? null : rssMiB * 1_048_576,
      };
    },
    // Reading RSS over tv.sh blocks, so in-flight peaks come from the sampler.
    samplePeak: async () => ({
      heapUsedBytes: (await boundedCall(client, 'Runtime.getHeapUsage')).usedSize,
      rssBytes: null,
    }),
    startProcessSampling: () => startTvRendererRssSampler(APP_ID, LARGE_PLAYLIST.sampleIntervalMs),
  });
  return {
    ...result,
    rendererHighWaterMiB: result.rendererHighWaterMiB ?? readRendererMemory().highWaterMiB,
  };
}

async function observeTvWorkers(client) {
  const unsubscribers = new Map();
  return observeWorkers({
    send: (method, params) => boundedCall(client, method, params, GC_TIMEOUT_MS),
    on: (method, listener) => { unsubscribers.set(listener, client.on(method, listener)); },
    off: (_method, listener) => {
      unsubscribers.get(listener)?.();
      unsubscribers.delete(listener);
    },
  }, { cpuRate: 1, profile: false });
}

// The TV side of runAfterLeaveBenchmark, over CDP. `appUrl` loads the app
// from the stopped page a fixture install leaves.
async function runAfterLeaveMemory(client, appUrl = null) {
  const workers = await observeTvWorkers(client);
  try {
    return await runAfterLeaveBenchmark({
      accountId: ACCOUNT_ID,
      epgUrl: EPG_URL,
      scenarios: AFTER_LEAVE_SCENARIOS,
      // The phone's commands go through the TV's own bundled service, on the
      // port its heartbeat reports, else one of its usual LAN ports
      // (bundled-service/src/lan/service.ts LAN_PORTS).
      phoneProbe: false,
      servicePorts: [16888, 13579, 19999],
    }, {
      evaluate: (fn, arg, timeoutMs = LOOKUP_TIMEOUT_MS) => evaluate(client, fn, arg, timeoutMs),
      delay: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
      addPreloadScript: async (source) => {
        await boundedCall(client, 'Page.enable');
        const { identifier } = await boundedCall(client, 'Page.addScriptToEvaluateOnNewDocument', { source });
        return () => boundedCall(client, 'Page.removeScriptToEvaluateOnNewDocument', { identifier });
      },
      reload: () => reloadApp(client, [CHANNEL_ROW], { url: appUrl }),
      collectGarbage: () => boundedCall(client, 'HeapProfiler.collectGarbage', {}, GC_TIMEOUT_MS),
      pageHeapBytes: async () => (await boundedCall(client, 'Runtime.getHeapUsage')).usedSize,
      workers,
      log: (message) => console.log(message),
    });
  } finally {
    await workers.stop();
  }
}

async function runTvBenchmark(profileRun) {
  const connection = await connect();
  const { client } = connection;
  const onSignal = () => connection.close();
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    await checkDebuggerSupport(client, cleanupOnly ? {} : { minChromium: profileRun ? 87 : MIN_CHROMIUM });
  } catch (error) {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    connection.close();
    throw error;
  }
  if (cleanupOnly) {
    try {
      const cleanup = await cleanupFixture(client);
      console.log(JSON.stringify(cleanup, null, 2));
      return;
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      connection.close();
    }
  }
  let fixtureAttempted = false;
  let failure = null;
  try {
    const build = await verifyInstalledBuild(client);
    if (profileRun) {
      return await profileRun(client, {
        appId: APP_ID, build, evaluate, readDevice, observeTvWorkers, readRendererMemory,
        advertisedHost: SERVER_HOST, port: SERVER_PORT,
        prepare: options => withAppStopped(client, fn => evaluate(client, fn), async () => {
          fixtureAttempted = true;
          await installFixture(client, options);
          return rebuildCacheAccounting(client);
        }),
      });
    }
    // The app stays stopped while the fixture and its accounting go in, so
    // nothing it had running or deferred writes over them.
    let fixtureSetupMs = 0;
    let startupReadyMs = 0;
    await withAppStopped(client, (fn) => evaluate(client, fn), async () => {
      fixtureAttempted = true;
      fixtureSetupMs = await installFixture(client);
      await rebuildCacheAccounting(client);
    }, {
      action: 'fixture install',
      reload: async (url) => {
        const startupStarted = Date.now();
        await reloadApp(client, [CHANNEL_ROW], { url });
        startupReadyMs = Date.now() - startupStarted;
      },
    });
    if (LARGE_PLAYLIST_ONLY) {
      // Returning still runs the cleanup below, which restores the TV's own
      // data from the fixture install's backup.
      const result = await runLargePlaylistMemory(client);
      console.log(`Large playlist benchmark result: ${JSON.stringify(result)}`);
      const filtered = await runLargePlaylistMemory(client, largePlaylistCategoryFilter());
      console.log(`Filtered large playlist benchmark result: ${JSON.stringify(filtered)}`);
      const refresh = await runLargePlaylistRefreshMemory(client);
      console.log(`Large playlist refresh benchmark result: ${JSON.stringify(refresh)}`);
      return;
    }
    if (AFTER_LEAVE_ONLY) {
      const afterLeave = await runAfterLeaveMemory(client);
      console.log(`After-leave benchmark result: ${JSON.stringify(afterLeave)}`);
      return;
    }
    const startupSettle = await evaluate(client, waitForStartupSettled, {});
    let startupHover = null;
    if (runs('hover')) {
      startupHover = await evaluate(client, measureStartupHoverBenchmark);
      assertStartupHoverBenchmark(startupHover);
    }
    await installParserBundle(client);
    const parsers = runs('rawParsers')
      ? await evaluate(client, runRawParserBenchmarks, { scale: SCALE })
      : {};
    await client.call('HeapProfiler.collectGarbage');
    const suites = runs('core') ? await runSuites(client) : { search: {}, interactions: {} };
    suites.parsers = parsers;
    if (runs('pointer')) {
      const pointer = await evaluate(client, preparePointerBenchmark);
      await client.call('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: pointer.x,
        y: pointer.y,
      });
      await client.call('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: pointer.x,
        y: pointer.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await client.call('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: pointer.x,
        y: pointer.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
      const pointerReport = await evaluate(client, inspectPointerBenchmark);
      assertPointerBenchmark(pointerReport, SCALE);
      suites.interactions.magicRemote = pointerReport;
    }
    await client.call('HeapProfiler.collectGarbage');
    let retained = null;
    if (runs('reopen')) {
      const beforeReopen = await client.call('Runtime.getHeapUsage');
      const reopenHeap = [];
      for (let cycle = 0; cycle < 3; cycle++) {
        await evaluate(client, runViewReopenCycle);
        await client.call('HeapProfiler.collectGarbage');
        reopenHeap.push((await client.call('Runtime.getHeapUsage')).usedSize);
      }
      retained = summarizeRetainedMemory(beforeReopen.usedSize, reopenHeap);
      assertRetainedMemory(retained);
    }
    const heap = await client.call('Runtime.getHeapUsage');
    if (runs('xmltv')) {
      parsers.xmltvPipeline = await measureHostedXMLTVPipelineBenchmark({
        scale: SCALE,
        deviceIp: resolveConfiguredDeviceIp(),
        appId: APP_ID,
        advertisedHost: SERVER_HOST,
        port: SERVER_PORT,
      }, {
        evaluate: (fn, arg) => evaluate(client, fn, arg),
        collectGarbage: () => client.call('HeapProfiler.collectGarbage'),
        memoryUsed: () => client.call('Runtime.getHeapUsage'),
        delay: (milliseconds) =>
          new Promise((resolve) => setTimeout(resolve, milliseconds)),
      });
    }
    // Runs last of the in-page work: its multi-megabyte feed would otherwise
    // skew the reopen heap samples measured above.
    if (runs('xmltvCatalog')) {
      parsers.xmltvCatalog = await measureXMLTVCatalogBenchmark(SCALE, {
        evaluate: (fn, arg) => evaluate(client, fn, arg),
        collectGarbage: () => client.call('HeapProfiler.collectGarbage'),
        heapUsed: async () => (await client.call('Runtime.getHeapUsage')).usedSize,
      });
      assertXMLTVCatalogBenchmark(parsers.xmltvCatalog);
    }
    if (runs('parental')) {
      suites.parental = await runParental(client);
      assertParentalBenchmark(suites.parental, SCALE);
    }
    // Groups also runs on the M3U account this installs, even without m3uSearch.
    if (runs('m3uSearch') || runs('groups')) {
      await evaluate(client, installM3USearchFixture, FIXTURE_FORMATS);
      await reloadApp(client);
    }
    if (runs('m3uSearch')) {
      suites.search.m3u = await evaluate(
        client,
        runM3USearchBenchmark,
        { querySamples: QUERY_SAMPLES },
      );
      assertM3USearchBenchmark(suites.search.m3u, { tvQuirks: true });
    }
    if (runs('groups')) {
      await evaluate(client, installUniqueGroupFixture, { ...FIXTURE_FORMATS, scale: SCALE });
      const groupStartupStarted = Date.now();
      await reloadApp(client);
      const groups = await evaluate(client, runGroupBenchmark, { keySamples: KEY_SAMPLES });
      groups.startupMs = Date.now() - groupStartupStarted;
      assertGroupBenchmarkScale(groups, SCALE);
      suites.groups = groups;
    }
    if (runs('coldLoad')) {
      const coldLoad = await runColdLoad(client);
      assertColdLoadBenchmark(coldLoad, SCALE);
      suites.coldLoad = coldLoad;
    }
    let largePlaylist = null;
    let largePlaylistFiltered = null;
    let largePlaylistRefresh = null;
    if (runs('largePlaylist')) {
      largePlaylist = await runLargePlaylistMemory(client);
      largePlaylistFiltered = await runLargePlaylistMemory(
        client,
        largePlaylistCategoryFilter(),
      );
      largePlaylistRefresh = await runLargePlaylistRefreshMemory(client);
    }
    if (runs('derivedIndexes')) {
      await installParserBundle(client);
      parsers.derivedIndexes = await measureDerivedIndexBenchmark(
        { scale: SCALE },
        {
          evaluate: (fn, arg) => evaluate(client, fn, arg),
          collectGarbage: () => client.call('HeapProfiler.collectGarbage'),
        },
      );
    }
    // Checks that every suite rendered, so only a full run asks it.
    if (!TV_SUITES) assertBenchmarkScale(suites, SCALE, { tvQuirks: true });
    // Read before the settled samples, so the memory report covers the same
    // work as before them.
    const rendererMemory = readRendererMemory();
    let afterLeave = null;
    if (runs('afterLeave')) {
      // The earlier suites changed the account and the guide, so the fixture
      // goes in again, keeping the device's backup for the teardown.
      let afterLeaveUrl = null;
      await withAppStopped(client, (fn) => evaluate(client, fn), async () => {
        await installFixture(client, { keepBackup: true });
        await rebuildCacheAccounting(client);
      }, {
        action: 'fixture install',
        reload: async (url) => { afterLeaveUrl = url; },
      });
      afterLeave = await runAfterLeaveMemory(client, afterLeaveUrl);
    }
    if (runs('settledSearch')) {
      // Settled Search runs last, on a fixture installed again over the run's
      // state, so its renamed channels and stored indexes reach no other suite.
      // The device's backup from the first install stays for the teardown.
      let appUrl = null;
      const settledFixture = await withAppStopped(client, (fn) => evaluate(client, fn), async () => {
        await installFixture(client, { keepBackup: true });
        const fixture = await evaluate(client, installMixedScriptSearchFixture, {
          ...FIXTURE_FORMATS, epgUrl: EPG_URL,
        }, INSTALL_TIMEOUT_MS);
        await rebuildCacheAccounting(client);
        return fixture;
      }, {
        action: 'fixture install',
        reload: async (url) => { appUrl = url; },
      });
      const workerProbe = await boundedCall(client, 'Page.addScriptToEvaluateOnNewDocument', {
        source: `(${installSettledWorkerProbe.toString()})()`,
      });
      let sampleError = null;
      try {
        const runSettledSearch = async (label, catalogs) => {
          await reloadApp(client, [CHANNEL_ROW], { url: appUrl });
          await evaluate(client, waitForStartupSettled, {}, STARTUP_SETTLE_TIMEOUT_MS);
          const settled = await evaluate(client, runSettledSearchBenchmark, {
            querySamples: QUERY_SAMPLES,
            catalogs,
            channels: settledFixture.channels,
            programmes: settledFixture.programmes,
            guideTitle: settledFixture.guideTitle,
            expected: settledFixture.expected,
          }, SETTLED_TIMEOUT_MS);
          assertSettledSearchBenchmark(label, settled, settledFixture);
          return settled;
        };
        suites.search.xtream ??= {};
        suites.search.xtream.settled = await runSettledSearch('Xtream', true);
        await evaluate(client, installM3USearchFixture, FIXTURE_FORMATS, INSTALL_TIMEOUT_MS);
        suites.search.m3u ??= {};
        suites.search.m3u.settled = await runSettledSearch('M3U', false);
      } catch (error) {
        sampleError = error;
        throw error;
      } finally {
        // A failed removal goes with the samples' own error rather than replacing it.
        try {
          await boundedCall(client, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: workerProbe.identifier });
        } catch (error) {
          if (!sampleError) throw error;
          sampleError.message += ` (removing the worker probe also failed: ${errorMessage(error)})`;
        }
      }
    }
    const device = await readDevice(client);
    const report = {
      version: 1,
      target: 'webos-tv',
      // compare.mjs gates only what a partial run measured and never takes
      // it as the baseline.
      ...(TV_SUITES ? { partialSuites: TV_SUITES } : {}),
      generatedAt: new Date().toISOString(),
      scale: SCALE,
      keySamples: KEY_SAMPLES,
      querySamples: QUERY_SAMPLES,
      cpuRate: 'native',
      appVersion: build.appVersion,
      bundleSha256: build.bundleSha256,
      browser: device.userAgent,
      device,
      fixtureSetupMs,
      suites: {
        startup: {
          readyMs: startupReadyMs,
          rendered: suites.channelList?.rendered,
          ...startupHover,
          settle: startupSettle,
        },
        ...suites,
        memory: {
          usedHeapMiB: Math.round(heap.usedSize / 1_048_576 * 10) / 10,
          totalHeapMiB: Math.round(heap.totalSize / 1_048_576 * 10) / 10,
          retained,
          ...rendererMemory,
          largePlaylist,
          largePlaylistFiltered,
          largePlaylistRefresh,
          afterLeave,
        },
      },
    };
    const outputDir = path.join(process.cwd(), 'test-output', 'benchmarks');
    await mkdir(outputDir, { recursive: true });
    const outputPath = path.join(outputDir, 'tv-latest.json');
    await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`${TV_SUITES ? `Partial (${TV_SUITES.join(',')}) ` : ''}TV benchmark report: ${outputPath}`);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const outcome = await automaticCleanup({
      fixtureStarted: fixtureAttempted,
      backupExists: () => evaluate(client, hasBenchmarkBackup, { backupKey: BACKUP_KEY }, LOOKUP_TIMEOUT_MS),
      failure,
      retry: 'npm run benchmark:tv:cleanup',
      cleanup: () => cleanupFixture(client),
      describe: async () => {
        const restored = await evaluate(client, async function readRestoredChannels(playlistKey) {
          const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('iptv');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          const tx = db.transaction('playlist-cache', 'readonly');
          const cached = await new Promise((resolve, reject) => {
            const request = tx.objectStore('playlist-cache').get(playlistKey);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          db.close();
          return cached?.data?.channels?.length ?? cached?.data?.channelCount ?? 0;
        }, FIXTURE_FORMATS.playlistKey, LOOKUP_TIMEOUT_MS);
        return `the TV playlist cache holds ${String(restored)} channels`;
      },
    });
    if (outcome === 'failed' || outcome === 'relaunch-failed') process.exitCode = 1;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    connection.close();
  }
}

const args = process.argv.slice(2);
if (!cleanupOnly && process.env.BENCHMARK_CATALOG_ONLY === '1') {
  throw new Error('BENCHMARK_CATALOG_ONLY is desktop-only; run npm run benchmark instead');
}
if (args[0] === '--render') {
  // Render runs use the installed library, never the ordinary fixture/cleanup flow.
  if (cleanupOnly || process.env.BENCHMARK_TV_SUITES !== undefined || LARGE_PLAYLIST_ONLY || AFTER_LEAVE_ONLY) {
    throw new Error('Cannot combine --render with cleanup or other TV suites');
  }
  const { runTv, MeasurementError } = await import('./render-tv-suite.mjs');
  try {
    await runTv(args.slice(1), process.env.TV_DEVICE);
    console.log(`TV render report: test-output/benchmarks/tv-render-${args[1] === '--dry-run' ? 'dry-run' : 'raw'}.json`);
  } catch (error) {
    // Transport errors may include inspected page data.
    console.error(error instanceof MeasurementError ? error.message : 'TV render measurement failed; no new report written.');
    process.exitCode = 1;
  }
} else if (!cleanupOnly && (process.env.BENCHMARK_MEMORY_GROWTH || process.env.BENCHMARK_CACHE_WRITES)) {
  if (args.length || process.env.BENCHMARK_TV_SUITES !== undefined || LARGE_PLAYLIST_ONLY || AFTER_LEAVE_ONLY) {
    throw new Error('Run TV profiles separately from other TV suites');
  }
  const { runTvProfiles } = await import('./tv-profiles.mjs');
  await runTvProfiles(runTvBenchmark);
} else if (args.length && !(args.length === 1 && cleanupOnly)) {
  throw new Error('Expected no arguments, --cleanup, or --render with --dry-run or --install-pair');
} else {
  await runTvBenchmark();
}
