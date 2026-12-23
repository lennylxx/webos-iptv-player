import { boundedCall, navigateWithoutCache, releaseAppPage, stopAppPage } from '../driver/app-teardown.ts';
import { retainedCatalogBytes, withCategoryFallback } from '../driver/catalog.ts';
import { browserDriver, type Evaluate, type Send } from '../driver/cdp.ts';
import { observeTvWorkers } from '../driver/tv-workers.ts';
import { watchWarmCache } from '../driver/warm-cache.ts';
import { interactivePlaylists, interactiveWorkload, type InteractiveFlow, type InteractiveServer } from '../fixtures/interactive.ts';
import { disableInteractivePlayback, installIdbLatency, installInteractiveProbe } from '../probes/interactive.ts';
import { installRenewalProbe, measureCategoryRenewals, runCatalog, runCategoryGrid } from '../suites/catalog.ts';
import { interactiveTimeout, measureInteractiveFlow, runInteractive, searchProbe } from '../suites/interactive.ts';
import { writeBenchmarkReport } from '../report/writer.ts';
import type { runTvBenchmark, TvProfileIo } from './tv-environment.ts';
import { searchPlaylist, withProfilePreload, withTvProfile } from './tv-profiles.ts';
import type { TvClient } from './tv-runner.ts';
import { sceneNames } from '../cli/scenes.ts';
import { logoPng, measureLogoScroll, runLogos } from '../suites/logos.ts';

const native = { cpuRate: 1, idbReadMs: 0, idbCommitMs: 0, fsyncMs: 0 };

export function tvInteractivePage(client: TvClient, io: TvProfileIo, url: string) {
  const send: Send = (method, params) => boundedCall(client, method, params, 120_000);
  const evaluate: Evaluate = fn => io.evaluate(client, fn, undefined, 30_000);
  const timeoutMs = interactiveTimeout();
  let keepBackup = false;
  const prepare = async (server: InteractiveServer, flow: InteractiveFlow) => {
    // Keep the same backup owner and guide URL when switching input formats.
    const account = searchPlaylist(server.origin);
    await io.prepare({ keepBackup, profilePlaylist: account });
    keepBackup = true;
    const playlist = interactivePlaylists(server.origin, flow)[0];
    if (!('xtream' in playlist)) {
      await io.evaluate(client, value => localStorage.setItem('iptv_playlists', JSON.stringify([value])),
        { ...playlist, id: account.id }, 10_000);
    }
  };
  const launch = (source = '') => withProfilePreload(client, url,
    `(${disableInteractivePlayback})(); ${source}`, () => navigateWithoutCache(client, url, { timeoutMs }));
  const unload = async () => releaseAppPage(client, await stopAppPage(client, evaluate));
  const probe = (flow: InteractiveFlow, phase: 'seed' | 'measure', appOnly = false) =>
    `(${installInteractiveProbe})(${JSON.stringify({ ...searchProbe, watchTimeoutMs: timeoutMs, flow, phase, appOnly })});`;
  return {
    async measure(server: InteractiveServer, flow: InteractiveFlow, network: string, label: string, mode?: 'appOnly') {
      await prepare(server, flow);
      return measureInteractiveFlow(server, flow, network, label, mode ?? 'interactive',
        { timeoutMs, cpuRate: 1, workerThrottle: false }, {
          evaluate, unload,
          snapshot: () => watchWarmCache(send, (event, changed) => client.on(event, changed)),
          launch: (phase, appOnly) => launch(`(${installIdbLatency})(${JSON.stringify(native)}); ${probe(flow, phase, appOnly)}`),
          async observe() {
            // Some TV debuggers expose worker heaps but no performance domain.
            const available = await send('Performance.enable').then(() => true, () => false);
            return available ? observeTvWorkers(client, true) : io.observeTvWorkers(client);
          },
          async navigationStart() {
            const performance = await send('Performance.getMetrics').catch(() => null);
            return performance?.metrics.find(metric => metric.name === 'NavigationStart')?.value ?? null;
          },
          async pageHeap(collect) {
            if (collect) await send('HeapProfiler.collectGarbage');
            return send('Runtime.getHeapUsage');
          },
          writeReport: (name, report) => writeBenchmarkReport(`tv-${name}`, report),
        });
    },
    async pages(server: InteractiveServer) {
      await prepare(server, 'xtreamMovies');
      const workers = await io.observeTvWorkers(client);
      try {
        await launch();
        return await runCategoryGrid(server, browserDriver(send, evaluate),
          () => retainedCatalogBytes(send, workers.count));
      } finally {
        await workers.stop();
      }
    },
    async renewals(server: InteractiveServer) {
      await prepare(server, 'searchSteady');
      return withCategoryFallback(server.origin, send, fn => client.on('Fetch.requestPaused', fn), () =>
        measureCategoryRenewals(server, timeoutMs, async (cold, measure) => {
          if (!cold) await unload();
          await launch(`${cold ? '' : `(${installRenewalProbe})();`} ${probe('searchSteady', 'measure')}`);
          await measure(evaluate);
        }));
    },
  };
}

