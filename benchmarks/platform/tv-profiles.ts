import { createHash } from 'node:crypto';
import { BENCHMARK_VERSION } from '../report/version.ts';
import { reportDirectory } from '../report/writer.ts';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { resolveConfiguredDeviceIp } from '../../scripts/cdp-client.mjs';
import { ROUTES } from '../../shared/routes.ts';
import { boundedCall, navigateWithoutCache, releaseAppPage, stopAppPage } from '../driver/app-teardown.ts';
import { startTvRendererRssSampler } from './tv-memory.ts';
import { installWriteProbe, trackWrites } from '../probes/cache-writes.ts';
import { measureWritePhase, runCacheWrites, type WritePhase as Phase } from '../suites/cache-writes.ts';
import { searchProbe } from '../suites/interactive.ts';
import { installInteractiveProbe } from '../probes/interactive.ts';
import { interactivePlaylists, type InteractiveServer } from '../fixtures/interactive.ts';
import { footprintProfile, selectedGrowthCases } from '../fixtures/profiles.ts';
import { guideSearchSample, measureRendererGrowth, runRendererGrowth, workloadProfiles } from '../suites/memory-growth.ts';
import { parserAllocation } from '../driver/memory.ts';
import { posterWidth } from '../driver/posters.ts';
import { browserDriver, type Evaluate, type Send } from '../driver/cdp.ts';
import { footprintScenes, runFootprint, type Profile } from '../suites/footprint.ts';
import { selectedSuite } from '../cli/registry.ts';
import type { TvClient } from './tv-runner.ts';
import type { runTvBenchmark, TvProfileIo } from './tv-environment.ts';

const output = reportDirectory();
type ProfileSetup = { url: string; workerSource: string | null };
type FootprintEnvironment = Parameters<typeof runFootprint>[1];

declare global {
  interface Window {
    __tvWrites: ReturnType<typeof trackWrites>;
  }
}

// Keep the installed service running, but do not import its uploads or
// exchange real phone commands and settings with the synthetic account.
export function isolateProfileSync(routes: typeof ROUTES) {
  // A build with a preset playlist can add it on every launch. Keep
  // the fixture's input fixed without changing the installed player.
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (this === localStorage && key === 'iptv_playlists') return;
    return setItem.call(this, key, value);
  };
  const original = globalThis.fetch;
  const lists: string[] = [routes.uploads, routes.setupActions, routes.companionRequests];
  const state: string[] = [routes.setupState, routes.companionState];
  globalThis.fetch = function (input, init) {
    const url = new URL(typeof input === 'object' && 'url' in input ? input.url : input, location.href);
    if (url.hostname === '127.0.0.1') {
      if (lists.includes(url.pathname)) return Promise.resolve(new Response('[]'));
      if (state.includes(url.pathname)) return Promise.resolve(new Response(null, { status: 204 }));
    }
    return original.call(this, input, init);
  };
}

