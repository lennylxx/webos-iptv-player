import { INTERACTIVE_NETWORKS, type InteractiveServer } from '../fixtures/interactive.ts';
import { type InteractiveProbeRaw } from '../probes/interactive.ts';
import { growthHeap, type HeapUsage, unsupportedMetrics } from '../metrics/memory.ts';
import { readGrowthStorage } from '../probes/storage.ts';
import { assertGuideCoverage, liveColumnCases, selectedGrowthCases } from '../fixtures/profiles.ts';
import { withFixtureServer } from '../fixtures/server.ts';
import { checkedSearch, waitForHeapProbe } from './interactive.ts';
import type { Evaluate } from '../driver/cdp.ts';
import type { measureGuideSearch } from '../probes/guide-search.ts';

export function guideSearchSample() {
  if (!window.__IPTV_BENCHMARK__) throw new Error('Missing guide search probe');
  return window.__IPTV_BENCHMARK__.measureGuideSearch();
}

export type GrowthCase = ReturnType<typeof selectedGrowthCases>[number];
export type ProfileNetwork = Pick<Parameters<typeof withFixtureServer>[0], 'deviceIp' | 'advertisedHost' | 'port'>;

// Include every requested case even in checkpoints written mid-sweep.
export function workloadProfiles<T extends object>(points: GrowthCase[], settings: T) {
  return Object.fromEntries(points.map(({ label, ...fixture }) => [label, { ...fixture, ...settings }]));
}

export async function runProfileCases(points: GrowthCase[], network: ProfileNetwork,
  measure: (server: InteractiveServer, point: GrowthCase, index: number) => Promise<void>,
  checkpoint?: () => Promise<void>) {
  for (const [index, point] of points.entries()) {
    await withFixtureServer({ ...point, ...network }, server => measure(server, point, index));
    await checkpoint?.();
  }
}

export function firstCandidateTiming(marks: InteractiveProbeRaw['marks']) {
  const { firstCandidateTypedAt: start, firstCandidateDom: dom, firstCandidate: end } = marks;
  if (![start, dom, end].every(Number.isFinite) || dom < start || dom > end) return null;
  return { domMs: Math.round((dom - start) * 10) / 10, nextFrameMs: Math.round((end - dom) * 10) / 10 };
}

function growthFields(raw: InteractiveProbeRaw, search: ReturnType<typeof checkedSearch>, cpuRate: number) {
  if (raw.programmes === null || raw.dropped === null) throw new Error('Incomplete programme counts');
  return {
    programmesKept: raw.programmes, indexedProgrammes: raw.indexedProgrammes, dropped: raw.dropped, cpuRate,
    liveVisibleMs: Math.round(raw.marks.liveVisible * 10) / 10,
    playlistLoadedMs: raw.events['playlist.load.completed']
      ? Math.round(raw.events['playlist.load.completed'].first * 10) / 10 : null,
    liveDelivery: raw.liveDelivery,
    firstCandidateMs: search.firstCandidateMs, allResultsMs: search.allResultsMs,
    firstCandidateTiming: firstCandidateTiming(raw.marks),
  };
}

export type StartCache = { bytes: number; entries: number };

export function assertLiveDelivery(point: GrowthCase, row: Pick<ReturnType<typeof growthFields>,
  'liveDelivery' | 'liveVisibleMs' | 'playlistLoadedMs'>) {
  const { liveDelivery: delivery, liveVisibleMs, playlistLoadedMs } = row;
  if (!Number.isFinite(liveVisibleMs) || liveVisibleMs <= 0 || playlistLoadedMs === null
      || !Number.isFinite(playlistLoadedMs) || playlistLoadedMs <= 0) {
    throw new Error(`Missing Live timing for ${point.label}`);
  }
  if (!delivery || !Number.isSafeInteger(delivery.blocks) || delivery.blocks <= 0
      || !Number.isSafeInteger(delivery.bufferBytes) || delivery.bufferBytes <= 0
      || !Number.isSafeInteger(delivery.compactRows) || delivery.compactRows <= 0
      || delivery.plainRows < 0 || delivery.plainRows + delivery.compactRows !== point.liveEntries
      || !Number.isSafeInteger(delivery.exceptionRows) || delivery.exceptionRows < 0
      || delivery.exceptionRows > delivery.plainRows || (point.mixedLive && !delivery.exceptionRows)) {
    throw new Error(`Incomplete Live column delivery for ${point.label}`);
  }
}

function checkDelivery(point: GrowthCase, row: ReturnType<typeof growthFields>) {
  assertGuideCoverage(point.label, point, row);
  if (process.env.BENCHMARK_SCENE?.split(',').includes('live-columns') && liveColumnCases.includes(point.label)) {
    assertLiveDelivery(point, row);
  }
}

interface RendererGrowthIo {
  prepare(server: InteractiveServer, index: number): Promise<StartCache>;
  measure(server: InteractiveServer, label: string): ReturnType<typeof measureRendererGrowth>;
}

