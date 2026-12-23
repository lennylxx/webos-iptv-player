import { selectedPhases } from '../shared/phases.ts';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { browserDriver } from '../driver/cdp.ts';
import { checkAllocationSampling } from '../driver/memory.ts';
import { coldPlaylist, coreOptions, measureAfterLeave, runCore, runLargeLoads, startupReady } from '../suites/core.ts';
import { xtreamEpgUrl } from '../../src/utils/xtream-url.ts';
import { resolveConfiguredDeviceIp } from '../../scripts/cdp-client.mjs';
import { withTv, type TvClient } from './tv-runner.ts';
import { FIXTURE_FORMATS } from '../shared/types.ts';
import { measureFixtureSetup, installBenchmarkFixture, cleanupBenchmarkFixture, rebuildBenchmarkCacheAccounting } from '../fixtures/storage.ts';
import { waitForPlaylistLoaded } from '../suites/startup.ts';
import { measureHostedXMLTVPipelineBenchmark } from '../suites/parsers.ts';
import { rendererPidCommand, startTvRendererRssSampler } from './tv-memory.ts';
import { tvPlaylistMemory } from '../driver/large-playlist.ts';
import { runLargePlaylistBenchmark } from '../suites/large-playlist.ts';
import { FIXTURE, KEY_SAMPLES, QUERY_SAMPLES, SCALE, largePlaylistOptions } from '../fixtures/workload.ts';
import { selectedSuite } from '../cli/registry.ts';
import { LARGE_PLAYLIST_REFRESH_ACCOUNT_ID, refreshOptions, liveCategorySnapshotKey, runLargePlaylistRefreshBenchmark } from '../suites/playlist-refresh.ts';
import { afterLeaveScenarios } from '../suites/after-leave.ts';
import { observeTvWorkers } from '../driver/tv-workers.ts';
import {
  automaticCleanup,
  bounded,
  boundedCall,
  checkDebuggerSupport,
  errorMessage,
  navigateWithoutCache,
  outcomeUnknown,
  waitForLoad,
  withAppStopped,
} from '../driver/app-teardown.ts';

const APP_ID = 'com.lennylxx.iptv';
const { accountId: ACCOUNT_ID, epgUrl: EPG_URL, backupKey: BACKUP_KEY } = FIXTURE;
const { full: LARGE_PLAYLIST, filtered: LARGE_PLAYLIST_FILTERED } = largePlaylistOptions();
const LARGE_PLAYLIST_REFRESH = refreshOptions(LARGE_PLAYLIST);
const SERVER_HOST = process.env.BENCHMARK_SERVER_HOST;
const SERVER_PORT_VALUE = process.env.BENCHMARK_SERVER_PORT;
const SERVER_PORT = SERVER_PORT_VALUE === undefined ? undefined : Number(SERVER_PORT_VALUE);
export const cleanupOnly = process.argv.includes('--cleanup');
export const selected = cleanupOnly ? 'core' : selectedSuite();
const AFTER_LEAVE_SCENARIOS = afterLeaveScenarios();
export const TV_SUITES = selectedPhases(process.env.BENCHMARK_PHASES);

