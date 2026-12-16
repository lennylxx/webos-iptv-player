import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveConfiguredDeviceIp } from '../scripts/cdp-client.mjs';
import { ROUTES } from '../shared/routes.ts';
import { boundedCall, navigateWithoutCache } from './app-teardown.mjs';
import { startTvRendererRssSampler } from './benchmark-suite.mjs';
import { installWriteProbe, trackWrites } from './cache-writes.mjs';
import {
  aggregateInteractiveRuns, assertInteractiveFlow, installInteractiveProbe, interactivePlaylists,
  INTERACTIVE_NEEDLE, INTERACTIVE_NETWORKS, readInteractiveProbe, readInteractiveProbeStatus,
  startInteractiveBenchmarkServer, summarizeInteractiveRun,
} from './interactive-suite.mjs';
import { readGrowthStorage, selectedGrowthCases } from './memory-growth-suite.mjs';
import { bytesToMiB } from './benchmark-shared.mjs';

const output = 'test-output/benchmarks';
const phaseHours = { cold: 0, warm: 0, unchanged: 7, renewed: 7, changed: 14 };
const probe = {
  flow: 'searchSteady', needle: INTERACTIVE_NEEDLE, keyIntervalMs: 500, quietMs: 3000,
  quietMaxBusyMs: 1000, minSettleMs: 6000, settleTimeoutMs: 180000, watchTimeoutMs: 600000,
};

// Keep the installed service running, but do not import its uploads or
// exchange real phone commands and settings with the synthetic account.
export function isolateProfileSync(routes) {
  // A build with a preset playlist can add it on every launch. Keep
  // the fixture's input fixed without changing the installed player.
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (this === localStorage && key === 'iptv_playlists') return;
    return setItem.call(this, key, value);
  };
  const original = globalThis.fetch;
  const lists = [routes.uploads, routes.setupActions, routes.companionRequests];
  const state = [routes.setupState, routes.companionState];
  globalThis.fetch = function (input, init) {
    const url = new URL(input.url ?? input, location.href);
    if (url.hostname === '127.0.0.1') {
      if (lists.includes(url.pathname)) return Promise.resolve(new Response('[]'));
      if (state.includes(url.pathname)) return Promise.resolve(new Response(null, { status: 204 }));
    }
    return original.call(this, input, init);
  };
}

function installProfileWrites({ phase, hours, workerSource }, install, track) {
  const writes = track(phase);
  const now = Date.now;
  Date.now = () => now() + hours * 3600000;
  window.__tvWrites = writes;
  install(writes.record);
  // Page preload scripts do not reach workers. Prepend the same hooks to
  // the verified worker in memory, leaving the installed bundle untouched.
  const workerUrl = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  window.Worker = class extends Worker {
    constructor(url, options) {
      const appWorker = new URL(url, location.href).pathname.endsWith('/js/app-worker.js');
      super(appWorker ? workerUrl : url, options);
      if (!appWorker) return;
      this.addEventListener('message', event => {
        if (typeof event.data?.benchmarkWrite !== 'string') return;
        event.stopImmediatePropagation();
        writes.record(event.data.benchmarkWrite);
      });
    }
  };
}