export async function runRendererGrowth(points: GrowthCase[], network: ProfileNetwork, io: RendererGrowthIo) {
  const results: unknown[] = [];
  await runProfileCases(points, network, async (server, point, index) => {
    const startCache = await io.prepare(server, index);
    server.setNetwork(INTERACTIVE_NETWORKS.unthrottled);
    const row = await io.measure(server, point.label);
    checkDelivery(point, row);
    results.push({ ...point, ...row, startCache });
    console.log(`TV ${point.label}/growth: ${row.peakRssMiB} MiB RSS peak, `
      + `${row.retainedRssMiB} MiB retained RSS, ${row.allResultsMs} ms Search`);
  });
  return results;
}

export interface GrowthRss {
  peakRssMiB: number | null;
  retainedRssMiB: number | null;
}

export function growthMemory(growth: ReturnType<typeof growthHeap>, rss: GrowthRss) {
  const { combinedPeakMiB, combinedRetainedMiB } = growth;
  const { peakRssMiB, retainedRssMiB } = rss;
  const optional = { combinedPeakMiB, combinedRetainedMiB, peakRssMiB, retainedRssMiB };
  const measured = Object.values(optional).filter(value => value !== null);
  if ([growth.heapPeakMiB, growth.heapRetainedMiB, ...measured].some(value => !Number.isFinite(value) || value <= 0)) {
    throw new Error('Incomplete growth memory sample');
  }
  return { ...growth, ...rss, unsupported: unsupportedMetrics(optional) };
}

export async function measureRendererGrowth(server: InteractiveServer, io: {
  evaluate: Evaluate;
  pageHeap(collect?: boolean): Promise<{ usedSize: number; backingStorageSize?: number }>;
  workerHeap(collect?: boolean): Promise<HeapUsage>;
  stop(): Promise<{ peakRssMiB: number; rendererHighWaterMiB: number } | null>;
  rendererMemory(): { rssMiB: number | null; highWaterMiB: number | null };
}) {
  const { raw, samples } = await waitForHeapProbe({
    evaluate: io.evaluate, pageHeap: io.pageHeap, workerHeap: io.workerHeap, timeline: true, backing: true,
  });
  const search = checkedSearch(raw, server.fixture);
  const worker = await io.workerHeap(true);
  const page = await io.pageHeap(true);
  const rss = await io.stop();
  const { rssMiB, highWaterMiB } = io.rendererMemory();
  if (!samples.some(sample => sample.workerBytes > 0) || raw.programmes === null || raw.dropped === null) {
    throw new Error('Incomplete TV memory sample');
  }
  return {
    ...rss,
    ...growthMemory(growthHeap(samples, page, worker), {
      peakRssMiB: rss?.peakRssMiB ?? null, retainedRssMiB: rssMiB,
    }),
    rendererHighWaterMiB: Math.max(rss?.rendererHighWaterMiB ?? 0, highWaterMiB ?? 0) || null,
    ...growthFields(raw, search, 1), storage: await io.evaluate(readGrowthStorage),
  };
}

export interface GrowthOptions {
  cpuRate: number;
  measure(server: InteractiveServer, label: string): Promise<{
    raw: InteractiveProbeRaw;
    userAgent: string;
    growth: ReturnType<typeof growthHeap> | null;
    rss: GrowthRss;
    guideSearch?: ReturnType<typeof measureGuideSearch>;
    storage: Awaited<ReturnType<typeof readGrowthStorage>> | null;
  }>;
  writeReport(name: string, report: { results: unknown[]; failures: unknown[] }): Promise<void>;
}

export async function runMemoryGrowth(selection: string, { cpuRate, measure, writeReport }: GrowthOptions) {
  if (process.env.BENCHMARK_INTERACTIVE_PROFILE_DIR) {
    throw new Error('Unset BENCHMARK_INTERACTIVE_PROFILE_DIR: CPU profiling changes memory growth timings');
  }
  const results: unknown[] = [];
  const failures: Array<{ label: string; error: string }> = [];
  await runProfileCases(selectedGrowthCases(selection), {}, async (server, point) => {
    const label = `growth-${point.label}`;
    try {
      const { raw, userAgent, storage, growth, rss, guideSearch } = await measure(server, label);
      const search = checkedSearch(raw, server.fixture);
      if (!raw.heap || !growth || !storage) {
        throw new Error(`Incomplete growth sample: ${JSON.stringify({
          channels: raw.channels, programmes: raw.programmes, dropped: raw.dropped, search,
        })}`);
      }
      const result = {
        ...point, ...growthFields(raw, search, cpuRate), ...raw.heap, ...growthMemory(growth, rss),
        browser: userAgent, fixture: server.fixture, storage, ...guideSearch,
      };
      checkDelivery(point, result);
      results.push(result);
      console.log(`Growth ${point.label}: ${growth.heapPeakMiB} MiB JS peak, ${growth.heapRetainedMiB} MiB JS retained`);
    } catch (error) {
      failures.push({ label: point.label, error: String(error) });
      console.error(`Growth ${point.label}: ${String(error).slice(0, 350)}`);
    }
  }, () => writeReport('growth-latest.json', { results, failures }));
  if (failures.length) throw new Error(`Incomplete growth cases: ${failures.map(f => f.label).join(', ')}`);
}
