import { type LargePlaylistBenchmarkOptions, startLargePlaylistBenchmarkServer } from '../fixtures/large-playlist.ts';
import { refreshTimerShimSource, installRefreshIntervals, readRefreshEvents, fireRefreshTimers, waitForRefreshIdle, type RefreshTarget } from '../probes/playlist-refresh.ts';
import { installLargePlaylistSource, waitForLargePlaylistChannelCount } from '../probes/large-playlist.ts';
import { errorMessage } from '../driver/app-teardown.ts';
import { bytesToMiB } from '../shared/helpers.ts';


export interface LargePlaylistRefreshBenchmarkOptions extends LargePlaylistBenchmarkOptions {
  refreshRounds: number;
}

export interface LargePlaylistRefreshMemoryBenchmark {
  totalEntries: number;
  liveEntries: number;
  playlistBytes: number;
  rounds: number;
  loadedHeapMiB: number;
  loadedRssMiB: number | null;
  roundHeapMiB: number[];
  roundRssMiB: (number | null)[];
  firstRefreshHeapDeltaMiB: number;
  heapGrowthMiB: number;
  rssGrowthMiB: number | null;
  peakHeapMiB: number;
  peakRssMiB: number | null;
  rendererHighWaterMiB?: number | null;
}

export interface RefreshMemorySample {
  heapUsedBytes: number;
  rssBytes: number | null;
}

export interface LargePlaylistRefreshIo {
  // `timeoutMs`, when given, bounds how long the page may take to answer.
  evaluate: <Arg, Result>(
    fn: (arg: Arg) => Result | Promise<Result>,
    arg?: Arg,
    timeoutMs?: number,
  ) => Promise<Result>;
  delay: (milliseconds: number) => Promise<void>;
  // Resolves to the script's remover.
  addPreloadScript: (source: string) => Promise<() => Promise<unknown>>;
  reload: () => Promise<unknown>;
  collectGarbage: () => Promise<unknown>;
  sampleMemory: () => Promise<RefreshMemorySample>;
  samplePeak: () => Promise<RefreshMemorySample>;
  startProcessSampling?: () => Promise<
    () => Promise<{ peakRssMiB: number; rendererHighWaterMiB: number | null } | null>
  >;
}

export interface RefreshEvents {
  // playlist.* log lines, in order.
  events: string[];
  // Each playlist timer armed, with the number of events logged before it.
  arms: { delay: number; events: number }[];
}

export interface RefreshProgress {
  loaded: boolean;
  rearmed: boolean;
  cached: boolean;
}

export const LARGE_PLAYLIST_REFRESH_ACCOUNT_ID = 'benchmark-large-playlist-refresh';
// The refresher's re-arm at exactly this interval marks the refresh,
// its guide tail and views included, as done.
const REFRESH_INTERVAL_HOURS = 6;
const GUIDE_REFRESH_INTERVAL_HOURS = 24;
const REFRESH_INTERVAL_MS = REFRESH_INTERVAL_HOURS * 3_600_000;
// Keep the full settle window unless the cache write's Search prewarm,
// persistence and idle Worker exit can all be accounted for.
export const REFRESH_SETTLE_MS = 3000;
const REFRESH_POLL_MS = 250;
// How long the page may take to answer a channel-count wait beyond its own
// timeout.
const PAGE_ANSWER_MARGIN_MS = 30_000;

// The record the app keeps of an Xtream account's Live categories, which
// the TV fixture backs up for each benchmark account.
export function liveCategorySnapshotKey(accountId: string): string {
  return `live-categories:${accountId}`;
}

// Growth counts from the first refresh on, so two rounds is the least that
// measures it.
export function assertRefreshRounds(rounds: number): number {
  if (!Number.isInteger(rounds) || rounds < 2) {
    throw new Error('BENCHMARK_LARGE_PLAYLIST_REFRESH_ROUNDS must be an integer of at least 2');
  }
  return rounds;
}

export function largePlaylistRefreshRounds() {
  return assertRefreshRounds(Number(process.env.BENCHMARK_LARGE_PLAYLIST_REFRESH_ROUNDS ?? '4'));
}

export function refreshOptions(playlist: LargePlaylistBenchmarkOptions): LargePlaylistRefreshBenchmarkOptions {
  return {
    ...playlist, accountId: LARGE_PLAYLIST_REFRESH_ACCOUNT_ID,
    sampleIntervalMs: 250, refreshRounds: largePlaylistRefreshRounds(),
  };
}