async function measure(client, io, setup, server, phase) {
  const { appId, evaluate } = io;
  const writes = phase !== null;
  if (phase === 'changed') server.changeGuideTitle();
  server.setNetwork(INTERACTIVE_NETWORKS.unthrottled);
  const options = { workerSource: setup.workerSource, phase, hours: phaseHours[phase] };
  const writeProbe = writes
    ? `(${installProfileWrites})(${JSON.stringify(options)}, ${installWriteProbe}, ${trackWrites});`
    : '';
  const source = `if (location.href === ${JSON.stringify(setup.url)}) {
    (${isolateProfileSync})(${JSON.stringify(ROUTES)});
    ${writeProbe}
    (${installInteractiveProbe})(${JSON.stringify(probe)});
  }`;
  const { identifier } = await boundedCall(client, 'Page.addScriptToEvaluateOnNewDocument', { source });
  let workers;
  let stop;
  try {
    if (!writes) {
      workers = await io.observeTvWorkers(client);
      stop = await startTvRendererRssSampler(appId, 100);
    }
    await navigateWithoutCache(client, setup.url);
    let heapPeak = 0;
    let workerSeen = false;
    const start = Date.now();
    let idleSince = 0;
    for (;;) {
      if (Date.now() - start > probe.watchTimeoutMs) throw new Error('TV profile timed out');
      await delay(250);
      const status = await evaluate(client, readInteractiveProbeStatus, undefined, 30000);
      if (!status || status.error) throw new Error(`TV profile failed: ${status?.error ?? 'probe not loaded'}`);
      if (workers) {
        const page = await boundedCall(client, 'Runtime.getHeapUsage', {}, 30000);
        const workerHeap = await workers.sampleHeap();
        workerSeen ||= workerHeap > 0;
        heapPeak = Math.max(heapPeak, page.usedSize + workerHeap);
      }
      if (!status.done || status.pending.length) idleSince = 0;
      else if (!idleSince) idleSince = status.atMs;
      else if (status.atMs - idleSince >= probe.quietMs
        && (!writes || await evaluate(client, ms => window.__tvWrites.quiet(ms), probe.quietMs, 10000))) break;
    }
    const raw = await evaluate(client, readInteractiveProbe, undefined, 30000);
    const summary = summarizeInteractiveRun(raw);
    assertInteractiveFlow('searchSteady', aggregateInteractiveRuns([summary]), server.fixture);
    const requests = server.stats.byRoute;
    if (raw.channels !== server.fixture.liveEntries || summary.search.partialCatalogs || !raw.marks.allResults
      || !raw.events['worker.lifecycle.created'] || raw.events['worker.lifecycle.failed']
      || raw.events['search.worker.fallback.used']) throw new Error('Incomplete TV search or worker failure');
    if (writes) {
      if (['cold', 'unchanged', 'changed'].includes(phase) && (!requests['/xmltv.php'] || !requests['/get.php'])) {
        throw new Error(`Missing TV refresh: ${phase}`);
      }
      const counts = await evaluate(client, n => window.__tvWrites.report(n), raw.events['worker.lifecycle.created'].count, 10000);
      return { phase, ...counts, requests, storage: await evaluate(client, readGrowthStorage, undefined, 30000) };
    }
    const workerHeap = await workers.sampleHeap({ collect: true });
    await boundedCall(client, 'HeapProfiler.collectGarbage', {}, 60000);
    const page = await boundedCall(client, 'Runtime.getHeapUsage');
    const rss = await stop();
    const { rssMiB, highWaterMiB } = io.readRendererMemory();
    if (!rssMiB || !highWaterMiB || !rss.peakRssMiB || !workerSeen || raw.programmes === null || raw.dropped === null) {
      throw new Error('Incomplete TV memory sample');
    }
    return {
      // TV CDP does not report backing storage. Keep JS heap separate from native RSS.
      heapPeakMiB: bytesToMiB(heapPeak), heapRetainedMiB: bytesToMiB(page.usedSize + workerHeap),
      ...rss, retainedRssMiB: rssMiB, rendererHighWaterMiB: Math.max(rss.rendererHighWaterMiB, highWaterMiB),
      programmesKept: raw.programmes, dropped: raw.dropped, cpuRate: 1,
      firstCandidateMs: summary.search.firstCandidateMs, allResultsMs: summary.search.allResultsMs,
      storage: await evaluate(client, readGrowthStorage, undefined, 30000),
    };
  } finally {
    await stop?.();
    await workers?.stop();
    await boundedCall(client, 'Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
}

export async function runTvProfiles(runBenchmark) {
  const { BENCHMARK_MEMORY_GROWTH: growth, BENCHMARK_CACHE_WRITES: writes } = process.env;
  if (!!growth === !!writes || process.env.BENCHMARK_INTERACTIVE_PROFILE_DIR) {
    throw new Error('Choose one TV profile mode without CPU profiling');
  }
  const points = selectedGrowthCases(growth || writes);
  const deviceIp = resolveConfiguredDeviceIp();
  const report = await runBenchmark(async (client, io) => {
    const { modelName, sdkVersion, userAgent, screen } = await io.readDevice(client);
    if (!modelName || !sdkVersion) throw new Error('Missing TV model or SDK version');
    const { url, quotaBytes, worker } = await io.evaluate(client, async () => {
      const response = await fetch(`js/app-worker.js?benchmark=${Date.now()}`);
      if (!response.ok) throw new Error('Cannot read installed js/app-worker.js');
      return {
        url: location.href.split(/[?#]/)[0],
        quotaBytes: (await navigator.storage.estimate()).quota,
        worker: await response.text(),
      };
    }, undefined, 30000);
    if (!Number.isFinite(quotaBytes) || quotaBytes <= 0) throw new Error('Missing TV storage quota');
    if (worker !== await readFile('dist/js/app-worker.js', 'utf8')) {
      throw new Error('Installed worker does not match dist/js/app-worker.js. Reinstall before benchmarking.');
    }
    const setup = {
      url: `${url}?benchmark-profile`,
      workerSource: writes ? `(${installWriteProbe})(text => postMessage({ benchmarkWrite: text }));\n${worker}` : null,
    };
    const results = [];
    const profiles = {};
    for (const [i, point] of points.entries()) {
      const server = await startInteractiveBenchmarkServer({
        ...point, deviceIp, advertisedHost: io.advertisedHost, port: io.port,
      });
      try {
        const { bytes, entries } = await io.prepare({
          keepBackup: i > 0,
          profilePlaylist: interactivePlaylists(server.origin, 'searchSteady')[0],
        });
        const { label, ...fixture } = point;
        profiles[label] = {
          ...fixture, appVersion: io.build.appVersion, modelName, sdkVersion, screen, browserVersion: userAgent,
          cpuRate: 1, quotaBytes,
        };
        for (const phase of writes ? Object.keys(phaseHours) : [null]) {
          console.log(`TV ${label}/${phase ?? 'growth'} started`);
          const row = await measure(client, io, setup, server, phase);
          if (!writes || phase === 'cold') row.startCache = { bytes, entries };
          results.push({ ...point, ...row });
          console.log(`TV ${label}/${phase ?? 'growth'}: ${writes
            ? `${row.cacheTx} cache transactions, ${row.writeRequests} requests, ${row.logicalWriteBytes} logical bytes`
            : `${row.peakRssMiB} MiB RSS peak, ${row.retainedRssMiB} MiB retained RSS, ${row.allResultsMs} ms Search`}`);
        }
      } finally {
        await server.close();
      }
    }
    const revision = createHash('sha256').update(io.build.bundleSha256).update(worker).digest('hex');
    return { target: 'webos-tv', revision, generatedAt: new Date().toISOString(), profiles, results };
  });
  // Publish only after the installed app has been restored and relaunched.
  if (process.exitCode) return;
  await mkdir(output, { recursive: true });
  const prefix = `tv-${growth ? 'growth' : 'cache-writes'}`;
  const saved = `${prefix}-${report.generatedAt.replace(/[:.]/g, '-')}.json`;
  const json = JSON.stringify(report, null, 2) + '\n';
  await writeFile(`${output}/${saved}`, json, { flag: 'wx' });
  await writeFile(resolve(output, `${saved}.tmp`), json);
  await rename(resolve(output, `${saved}.tmp`), `${output}/${prefix}-latest.json`);
  console.log(`TV report: ${output}/${saved}`);
}