function installProfileWrites({ phase, hours, workerSource }: { phase: Phase; hours: number; workerSource: string },
  install: typeof installWriteProbe, track: typeof trackWrites) {
  const writes = track(phase);
  const now = Date.now;
  Date.now = () => now() + hours * 3600000;
  window.__tvWrites = writes;
  install(writes.record);
  // Page preload scripts do not reach workers. Prepend the same hooks to
  // the verified worker in memory, leaving the installed bundle untouched.
  const workerUrl = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  window.Worker = class extends Worker {
    constructor(url: string | URL, options?: WorkerOptions) {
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

export async function withProfilePreload<T>(client: TvClient, url: string, preload: string, work: () => Promise<T>) {
  const source = `if (location.href === ${JSON.stringify(url)}) { try {
    (${isolateProfileSync})(${JSON.stringify(ROUTES)});
    ${preload}
  } catch (error) { window.stop(); throw error; } }`;
  const { identifier } = await boundedCall(client, 'Page.addScriptToEvaluateOnNewDocument', { source });
  try {
    return await work();
  } finally {
    await boundedCall(client, 'Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
}

async function withProfile<T>(client: TvClient, setup: ProfileSetup, work: () => Promise<T>,
  write?: { phase: Phase; hours: number }) {
  const options = { workerSource: setup.workerSource, ...write };
  const writeProbe = write
    ? `(${installProfileWrites})(${JSON.stringify(options)}, ${installWriteProbe}, ${trackWrites});`
    : '';
  return withProfilePreload(client, setup.url,
    `${writeProbe} (${installInteractiveProbe})(${JSON.stringify(searchProbe)});`, work);
}

export function searchPlaylist(origin: string) {
  const playlist = interactivePlaylists(origin, 'searchSteady')[0];
  if (!('xtream' in playlist)) throw new Error('Missing TV profile credentials');
  return playlist;
}

function profileEnvironment(client: TvClient, io: TvProfileIo, setup: ProfileSetup, profile: Profile,
  network: FootprintEnvironment['network']): FootprintEnvironment {
  const send: Send = (method, params) => boundedCall(client, method, params, 180000);
  const evaluate: Evaluate = fn => io.evaluate(client, fn, undefined, 30000);
  let keepBackup = false;
  const prepare = async (origin: string) => {
    await io.prepare({ keepBackup, profilePlaylist: searchPlaylist(origin) });
    keepBackup = true;
  };
  return {
    network,
    async withApp(server, work) {
      await prepare(server.origin);
      const launch = (preload = '') => withProfilePreload(client, setup.url, preload,
        () => navigateWithoutCache(client, setup.url));
      return work({
        ...browserDriver(send, evaluate), launch, observe: () => io.observeTvWorkers(client),
        retainedRss: async () => io.readRendererMemory().rssMiB,
        posterWidth: () => posterWidth(send, fn => client.on('Fetch.requestPaused', fn), launch),
      });
    },
    async allocations(kind, origin) {
      // Parser-only runs also need a backup so cleanup relaunches the stopped app.
      if (!keepBackup) await prepare(origin);
      const stopped = await stopAppPage(client, evaluate);
      try {
        await io.installParserBundle(client);
        return await parserAllocation(send, kind, origin, profile);
      } finally {
        await releaseAppPage(client, stopped);
      }
    },
  };
}

export function withTvProfile<T>(runBenchmark: typeof runTvBenchmark,
  run: (client: TvClient, io: TvProfileIo, context: {
    device: Awaited<ReturnType<TvProfileIo['readDevice']>>; setup: ProfileSetup; quotaBytes: number;
    revision: string; network: { deviceIp: string; advertisedHost?: string; port?: number };
  }) => Promise<T>, footprint = false, writes = false) {
  if (process.env.BENCHMARK_INTERACTIVE_PROFILE_DIR) throw new Error('Run TV profiles without CPU profiling');
  const deviceIp = resolveConfiguredDeviceIp();
  return runBenchmark(async (client, io) => {
    const device = await io.readDevice(client);
    const { modelName, sdkVersion } = device;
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
    if (!quotaBytes || !Number.isFinite(quotaBytes) || quotaBytes <= 0) throw new Error('Missing TV storage quota');
    if (worker !== await readFile('dist/js/app-worker.js', 'utf8')) {
      throw new Error('Installed worker does not match dist/js/app-worker.js. Reinstall before benchmarking.');
    }
    const setup = {
      url: `${url}?benchmark-profile`,
      workerSource: writes ? `(${installWriteProbe})(text => postMessage({ benchmarkWrite: text }));\n${worker}` : null,
    };
    const revision = createHash('sha256').update(io.build.bundleSha256).update(worker).digest('hex');
    const network = { deviceIp, advertisedHost: io.advertisedHost, port: io.port };
    return run(client, io, { device, setup, quotaBytes, revision, network });
  }, footprint);
}

export async function runTvProfiles(runBenchmark: typeof runTvBenchmark,
  suite: 'footprint' | 'memory-growth' | 'cache-writes', selection?: string) {
  const footprint = suite === 'footprint';
  const scenes = footprintScenes(footprint && selectedSuite() === 'footprint' ? process.env.BENCHMARK_SCENE : undefined);
  const writes = suite === 'cache-writes';
  const points = footprint ? [] : selectedGrowthCases(selection ?? '');
  const report = await withTvProfile(runBenchmark, async (client, io, { device, setup, quotaBytes, revision, network }) => {
    const { modelName, sdkVersion, userAgent, screen } = device;
    if (footprint) {
      const profile = footprintProfile(userAgent, device);
      const measured = await runFootprint(profile, profileEnvironment(client, io, setup, profile, network), scenes);
      return {
        target: 'webos-tv', revision, device, generatedAt: new Date().toISOString(),
        suites: { memory: { footprint: measured.footprint } }, samples: measured.samples,
      };
    }
    const profiles = workloadProfiles(points, {
      appVersion: io.build.appVersion, modelName, sdkVersion, screen, browserVersion: userAgent, cpuRate: 1, quotaBytes,
    });
    const prepare = async (server: InteractiveServer, index: number) => {
      const { bytes, entries } = await io.prepare({
        keepBackup: index > 0, profilePlaylist: searchPlaylist(server.origin),
      });
      return { bytes, entries };
    };
    const evaluate: Evaluate = fn => io.evaluate(client, fn, undefined, 30000);
    const results = writes ? await runCacheWrites(points, {
      network,
      async withCase(server, index, run) {
        const startCache = await prepare(server, index);
        await run((phase, hours) => withProfile(client, setup, async () => {
          await navigateWithoutCache(client, setup.url);
          return measureWritePhase(server, {
            evaluate,
            quiet: ms => io.evaluate(client, n => window.__tvWrites.quiet(n), ms, 10000),
            report: count => io.evaluate(client, n => window.__tvWrites.report(n), count, 10000),
          });
        }, { phase, hours }), startCache);
      },
    }) : await runRendererGrowth(points, network, {
      prepare,
      measure: (server, label) => withProfile(client, setup, async () => {
        const workers = await io.observeTvWorkers(client);
        let stop;
        try {
          stop = await startTvRendererRssSampler(io.appId, 100).catch(error => {
            console.warn(`TV peak RSS unavailable: ${String(error)}`);
            return async () => null;
          });
          await navigateWithoutCache(client, setup.url);
          const result = await measureRendererGrowth(server, {
            evaluate, stop, rendererMemory: io.readRendererMemory,
            workerHeap: collect => workers.sampleMemory({ collect }),
            async pageHeap(collect) {
              if (!collect) return boundedCall(client, 'Runtime.getHeapUsage', {}, 30000);
              await boundedCall(client, 'HeapProfiler.collectGarbage', {}, 60000);
              return boundedCall(client, 'Runtime.getHeapUsage');
            },
          });
          if (label !== 'epg-sparse') return result;
          await io.installParserBundle(client);
          return { ...result, ...await evaluate(guideSearchSample) };
        } finally {
          await stop?.();
          await workers.stop();
        }
      }),
    });
    return { target: 'webos-tv', revision, generatedAt: new Date().toISOString(), profiles, results };
  }, footprint && (scenes.m3u || scenes.xmltv), writes);
  // Publish only after the installed app has been restored and relaunched.
  if (process.exitCode || !report) return;
  await mkdir(output, { recursive: true });
  const prefix = `tv-${suite === 'memory-growth' ? 'growth' : suite}`;
  const saved = `${prefix}-${report.generatedAt.replace(/[:.]/g, '-')}.json`;
  const json = JSON.stringify({ version: BENCHMARK_VERSION, ...report }, null, 2) + '\n';
  await writeFile(`${output}/${saved}`, json, { flag: 'wx' });
  if (!footprint) {
    await writeFile(resolve(output, `${saved}.tmp`), json);
    await rename(resolve(output, `${saved}.tmp`), `${output}/${prefix}-latest.json`);
  }
  console.log(`TV report: ${output}/${saved}`);
  return report;
}
