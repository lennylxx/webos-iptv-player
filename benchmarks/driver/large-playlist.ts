import { type Page, type CDPSession } from '@playwright/test';
import { type LargePlaylistRefreshBenchmarkOptions, type LargePlaylistRefreshMemoryBenchmark, runLargePlaylistRefreshBenchmark } from '../suites/playlist-refresh.ts';
import { execFile } from 'node:child_process';
import { bytesToMiB, roundHundredths } from '../shared/helpers.ts';
import type { LargePlaylistIo } from '../suites/large-playlist.ts';

export interface LargePlaylistBenchmarkIo {
  page: Page;
  browserCdp: CDPSession;
  pageCdp: CDPSession;
  collectGarbage: () => Promise<unknown>;
  delay: (milliseconds: number) => Promise<void>;
}

type ChromiumSample = Awaited<ReturnType<typeof sampleChromiumMemory>>;

export function chromiumRendererMetrics(samples: ChromiumSample[]) {
  const baseline = samples[0];
  const retained = samples[samples.length - 1];
  const peakRssBytes = Math.max(...samples.map(sample => sample.rssBytes));
  return {
    baselineRendererProcesses: baseline.rendererCount,
    peakRendererProcesses: Math.max(...samples.map(sample => sample.rendererCount)),
    baselineRssMiB: bytesToMiB(baseline.rssBytes),
    peakRssMiB: bytesToMiB(peakRssBytes),
    peakRssDeltaMiB: bytesToMiB(peakRssBytes - baseline.rssBytes),
    retainedRssMiB: bytesToMiB(retained.rssBytes),
    retainedRssDeltaMiB: bytesToMiB(retained.rssBytes - baseline.rssBytes),
  };
}

export function desktopPlaylistDriver(io: LargePlaylistBenchmarkIo) {
  return {
    prepare: () => io.page.goto('/'),
    evaluate: (fn, arg) => io.page.evaluate(fn as (value: unknown) => ReturnType<typeof fn>, arg),
    reload: () => io.page.reload({ waitUntil: 'domcontentloaded' }),
    delay: io.delay,
    collectGarbage: io.collectGarbage,
    sampleMemory: () => sampleChromiumMemory(io),
    rendererMetrics: chromiumRendererMetrics,
  } satisfies LargePlaylistIo<ChromiumSample, unknown>;
}

interface ProcessMemory {
  startRssMiB: number;
  peakRssMiB: number;
  peakRssDeltaMiB: number;
  rendererHighWaterMiB: number | null;
}

export function tvPlaylistMemory(io: {
  heapUsedBytes(): Promise<number>;
  readRendererMemory(): { rssMiB: number | null; highWaterMiB: number | null };
  startProcessSampling(intervalMs: number): Promise<() => Promise<ProcessMemory | null>>;
}) {
  let baselineRss: number | null = null;
  let processMemory: ProcessMemory | null = null;
  return {
    async sampleMemory(phase: 'baseline' | 'loading' | 'retained') {
      const heapUsedBytes = await io.heapUsedBytes();
      // Reading RSS over tv.sh blocks, so only the separate sampler reads it during the load.
      if (phase === 'baseline') baselineRss = io.readRendererMemory().rssMiB;
      return { heapUsedBytes };
    },
    async startProcessSampling(intervalMs: number) {
      const stop = await io.startProcessSampling(intervalMs);
      return async () => { processMemory = await stop(); };
    },
    rendererMetrics() {
      const retained = io.readRendererMemory();
      return {
        baselineRendererProcesses: 1,
        peakRendererProcesses: 1,
        baselineRssMiB: processMemory?.startRssMiB ?? baselineRss,
        peakRssMiB: processMemory?.peakRssMiB ?? retained.highWaterMiB,
        peakRssDeltaMiB: processMemory?.peakRssDeltaMiB ?? null,
        retainedRssMiB: retained.rssMiB,
        retainedRssDeltaMiB: baselineRss === null || retained.rssMiB === null
          ? null : roundHundredths(retained.rssMiB - baselineRss),
        rendererHighWaterMiB: processMemory?.rendererHighWaterMiB ?? retained.highWaterMiB,
      };
    },
  };
}

// The desktop side of runLargePlaylistRefreshBenchmark, on a page that has
// not loaded the app yet.
export async function measureLargePlaylistRefreshMemory(
  options: LargePlaylistRefreshBenchmarkOptions,
  io: LargePlaylistBenchmarkIo,
): Promise<LargePlaylistRefreshMemoryBenchmark> {
  await io.page.goto('/');
  return runLargePlaylistRefreshBenchmark(options, {
    evaluate: (fn, arg) => io.page.evaluate(fn as (value: unknown) => ReturnType<typeof fn>, arg),
    delay: io.delay,
    // The page's context closes with the run, taking the script with it.
    addPreloadScript: async (source) => {
      await io.page.addInitScript(source);
      return async () => {};
    },
    reload: () => io.page.reload({ waitUntil: 'domcontentloaded' }),
    collectGarbage: io.collectGarbage,
    sampleMemory: () => sampleChromiumMemory(io),
    samplePeak: () => sampleChromiumMemory(io),
  });
}

export async function sampleChromiumMemory(io: LargePlaylistBenchmarkIo) {
  const [renderer, heap] = await Promise.all([
    chromiumRendererRss(io.browserCdp),
    io.pageCdp.send('Runtime.getHeapUsage'),
  ]);
  return { ...renderer, heapUsedBytes: heap.usedSize };
}

export async function chromiumRendererRss(browserCdp: CDPSession) {
  const processes = await browserCdp.send('SystemInfo.getProcessInfo');
  const pids = processes.processInfo
    .filter(info => info.type.toLowerCase() === 'renderer')
    .map(info => info.id)
    .filter(pid => Number.isInteger(pid) && pid > 0);
  return {
    rssBytes: await processRss(pids),
    rendererCount: pids.length,
  };
}

async function processRss(pids: number[]) {
  if (!pids.length) return 0;
  const output = await new Promise<string>((resolve, reject) => {
    execFile('ps', ['-o', 'rss=', '-p', pids.join(',')], {
      encoding: 'utf8',
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
  return output.trim().split(/\s+/)
    .filter(Boolean)
    .reduce((total, value) => total + Number(value) * 1024, 0);
}