// Loads the large playlist once, then fires the app's own automatic refresh
// round after round through the timer shim below and samples memory after
// each one, so a refresh that keeps the list it replaced shows as heap
// growth. The desktop and the TV each supply `io` (see
// LargePlaylistRefreshIo); `samplePeak` runs while a refresh is in flight,
// so it must be cheap.
export async function runLargePlaylistRefreshBenchmark(
  options: LargePlaylistRefreshBenchmarkOptions,
  io: LargePlaylistRefreshIo,
): Promise<LargePlaylistRefreshMemoryBenchmark> {
  assertRefreshRounds(options.refreshRounds);
  const expected = options.expectedChannels ?? options.liveEntries;
  const server = await startLargePlaylistBenchmarkServer(options);
  let removePreload = null;
  let stopProcessSampling = null;
  let failure: unknown;
  try {
    removePreload = await io.addPreloadScript(refreshTimerShimSource());
    await io.evaluate(installLargePlaylistSource, {
      id: options.accountId,
      name: 'Large Playlist',
      url: server.origin,
      source: 'xtream',
      xtream: { username: 'u', password: 'p', liveOutput: 'ts' },
    });
    await io.evaluate(installRefreshIntervals, {
      playlistHours: REFRESH_INTERVAL_HOURS,
      guideHours: GUIDE_REFRESH_INTERVAL_HOURS,
    });
    await io.reload();
    await io.evaluate(waitForLargePlaylistChannelCount, {
      expected,
      timeoutMs: options.timeoutMs,
    }, options.timeoutMs + PAGE_ANSWER_MARGIN_MS);
    await waitForRefreshProgress(io, options, { from: 0, channels: expected, round: 0, intervalMs: null });
    await io.collectGarbage();
    const loaded = await io.sampleMemory();

    if (io.startProcessSampling) stopProcessSampling = await io.startProcessSampling();
    let peakHeapBytes = loaded.heapUsedBytes;
    let peakRssBytes = loaded.rssBytes;
    const notePeak = (sample: RefreshMemorySample) => {
      peakHeapBytes = Math.max(peakHeapBytes, sample.heapUsedBytes);
      if (sample.rssBytes !== null) peakRssBytes = Math.max(peakRssBytes ?? 0, sample.rssBytes);
    };
    const rounds = [];
    for (let round = 1; round <= options.refreshRounds; round++) {
      const from = (await io.evaluate(readRefreshEvents)).events.length;
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          await io.delay(options.sampleIntervalMs);
          const sample = await io.samplePeak().catch(() => null);
          if (sample) notePeak(sample);
        }
      })();
      try {
        if (!await io.evaluate(fireRefreshTimers, REFRESH_INTERVAL_MS)) {
          throw new Error(`Automatic refresh ${String(round)} had no timer to fire`);
        }
        await waitForRefreshProgress(io, options, {
          from,
          channels: expected,
          round,
          intervalMs: REFRESH_INTERVAL_MS,
        });
      } finally {
        sampling = false;
        await sampler;
      }
      await io.collectGarbage();
      const sample = await io.sampleMemory();
      notePeak(sample);
      rounds.push(sample);
    }
    if (!stopProcessSampling) {
      return summarizeRefreshRounds(options, loaded, rounds, peakHeapBytes, peakRssBytes);
    }
    const processMemory = await stopProcessSampling();
    stopProcessSampling = null;
    if (processMemory) notePeak({ heapUsedBytes: 0, rssBytes: processMemory.peakRssMiB * 1_048_576 });
    return {
      ...summarizeRefreshRounds(options, loaded, rounds, peakHeapBytes, peakRssBytes),
      rendererHighWaterMiB: processMemory?.rendererHighWaterMiB ?? null,
    };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      if (stopProcessSampling) await stopProcessSampling().catch(() => null);
      // A failed removal goes with the run's own error rather than replacing it.
      if (removePreload) {
        await removePreload().catch((error) => {
          if (!failure) throw error;
          (failure as Error).message += ` (removing the timer shim also failed: ${errorMessage(error)})`;
        });
      }
    } finally {
      await server.close();
    }
  }
}

