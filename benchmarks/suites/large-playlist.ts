import { type LargePlaylistBenchmarkOptions, startLargePlaylistBenchmarkServer, LARGE_PLAYLIST_CATEGORIES } from '../fixtures/large-playlist.ts';
import { type LargePlaylistBenchmarkIo, desktopPlaylistDriver } from '../driver/large-playlist.ts';
import { installLargePlaylistSource, waitForLargePlaylistChannelCount, readLargePlaylistChannelCount } from '../probes/large-playlist.ts';
import { bytesToMiB, roundHundredths } from '../shared/helpers.ts';

interface PlaylistMetrics {
  totalEntries: number;
  liveEntries: number;
  keptCategories: number;
  playlistBytes: number;
  playlistMiB: number;
  catalogBytes: number;
  catalogMiB: number;
  chunkBytes: number;
  chunkDelayMs: number;
  playlistDurationMs: number;
  readyMs: number;
  channels: number;
  samples: number;
  baselineHeapMiB: number;
  peakHeapMiB: number;
  peakHeapDeltaMiB: number;
  retainedHeapMiB: number;
  retainedHeapDeltaMiB: number;
}

interface RendererMetrics<Rss = number | null> {
  baselineRendererProcesses: number;
  peakRendererProcesses: number;
  baselineRssMiB: Rss;
  peakRssMiB: Rss;
  peakRssDeltaMiB: Rss;
  retainedRssMiB: Rss;
  retainedRssDeltaMiB: Rss;
  rendererHighWaterMiB?: number | null;
}

export type LargePlaylistMemoryBenchmark = PlaylistMetrics & RendererMetrics<number>;

export interface LargePlaylistIo<Sample, Renderer> {
  prepare?(): Promise<unknown>;
  evaluate<Arg, Result>(fn: (arg: Arg) => Result | Promise<Result>, arg?: Arg): Promise<Result>;
  reload(phase: 'control' | 'playlist'): Promise<unknown>;
  delay(milliseconds: number): Promise<void>;
  collectGarbage(): Promise<unknown>;
  sampleMemory(phase: 'baseline' | 'loading' | 'retained'): Promise<Sample>;
  startProcessSampling?(intervalMs: number): Promise<() => Promise<void>>;
  rendererMetrics(samples: Sample[]): Renderer;
}

export async function measureLargePlaylistMemory(
  options: LargePlaylistBenchmarkOptions,
  io: LargePlaylistBenchmarkIo,
): Promise<LargePlaylistMemoryBenchmark> {
  return runLargePlaylistBenchmark(options, desktopPlaylistDriver(io));
}

export async function runLargePlaylistBenchmark<Sample extends { heapUsedBytes: number }, Renderer extends RendererMetrics>(
  options: LargePlaylistBenchmarkOptions,
  io: LargePlaylistIo<Sample, Renderer>,
): Promise<PlaylistMetrics & Renderer> {
  if (options.liveEntries > options.totalEntries) {
    throw new Error('Large playlist Live count cannot exceed total entries');
  }
  const server = await startLargePlaylistBenchmarkServer(options);
  try {
    if (io.prepare) await io.prepare();
    await io.evaluate(installLargePlaylistSource, {
      id: 'benchmark-control',
      name: 'Control',
      url: `${server.origin}/tiny.m3u`,
      source: 'url',
    });
    const load = async (phase: 'control' | 'playlist', expected: number) => {
      await io.reload(phase);
      await io.evaluate(waitForLargePlaylistChannelCount, { expected, timeoutMs: options.timeoutMs });
    };
    const settledSample = async (phase: 'baseline' | 'retained') => {
      await io.delay(1500);
      await io.collectGarbage();
      return io.sampleMemory(phase);
    };
    await load('control', 1);
    const baseline = await settledSample('baseline');

    await io.evaluate(installLargePlaylistSource, {
      id: options.accountId,
      name: 'Large Playlist',
      url: server.origin,
      source: 'xtream',
      xtream: {
        username: 'u',
        password: 'p',
        liveOutput: 'ts',
        ...(options.liveCategories ? { liveCategories: options.liveCategories } : {}),
      },
    });

    const samples: Sample[] = [baseline];
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        await io.delay(options.sampleIntervalMs);
        const sample = await io.sampleMemory('loading').catch(() => null);
        if (sample) samples.push(sample);
      }
    })();
    let readyMs;
    let stopProcessSampling;
    try {
      if (io.startProcessSampling) stopProcessSampling = await io.startProcessSampling(options.sampleIntervalMs);
      const started = performance.now();
      await load('playlist', options.expectedChannels ?? options.liveEntries);
      readyMs = performance.now() - started;
      samples.push(await settledSample('retained'));
    } finally {
      sampling = false;
      try {
        await sampler;
      } finally {
        if (stopProcessSampling) await stopProcessSampling();
      }
    }

    const renderer = io.rendererMetrics(samples);
    const retained = samples[samples.length - 1];
    const peakHeapBytes = Math.max(...samples.map(sample => sample.heapUsedBytes));
    return {
      totalEntries: options.totalEntries,
      liveEntries: options.liveEntries,
      keptCategories: options.liveCategories?.ids.length ?? LARGE_PLAYLIST_CATEGORIES,
      playlistBytes: options.playlistBytes,
      playlistMiB: bytesToMiB(options.playlistBytes),
      catalogBytes: server.stats.catalogBytes,
      catalogMiB: bytesToMiB(server.stats.catalogBytes),
      chunkBytes: options.chunkBytes,
      chunkDelayMs: options.chunkDelayMs,
      playlistDurationMs: roundHundredths(server.stats.playlistDurationMs),
      readyMs: roundHundredths(readyMs),
      channels: await io.evaluate(readLargePlaylistChannelCount),
      samples: samples.length,
      ...renderer,
      baselineHeapMiB: bytesToMiB(baseline.heapUsedBytes),
      peakHeapMiB: bytesToMiB(peakHeapBytes),
      peakHeapDeltaMiB: bytesToMiB(peakHeapBytes - baseline.heapUsedBytes),
      retainedHeapMiB: bytesToMiB(retained.heapUsedBytes),
      retainedHeapDeltaMiB: bytesToMiB(retained.heapUsedBytes - baseline.heapUsedBytes),
    };
  } finally {
    await server.close();
  }
}