if (SERVER_PORT_VALUE !== undefined
    && (!/^\d+$/.test(SERVER_PORT_VALUE)
      || SERVER_PORT === undefined || !Number.isInteger(SERVER_PORT)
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

// With `timeoutMs`, the evaluation fails once that passes without an answer.
async function evaluate<A, R>(client: TvClient, fn: (arg: A) => R | Promise<R>,
  argument?: A, timeoutMs: number | null = null): Promise<R> {
  const expression = `(${fn.toString()})(${JSON.stringify(argument)})`;
  // A transport failure after the command went out leaves its outcome unknown.
  const evaluated = client.call('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }).catch((error) => {
    const lost = new Error(`The TV did not answer ${fn.name || 'a page function'} (${errorMessage(error)})`);
    throw Object.assign(lost, { outcomeUnknown: true });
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

// The fixture leaves the app's cache accounting to be rebuilt; this has the
// benchmark bundle's copy of the app's storage code do it before the app
// starts again, so no timed suite pays for it.
async function rebuildCacheAccounting(client: TvClient) {
  return evaluate(client, rebuildBenchmarkCacheAccounting, undefined, INSTALL_TIMEOUT_MS);
}

async function installParserBundle(client: TvClient) {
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

declare global {
  interface Window {
    PalmSystem?: { deviceInfo?: string };
  }
}

async function readDevice(client: TvClient) {
  return evaluate(client, async () => {
    let deviceInfo: { modelName?: string } = {};
    try {
      deviceInfo = JSON.parse(window.PalmSystem && window.PalmSystem.deviceInfo || '{}');
    } catch (_error) {
      deviceInfo = {};
    }
    const systemInfo = await new Promise<{ modelName?: string; sdkVersion?: string }>((resolve) => {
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
async function reloadApp(client: TvClient, selectors = [CHANNEL_ROW],
  { loaded = true, url = null }: { loaded?: boolean; url?: string | null } = {}) {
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
async function hasBenchmarkBackup({ backupKey }: { backupKey: string }) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('iptv');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const stores = ['user-meta', 'catalog-cache'].filter((name) => db.objectStoreNames.contains(name));
    if (!stores.length) return false;
    const tx = db.transaction(stores, 'readonly');
    const found = await Promise.all(stores.map((name) => new Promise<boolean>((resolve, reject) => {
      const request = tx.objectStore(name).get(backupKey);
      request.onsuccess = () => resolve(!!request.result);
      request.onerror = () => reject(request.error);
    })));
    return found.indexOf(true) >= 0;
  } finally {
    db.close();
  }
}

interface FixtureOptions {
  keepBackup?: boolean;
  profilePlaylist?: { id: string; url: string } & (
    { xtream: { username: string; password: string } } | { epgUrl: string }
  );
}

async function installFixture(client: TvClient, { keepBackup = false, profilePlaylist }: FixtureOptions = {}) {
  return measureFixtureSetup({
    scale: SCALE,
    ...FIXTURE_FORMATS,
    accountId: profilePlaylist ? profilePlaylist.id : ACCOUNT_ID,
    epgUrl: !profilePlaylist ? EPG_URL : 'epgUrl' in profilePlaylist ? profilePlaylist.epgUrl
      : xtreamEpgUrl({ baseUrl: profilePlaylist.url, ...profilePlaylist.xtream }),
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
// `bench -- cleanup --tv` to finish. Automatic and manual cleanup both end
// this way.
async function cleanupFixture(client: TvClient) {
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
      retry: 'npm run bench -- cleanup --tv',
      reload: (url) => reloadApp(client, ['#view-channels', '#view-settings'], { loaded: false, url }),
    },
  );
}

// Check outside the automatic cleanup scope: an interrupted run owns its backup.
async function checkPreviousBackup(client: TvClient) {
  const backupExists = () => evaluate(client, hasBenchmarkBackup, { backupKey: BACKUP_KEY }, LOOKUP_TIMEOUT_MS);
  if (await backupExists()) throw Error('Pending TV benchmark backup; run npm run bench -- cleanup --tv first');
  return backupExists;
}

// Keep all launches inside a single backup.
export async function withRenderFixture<T>(client: TvClient, origin: string, preload: string,
  work: (launch: () => Promise<void>, appJsSha256: string) => Promise<T>, expectedAppJsSha256?: string): Promise<T> {
  await checkDebuggerSupport(client, { minChromium: 87 });
  const build = await verifyInstalledBuild(client, expectedAppJsSha256);
  const backupExists = await checkPreviousBackup(client);
  // A normal reload after restoration must not start a real stream.
  if (!await evaluate(client, () =>
    ['iptv_auto_play', 'iptv_live_preview'].every(key => !JSON.parse(localStorage.getItem(key) || 'false')),
  undefined, LOOKUP_TIMEOUT_MS)) throw Error('Disable auto-play and Live preview before measuring');
  const playlist = { id: 'benchmark-render', name: 'Render', url: `${origin}/list.m3u` };
  const epgUrl = `${origin}/guide.xml`;
  let installed = false, attempted = false, uncertain = false;
  const launch = () => withAppStopped(client, fn => evaluate(client, fn), async () => {
    if (installed && !await backupExists()) throw Error('Missing render fixture backup');
    attempted = true;
    try {
      await evaluate(client, installBenchmarkFixture, {
        ...FIXTURE, accountId: playlist.id, profilePlaylist: playlist, epgUrl, keepBackup: installed,
      }, INSTALL_TIMEOUT_MS);
      installed = true;
      await evaluate(client, url => {
        localStorage.setItem('iptv_manual_epg_sources', JSON.stringify([{ url, playlistIds: [] }]));
        localStorage.setItem('iptv_guide_layout', '"schedule"');
        localStorage.setItem('iptv_animation_mode', '"reduced"');
      }, epgUrl, LOOKUP_TIMEOUT_MS);
    } catch (error) {
      uncertain = outcomeUnknown(error);
      throw error;
    }
  }, {
    action: 'render fixture install',
    reload: async appUrl => {
      const url = `${appUrl}?benchmark-render`;
      const source = `if (location.href === ${JSON.stringify(url)}) { try { ${preload} } catch (error) { window.stop(); throw error; } }`;
      const { identifier } = await boundedCall(client, 'Page.addScriptToEvaluateOnNewDocument', { source });
      try {
        await reloadApp(client, [CHANNEL_ROW], { url });
        const ready = await evaluate(client, expected => {
          return location.search === '?benchmark-render'
            && localStorage.getItem('iptv_playlists') === JSON.stringify([expected])
            && window.__renderFixture === expected.id;
        }, playlist, LOOKUP_TIMEOUT_MS);
        if (!ready) throw Error('Render fixture did not start');
      } finally {
        await boundedCall(client, 'Page.removeScriptToEvaluateOnNewDocument', { identifier });
      }
    },
  });
  try {
    return await work(launch, build.bundleSha256);
  } finally {
    if (attempted) {
      if (uncertain) throw Error('Render fixture installation outcome unknown; run npm run bench -- cleanup --tv');
      const outcome = await automaticCleanup({
        fixtureStarted: true, backupExists, retry: 'npm run bench -- cleanup --tv',
        cleanup: async () => {
          const result = await cleanupFixture(client);
          if (!result.restored || await backupExists()) throw Error('Render backup restoration not confirmed');
        },
      });
      if (outcome !== 'cleaned') throw Error('TV render cleanup failed');
    }
  }
}


async function withColdPlaylist<T>(client: TvClient, measure: () => Promise<T>) {
  const cold = coldPlaylist();
  const body = Buffer.from(cold.body).toString('base64');
  await client.call('Fetch.enable', {
    patterns: [{ urlPattern: 'http://host/*', requestStage: 'Request' }],
  });
  const pending = new Set<Promise<unknown>>();
  const removeListener = client.on('Fetch.requestPaused', (event) => {
    const operation = event.request.url === cold.url
      ? client.call('Fetch.fulfillRequest', {
          requestId: event.requestId,
          responseCode: 200,
          responseHeaders: [{
            name: 'Content-Type',
            value: cold.contentType,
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
    return await measure();
  } catch (error) {
    coldError = error;
    throw error;
  } finally {
    // Draining the paused requests and turning interception off are each
    // bounded and both tried; a failure in either goes with the cold load's
    // own error rather than replacing it.
    removeListener();
    const teardown: string[] = [];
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
    const command = rendererPidCommand(APP_ID)
      + "[ -n \"$pid\" ] && grep -E '^(VmRSS|VmHWM):' /proc/$pid/status";
    const output = execFileSync(
      path.join(process.cwd(), 'scripts', 'tv.sh'),
      ['run', command],
      { encoding: 'utf8', timeout: 120_000 },
    );
    const value = (name: string) => {
      const match = output.match(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm'));
      return match ? Math.round(Number(match[1]) / 1024 * 10) / 10 : null;
    };
    return { rssMiB: value('VmRSS'), highWaterMiB: value('VmHWM') };
  } catch {
    return { rssMiB: null, highWaterMiB: null };
  }
}

async function verifyInstalledBuild(client: TvClient, expectedAppJsSha256?: string) {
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
  if (expectedAppJsSha256 !== undefined) {
    if (installed.bundleSha256 !== expectedAppJsSha256) throw new Error('Installed bundle does not match the selected render package');
    return { appVersion: installed.version, bundleSha256: installed.bundleSha256 };
  }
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

async function runLargePlaylistMemory(client: TvClient, options = LARGE_PLAYLIST) {
  return runLargePlaylistBenchmark({
    ...options,
    deviceIp: resolveConfiguredDeviceIp(),
    advertisedHost: SERVER_HOST,
    port: SERVER_PORT,
  }, {
    evaluate: (fn, arg) => evaluate(client, fn, arg),
    reload: phase => phase === 'control'
      ? reloadApp(client)
      : waitForLoad(client, () => client.call('Page.reload', { ignoreCache: true })),
    delay: milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
    collectGarbage: () => client.call('HeapProfiler.collectGarbage'),
    ...tvPlaylistMemory({
      heapUsedBytes: async () => (await client.call('Runtime.getHeapUsage')).usedSize,
      readRendererMemory,
      startProcessSampling: intervalMs => startTvRendererRssSampler(APP_ID, intervalMs),
    }),
  });
}

// The TV side of runLargePlaylistRefreshBenchmark, over CDP.
async function runLargePlaylistRefreshMemory(client: TvClient) {
  const result = await runLargePlaylistRefreshBenchmark({
    ...LARGE_PLAYLIST_REFRESH,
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
    startProcessSampling: () => startTvRendererRssSampler(APP_ID, LARGE_PLAYLIST_REFRESH.sampleIntervalMs),
  });
  return {
    ...result,
    rendererHighWaterMiB: result.rendererHighWaterMiB ?? readRendererMemory().highWaterMiB,
  };
}

// The TV side of measureAfterLeave, over CDP. `appUrl` loads the app
// from the stopped page a fixture install leaves.
async function runAfterLeaveMemory(client: TvClient, appUrl: string | null = null) {
  return measureAfterLeave({
    scenarios: AFTER_LEAVE_SCENARIOS,
    // The phone's commands go through the TV's own bundled service, on the
    // port its heartbeat reports, else one of its usual LAN ports.
    phoneProbe: false,
    servicePorts: [16888, 13579, 19999],
  }, {
    workers: await observeTvWorkers(client),
    installParser: () => installParserBundle(client),
    evaluate: (fn, arg, timeoutMs = LOOKUP_TIMEOUT_MS) => evaluate(client, fn, arg, timeoutMs),
    addPreloadScript: async source => {
      await boundedCall(client, 'Page.enable');
      const { identifier } = await boundedCall(client, 'Page.addScriptToEvaluateOnNewDocument', { source });
      return () => boundedCall(client, 'Page.removeScriptToEvaluateOnNewDocument', { identifier });
    },
    reload: () => reloadApp(client, [CHANNEL_ROW], { url: appUrl }),
    collectGarbage: () => boundedCall(client, 'HeapProfiler.collectGarbage', {}, GC_TIMEOUT_MS),
    pageHeapBytes: async () => (await boundedCall(client, 'Runtime.getHeapUsage')).usedSize,
  });
}

export interface TvProfileIo {
  appId: string;
  build: Awaited<ReturnType<typeof verifyInstalledBuild>>;
  evaluate: typeof evaluate;
  readDevice: typeof readDevice;
  observeTvWorkers: typeof observeTvWorkers;
  readRendererMemory: typeof readRendererMemory;
  installParserBundle: typeof installParserBundle;
  advertisedHost?: string;
  port?: number;
  prepare(options: FixtureOptions): ReturnType<typeof rebuildCacheAccounting>;
}

type ProfileRun<T> = (client: TvClient, io: TvProfileIo) => Promise<T>;

export function runTvBenchmark(): ReturnType<typeof runConnected<never>>;
export function runTvBenchmark<T>(profileRun: ProfileRun<T>, footprint?: boolean): Promise<T | undefined>;
export async function runTvBenchmark<T>(profileRun?: ProfileRun<T>, footprint = false) {
  return withTv(APP_ID, client => runConnected(client, profileRun, footprint));
}

async function runConnected<T>(client: TvClient, profileRun: ProfileRun<T> | undefined, footprint: boolean) {
  await checkDebuggerSupport(client, cleanupOnly ? {} : { minChromium: profileRun ? 87 : MIN_CHROMIUM });
  if (cleanupOnly) {
    const cleanup = await cleanupFixture(client);
    console.log(JSON.stringify(cleanup, null, 2));
    return;
  }
  const full = !profileRun && !TV_SUITES && selected === 'core';
  if (full || footprint) {
    await checkAllocationSampling((method, params) => boundedCall(client, method, params, GC_TIMEOUT_MS));
  }
  const backupExists = await checkPreviousBackup(client);
  let fixtureAttempted = false;
  let failure = null;
  try {
    const build = await verifyInstalledBuild(client);
    if (profileRun) {
      return await profileRun(client, {
        appId: APP_ID, build, evaluate, readDevice, observeTvWorkers, readRendererMemory, installParserBundle,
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
        startupReadyMs = await startupReady(() => reloadApp(client, [CHANNEL_ROW], { url }));
      },
    });
    const loads = {
      largePlaylist: () => runLargePlaylistMemory(client),
      filteredPlaylist: () => runLargePlaylistMemory(client, LARGE_PLAYLIST_FILTERED),
      refresh: () => runLargePlaylistRefreshMemory(client),
    };
    if (selected === 'large-playlist') {
      await runLargeLoads(loads, true);
      return;
    }
    const suites = selected === 'after-leave' ? { memory: { afterLeave: await runAfterLeaveMemory(client) } } : await runCore({
      ...browserDriver(client.call.bind(client), fn => evaluate(client, fn)), ...loads,
      call: (fn, arg, timeout) => evaluate(client, fn, arg, timeout),
      reload: () => reloadApp(client),
      installParser: () => installParserBundle(client),
      pipeline: () => measureHostedXMLTVPipelineBenchmark({
        scale: SCALE,
        deviceIp: resolveConfiguredDeviceIp(),
        advertisedHost: SERVER_HOST,
        port: SERVER_PORT,
      }, {
        startProcessMemorySampling: () => startTvRendererRssSampler(APP_ID, 100),
        evaluate: (fn, arg) => evaluate(client, fn, arg),
        collectGarbage: () => client.call('HeapProfiler.collectGarbage'),
        memoryUsed: () => client.call('Runtime.getHeapUsage'),
        delay: (milliseconds) =>
          new Promise((resolve) => setTimeout(resolve, milliseconds)),
      }),
      withColdPlaylist: measure => withColdPlaylist(client, measure),
      rendererMemory: readRendererMemory,
      afterLeave: url => runAfterLeaveMemory(client, url),
      async reinstall(extra) {
        let appUrl: string | null = null;
        const fixture = await withAppStopped(client, (fn) => evaluate(client, fn), async () => {
          await installFixture(client, { keepBackup: true });
          const result = await extra?.();
          await rebuildCacheAccounting(client);
          return result;
        }, {
          action: 'fixture install',
          reload: async (url) => { appUrl = url; },
        });
        return { url: appUrl, fixture };
      },
      launch: url => reloadApp(client, [CHANNEL_ROW], { url }),
      async preload(probe) {
        const { identifier } = await boundedCall(client, 'Page.addScriptToEvaluateOnNewDocument', {
          source: `(${probe.toString()})()`,
        });
        return () => boundedCall(client, 'Page.removeScriptToEvaluateOnNewDocument', { identifier });
      },
    }, { ...coreOptions, partial: TV_SUITES });
    const device = await readDevice(client);
    const report = {
      target: 'webos-tv',
      // compare.ts gates only what a partial run measured and never takes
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
      suites: 'startup' in suites ? { ...suites, startup: { readyMs: startupReadyMs, ...suites.startup } } : suites,
    };
    return report;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const outcome = await automaticCleanup({
      fixtureStarted: fixtureAttempted,
      backupExists,
      failure,
      retry: 'npm run bench -- cleanup --tv',
      cleanup: () => cleanupFixture(client),
      describe: async () => {
        const restored = await evaluate(client, async function readRestoredChannels(playlistKey) {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('iptv');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          const tx = db.transaction('playlist-cache', 'readonly');
          type Cache = { data?: { channels?: unknown[]; channelCount?: number } };
          const cached = await new Promise<Cache | undefined>((resolve, reject) => {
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
  }
}