async function waitForRefreshProgress(io: LargePlaylistRefreshIo, options: LargePlaylistBenchmarkOptions, target: RefreshTarget) {
  const started = Date.now();
  for (;;) {
    const progress = refreshProgress(await io.evaluate(readRefreshEvents), target);
    if (progress.loaded && progress.rearmed && progress.cached) {
      await io.evaluate(waitForRefreshIdle, { from: target.from, timeoutMs: REFRESH_SETTLE_MS }, REFRESH_SETTLE_MS + PAGE_ANSWER_MARGIN_MS);
      return;
    }
    if (Date.now() - started > options.timeoutMs) {
      const what = target.round ? `Automatic refresh ${String(target.round)}` : 'The first load';
      throw new Error(`${what} did not finish: ${JSON.stringify(progress)}`);
    }
    await io.delay(REFRESH_POLL_MS);
  }
}

// How far the load logged after event `from` has come: its whole network
// load, the refresher's re-arm at `intervalMs` after it (null skips that),
// and its playlist cache write. A failed load or cache write throws.
export function refreshProgress(
  { events, arms }: RefreshEvents, { from, channels, round, intervalMs }: RefreshTarget,
): RefreshProgress {
  const progress = { loaded: false, rearmed: intervalMs === null, cached: false };
  for (let index = from; index < events.length; index++) {
    const event = events[index];
    if (/event=playlist\.cache\.write\.(skipped|failed|cancelled)(\s|$)/.test(event)) {
      const what = round ? `refresh ${String(round)}` : 'the first load';
      throw new Error(`The playlist cache write after ${what} did not complete: ${event}`);
    }
    if (!progress.loaded) {
      if (!hasField(event, 'event=playlist.load.completed')) continue;
      assertRefreshCompleted(event, channels, round);
      progress.loaded = true;
      if (!progress.rearmed) {
        progress.rearmed = arms.some(arm => arm.delay === intervalMs && arm.events > index);
      }
    } else if (hasField(event, 'event=playlist.cache.write.completed')) {
      progress.cached = true;
    }
  }
  return progress;
}

function hasField(event: string, field: string) {
  return event.split(/\s+/).indexOf(field) >= 0;
}

// `heapGrowthMiB` counts from the first refresh on, past the state it builds
// lazily, so it shows a refresh that keeps one more list every round;
// `firstRefreshHeapDeltaMiB`, from the loaded state, shows one that keeps a
// single stale list, which leaves the rounds after it flat. A TV sample
// without an RSS reading leaves the RSS fields null.
export function summarizeRefreshRounds(
  options: Pick<LargePlaylistBenchmarkOptions, 'totalEntries' | 'liveEntries' | 'playlistBytes'>,
  loaded: RefreshMemorySample,
  rounds: RefreshMemorySample[],
  peakHeapBytes: number,
  peakRssBytes: number | null,
): LargePlaylistRefreshMemoryBenchmark {
  if (rounds.length < 2) throw new Error('The refresh benchmark needs at least two rounds');
  const first = rounds[0];
  const last = rounds[rounds.length - 1];
  const rss = (bytes: number | null) => (bytes === null ? null : bytesToMiB(bytes));
  return {
    totalEntries: options.totalEntries,
    liveEntries: options.liveEntries,
    playlistBytes: options.playlistBytes,
    rounds: rounds.length,
    loadedHeapMiB: bytesToMiB(loaded.heapUsedBytes),
    loadedRssMiB: rss(loaded.rssBytes),
    roundHeapMiB: rounds.map(round => bytesToMiB(round.heapUsedBytes)),
    roundRssMiB: rounds.map(round => rss(round.rssBytes)),
    firstRefreshHeapDeltaMiB: bytesToMiB(first.heapUsedBytes - loaded.heapUsedBytes),
    heapGrowthMiB: bytesToMiB(last.heapUsedBytes - first.heapUsedBytes),
    rssGrowthMiB: first.rssBytes === null || last.rssBytes === null
      ? null
      : bytesToMiB(last.rssBytes - first.rssBytes),
    peakHeapMiB: bytesToMiB(peakHeapBytes),
    peakRssMiB: rss(peakRssBytes),
  };
}

// Throws unless the load event is a whole network load.
export function assertRefreshCompleted(event: string, channels: number, round: number): void {
  const fields = new Set(event.split(/\s+/));
  if (!fields.has('source=network') || !fields.has('failed=0')
      || !fields.has(`channels=${String(channels)}`)) {
    const what = round ? `Automatic refresh ${String(round)}` : 'The first load';
    throw new Error(`${what} failed: ${event}`);
  }
}
