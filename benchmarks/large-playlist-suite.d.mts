import type { CDPSession, Page } from '@playwright/test';

export const LARGE_PLAYLIST_CATEGORIES: number;

export interface LargePlaylistCategoryFilter {
  mode: 'include' | 'exclude';
  ids: string[];
}

export function largePlaylistCategoryFilter(): LargePlaylistCategoryFilter;

export function largePlaylistFilteredChannels(
  liveEntries: number,
  filter: LargePlaylistCategoryFilter,
): number;

export interface LargePlaylistBenchmarkOptions {
  totalEntries: number;
  liveEntries: number;
  playlistBytes: number;
  sampleIntervalMs: number;
  chunkBytes: number;
  chunkDelayMs: number;
  accountId: string;
  expectedChannels?: number;
  liveCategories?: LargePlaylistCategoryFilter;
  timeoutMs: number;
  deviceIp?: string;
  advertisedHost?: string;
  port?: number;
}

export interface LargePlaylistBenchmarkIo {
  page: Page;
  browserCdp: CDPSession;
  pageCdp: CDPSession;
  collectGarbage: () => Promise<unknown>;
  delay: (milliseconds: number) => Promise<void>;
}

export interface LargePlaylistMemoryBenchmark {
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
  baselineRendererProcesses: number;
  peakRendererProcesses: number;
  baselineRssMiB: number;
  peakRssMiB: number;
  peakRssDeltaMiB: number;
  retainedRssMiB: number;
  retainedRssDeltaMiB: number;
  baselineHeapMiB: number;
  peakHeapMiB: number;
  peakHeapDeltaMiB: number;
  retainedHeapMiB: number;
  retainedHeapDeltaMiB: number;
}

export function measureLargePlaylistMemory(
  options: LargePlaylistBenchmarkOptions,
  io: LargePlaylistBenchmarkIo,
): Promise<LargePlaylistMemoryBenchmark>;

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

export function runLargePlaylistRefreshBenchmark(
  options: LargePlaylistRefreshBenchmarkOptions,
  io: LargePlaylistRefreshIo,
): Promise<LargePlaylistRefreshMemoryBenchmark>;

export function measureLargePlaylistRefreshMemory(
  options: LargePlaylistRefreshBenchmarkOptions,
  io: LargePlaylistBenchmarkIo,
): Promise<LargePlaylistRefreshMemoryBenchmark>;

export const REFRESH_SETTLE_MS: number;

export function summarizeRefreshRounds(
  options: Pick<LargePlaylistBenchmarkOptions, 'totalEntries' | 'liveEntries' | 'playlistBytes'>,
  loaded: RefreshMemorySample,
  rounds: RefreshMemorySample[],
  peakHeapBytes: number,
  peakRssBytes: number | null,
): LargePlaylistRefreshMemoryBenchmark;

export const LARGE_PLAYLIST_REFRESH_ACCOUNT_ID: string;
export function liveCategorySnapshotKey(accountId: string): string;
export function assertRefreshRounds(rounds: number): number;
export function largePlaylistRefreshRounds(): number;

export interface RefreshEvents {
  // playlist.* log lines, in order.
  events: string[];
  // Each long timer armed, with the number of events logged before it.
  arms: { delay: number; events: number }[];
}

export interface RefreshProgress {
  loaded: boolean;
  rearmed: boolean;
  cached: boolean;
}

export function refreshProgress(
  state: RefreshEvents,
  target: { from: number; channels: number; round: number; intervalMs: number | null },
): RefreshProgress;

export function installRefreshIntervals(intervals: { playlistHours: number; guideHours: number }): void;
export function refreshTimerShimSource(): string;
export function fireRefreshTimers(maxDelayMs: number): number;
export function readRefreshEvents(): RefreshEvents;
export function assertRefreshCompleted(event: string, channels: number, round: number): void;

export function startLargePlaylistBenchmarkServer(
  options: LargePlaylistBenchmarkOptions,
): Promise<{
  origin: string;
  stats: {
    catalogBytes: number;
    playlistDurationMs: number;
  };
  close: () => Promise<void>;
}>;

export function installLargePlaylistSource(playlist: unknown): void;

export function waitForLargePlaylistChannelCount(options: {
  expected: number;
  timeoutMs: number;
}): Promise<void>;

export function readLargePlaylistChannelCount(): number;