function isolateLogoPlayback() {
  // Native playback can start on src assignment even with play() disabled.
  const media = HTMLMediaElement.prototype;
  Object.defineProperty(media, 'src', { configurable: true, set() {}, get: () => '' });
  Object.defineProperty(media, 'readyState', { configurable: true, get: () => 4 });
}

export async function runTvLogos(runBenchmark: typeof runTvBenchmark) {
  const report = await withTvProfile(runBenchmark, async (client, io, { device, setup, network }) => {
    const png = Buffer.from(await io.evaluate(client, logoPng, undefined, 30_000), 'base64');
    const scenes = process.env.BENCHMARK_SCENE?.split(',') ?? sceneNames.logos;
    let keepBackup = false;
    const result = await runLogos(device.userAgent, png, scenes, async (origin, scene, mode, keys) => {
      const playlist = { id: 'benchmark-logos', name: 'Test', url: origin + '/list.m3u', epgUrl: origin + '/guide.xml' };
      await io.prepare({ keepBackup, profilePlaylist: playlist });
      keepBackup = true;
      await io.evaluate(client, layout => localStorage.setItem('iptv_guide_layout', JSON.stringify(layout)),
        scene === 'timeline' ? 'timeline' : 'schedule', 10_000);
      await withProfilePreload(client, setup.url, `(${disableInteractivePlayback})(); (${isolateLogoPlayback})();`,
        () => navigateWithoutCache(client, setup.url));
      return io.evaluate(client, measureLogoScroll, { origin, scene, mode, keys }, 180_000);
    }, network);
    return { ...result, device, ...io.build };
  });
  if (!report || process.exitCode) throw new Error('TV logos did not finish or restore');
  return report;
}

export async function runTvInteractive(runBenchmark: typeof runTvBenchmark, suite: 'interactive' | 'catalog') {
  const report = await withTvProfile(runBenchmark, async (client, io, { device, setup, quotaBytes, revision, network }) => {
    const page = tvInteractivePage(client, io, setup.url);
    const { modelName, sdkVersion, screen, userAgent: browser } = device;
    const common = { browser, device, revision, ...io.build, cpuRate: 'native' };
    if (suite === 'catalog') {
      const result = await runCatalog(browser, { network, pages: page.pages, renewals: page.renewals },
        process.env.BENCHMARK_SCENE);
      const movies = { ...result.profiles.movies, modelName, sdkVersion, screen, quotaBytes,
        appVersion: io.build.appVersion, cpuRate: 1 };
      return { ...common, ...result, profiles: { movies } };
    }
    const workload = interactiveWorkload();
    const result = await runInteractive({
      ...workload, fixture: { ...workload.fixture, ...network },
      name: 'native', device: native, workerThrottle: false, native: true,
    }, page.measure);
    return { ...common, interactive: result.config, suites: { interactive: result.suite }, unsupported: result.unsupported };
  });
  if (!report || process.exitCode) throw new Error(`TV ${suite} did not finish or restore`);
  return report;
}
