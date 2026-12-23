import type { Phase } from '../shared/phases.ts';
import { assertBenchmarkScale, runBenchmarkSuites } from './navigation.ts';
import {
  assertColdLoadBenchmark, assertStartupHoverBenchmark, buildM3UFixture, installColdLoadFixture,
  measureStartupHoverBenchmark, waitForStartupSettled,
} from './startup.ts';
import {
  assertGroupBenchmarkScale, assertM3USearchBenchmark, assertSettledSearchBenchmark, installM3USearchFixture,
  installMixedScriptSearchFixture, installSettledWorkerProbe, installUniqueGroupFixture,
  runGroupBenchmark, runM3USearchBenchmark, runSettledSearchBenchmark,
} from './search.ts';
import { assertParentalBenchmark, measureParental } from './parental.ts';
import { measureTimeline } from './guide.ts';
import { runAfterLeaveBenchmark, type AfterLeaveIo, type AfterLeaveOptions } from './after-leave.ts';
import { COLD_PLAYLIST_URL, FIXTURE, KEY_SAMPLES, QUERY_SAMPLES } from '../fixtures/workload.ts';
import { errorMessage } from '../driver/app-teardown.ts';
import { assertXMLTVCatalogBenchmark, measureDerivedIndexBenchmark, measureXMLTVCatalogBenchmark, runRawParserBenchmarks } from './parsers.ts';
import { type BenchmarkRunOptions, type BenchmarkSuites, type MixedScriptSearchFixture, type XMLTVPipelineBenchmark, type DerivedIndexBenchmark, type XMLTVCatalogBenchmark } from '../shared/types.ts';
import type { BrowserDriver } from '../driver/cdp.ts';
import { pointer } from './pointer.ts';
import { retainedMemory } from './retained-memory.ts';

interface CoreOptions extends BenchmarkRunOptions {
  parentalSource?: 'live' | 'vod';
  backupKey: string;
  scale: number;
  playlistKey: string;
  accountId: string;
  epgUrl: string;
  epgFormat: string;
  coldUrl: string;
  partial?: Phase[] | null;
}

function parentalSource(): 'live' | 'vod' | undefined {
  const scenes = process.env.BENCHMARK_SCENE?.split(',') ?? [];
  const live = scenes.includes('parental.live');
  const vod = scenes.includes('parental.vod');
  return live === vod ? undefined : live ? 'live' : 'vod';
}

export const coreOptions = {
  parentalSource: parentalSource(),
  ...FIXTURE, keySamples: KEY_SAMPLES, querySamples: QUERY_SAMPLES, coldUrl: COLD_PLAYLIST_URL,
};

export function coldPlaylist() {
  return { url: coreOptions.coldUrl, contentType: 'application/vnd.apple.mpegurl', body: buildM3UFixture(coreOptions.scale) };
}

export async function startupReady(launch: () => Promise<void>) {
  const start = Date.now();
  await launch();
  return Date.now() - start;
}

export async function measureAfterLeave(
  options: Omit<AfterLeaveOptions, 'accountId' | 'epgUrl'>,
  io: Omit<AfterLeaveIo, 'delay' | 'log' | 'workers'> & {
    workers: AfterLeaveIo['workers'] & { stop(): Promise<unknown> };
  },
) {
  try {
    return await runAfterLeaveBenchmark({
      accountId: FIXTURE.accountId, epgUrl: FIXTURE.epgUrl, ...options,
    }, {
      ...io,
      delay: milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
      log: message => console.log(message),
    });
  } finally {
    await io.workers.stop();
  }
}

type RendererMemory = { rssMiB: number | null; highWaterMiB: number | null };

interface CoreEnvironment extends BrowserDriver {
  call<A, R>(fn: (arg: A) => R | Promise<R>, arg: A, timeout?: number): Promise<R>;
  reload(): Promise<void>;
  installParser(): Promise<void>;
  pipeline(): Promise<XMLTVPipelineBenchmark>;
  withColdPlaylist?(measure: () => Promise<ColdSample>): Promise<ColdSample>;
  largePlaylist(): Promise<unknown>;
  filteredPlaylist(): Promise<unknown>;
  refresh(): Promise<unknown>;
  rendererMemory(): RendererMemory | Promise<RendererMemory>;
  reinstall(extra?: () => Promise<MixedScriptSearchFixture>): Promise<{ url: string | null; fixture?: MixedScriptSearchFixture }>;
  afterLeave(url: string | null): Promise<unknown>;
  preload(probe: () => void): Promise<() => Promise<unknown>>;
  launch(url: string | null, first: boolean): Promise<void>;
}

type ColdSample = { readyMs: number; channels: number; rendered: number };

export async function runLargeLoads(io: Pick<CoreEnvironment, 'largePlaylist' | 'filteredPlaylist' | 'refresh'>,
  print = false, selected = print ? process.env.BENCHMARK_SCENE?.split(',') : undefined) {
  const largePlaylist = !selected || selected.includes('full') ? await io.largePlaylist() : null;
  if (print && largePlaylist) console.log(`Large playlist benchmark result: ${JSON.stringify(largePlaylist)}`);
  const largePlaylistFiltered = !selected || selected.includes('filtered') ? await io.filteredPlaylist() : null;
  if (print && largePlaylistFiltered) console.log(`Filtered large playlist benchmark result: ${JSON.stringify(largePlaylistFiltered)}`);
  const largePlaylistRefresh = !selected || selected.includes('refresh') ? await io.refresh() : null;
  if (print && largePlaylistRefresh) console.log(`Large playlist refresh benchmark result: ${JSON.stringify(largePlaylistRefresh)}`);
  return { largePlaylist, largePlaylistFiltered, largePlaylistRefresh };
}

export function measureCustomGroupOrder() {
  return window.__IPTV_BENCHMARK__!.measureGroupOrder();
}

export async function runCore(io: CoreEnvironment, options: CoreOptions) {
  const { scale, keySamples, querySamples, playlistKey, partial } = options;
  const runs = (phase: Phase) => !partial || partial.includes(phase);
  const settle = await io.call(waitForStartupSettled, {});
  if (partial?.length === 1 && runs('startup')) return { startup: { settle }, memory: {} };
  const hover = runs('hover') ? await io.evaluate(measureStartupHoverBenchmark) : null;
  if (hover) assertStartupHoverBenchmark(hover);
  await io.installParser();
  const parsers: Partial<ReturnType<typeof runRawParserBenchmarks> & {
    xmltvPipeline: XMLTVPipelineBenchmark; xmltvCatalog: XMLTVCatalogBenchmark; derivedIndexes: DerivedIndexBenchmark;
  }> =
    runs('rawParsers') ? await io.call(runRawParserBenchmarks, { scale }) : {};
  await io.collect();
  if (runs('xmltv')) {
    parsers.xmltvPipeline = await io.pipeline();
    await io.collect();
  }
  const full = runs('core') || runs('navigation') ? await io.call(runBenchmarkSuites, { keySamples, querySamples }) : null;
  const suites: Partial<BenchmarkSuites> = full ?? {};
  const interactions = suites.interactions ?? {};
  const search: Record<string, Record<string, unknown>> = suites.search ?? {};
  if (runs('pointer')) interactions.magicRemote = await pointer(io, scale);
  const retained = runs('reopen') ? await retainedMemory(io) : null;
  if (!retained) await io.collect();
  const heap = await io.heap();
  const parserIo = { evaluate: io.call, collectGarbage: io.collect, heapUsed: async () => (await io.heap()).usedSize };
  if (runs('xmltvCatalog')) {
    parsers.xmltvCatalog = await measureXMLTVCatalogBenchmark(scale, parserIo);
    assertXMLTVCatalogBenchmark(parsers.xmltvCatalog);
  }
  if (runs('parental')) {
    const parental = await measureParental(io, options);
    assertParentalBenchmark(parental, scale, options.parentalSource);
    suites.parental = parental;
  }
  const timelineSelected = runs('core') || runs('timeline');
  if (timelineSelected) {
    if (runs('core') && !suites.epg) throw new Error('Missing EPG measurements before Timeline');
    if (runs('parental')) await io.installParser();
    await io.collect();
    const timeline = await measureTimeline(io, options);
    suites.epg = Object.assign(suites.epg ?? {}, { timeline });
  }
  if (runs('m3uSearch') || runs('groups')) {
    if (timelineSelected || runs('parental')) await io.installParser();
    await io.call(installM3USearchFixture, { playlistKey });
    await io.reload();
  }
  if (runs('m3uSearch')) {
    const m3u = await io.call(runM3USearchBenchmark, { querySamples });
    assertM3USearchBenchmark(m3u);
    search.m3u = m3u;
  }
  if (runs('groups')) {
    await io.installParser();
    const customOrder = await io.evaluate(measureCustomGroupOrder);
    await io.call(installUniqueGroupFixture, { playlistKey, scale });
    const start = Date.now();
    await io.reload();
    const startupMs = Date.now() - start;
    const navigation = await io.call(runGroupBenchmark, { keySamples });
    const groups = { ...navigation, ...customOrder, startupMs, totalMs: Date.now() - start };
    assertGroupBenchmarkScale(groups, scale);
    suites.groups = groups;
  }
  if (runs('coldLoad')) {
    await io.call(installColdLoadFixture, { accountId: options.accountId, url: options.coldUrl });
    const measure = async () => {
      const start = performance.now();
      await io.reload();
      const sample = await io.evaluate(() => ({
        rendered: document.querySelectorAll('.channel-item').length,
        channels: Math.round(parseFloat(document.querySelector<HTMLElement>('.channel-list-spacer')?.style.height || '0') / 88),
      }));
      return { readyMs: Math.round((performance.now() - start) * 10) / 10, ...sample };
    };
    const coldLoad = await (io.withColdPlaylist ? io.withColdPlaylist(measure) : measure());
    assertColdLoadBenchmark(coldLoad, scale);
    suites.coldLoad = coldLoad;
  }
  const loads = runs('largePlaylist') ? await runLargeLoads(io)
    : { largePlaylist: null, largePlaylistFiltered: null, largePlaylistRefresh: null };
  if (runs('derivedIndexes')) {
    await io.installParser();
    parsers.derivedIndexes = await measureDerivedIndexBenchmark({ scale }, parserIo);
  }
  Object.assign(suites, { parsers, interactions, search });
  if (!partial && full) assertBenchmarkScale(full, scale);
  const renderer = await io.rendererMemory();
  let afterLeave = null;
  if (runs('afterLeave')) {
    const { url } = await io.reinstall();
    afterLeave = await io.afterLeave(url);
  }
  if (runs('settledSearch')) {
    const { epgUrl, epgFormat } = options;
    const { fixture, url } = await io.reinstall(() =>
      io.call(installMixedScriptSearchFixture, { playlistKey, epgUrl, epgFormat }, 300_000));
    if (!fixture) throw new Error('Missing settled search fixture');
    const removeProbe = await io.preload(installSettledWorkerProbe);
    let sampleError;
    try {
      for (const catalogs of [true, false]) {
        if (!catalogs) {
          await io.installParser();
          await io.call(installM3USearchFixture, { playlistKey }, 300_000);
        }
        await io.launch(url, catalogs);
        await io.call(waitForStartupSettled, {}, 180_000);
        const result = await io.call(runSettledSearchBenchmark, {
          querySamples, catalogs, channels: fixture.channels, programmes: fixture.programmes,
          guideTitle: fixture.guideTitle, expected: fixture.expected,
        }, 420_000 + 300_000 * (3 + 2 * (1 + querySamples)));
        assertSettledSearchBenchmark(catalogs ? 'Xtream' : 'M3U', result, fixture);
        const section = catalogs ? 'xtream' : 'm3u';
        search[section] ??= {};
        search[section].settled = result;
      }
    } catch (error) {
      sampleError = error;
      throw error;
    } finally {
      try {
        await removeProbe();
      } catch (error) {
        if (!sampleError) throw error;
        if (sampleError instanceof Error) {
          sampleError.message += ` (removing the worker probe also failed: ${errorMessage(error)})`;
        }
      }
    }
  }
  return {
    startup: { rendered: suites.channelList?.rendered, ...hover, settle },
    ...suites,
    memory: {
      usedHeapMiB: Math.round(heap.usedSize / 1048576 * 10) / 10,
      totalHeapMiB: Math.round(heap.totalSize / 1048576 * 10) / 10,
      retained, ...renderer, ...loads, afterLeave,
    },
  };
}
