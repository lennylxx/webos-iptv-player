import { CACHE_FORMAT, PACKED_EPG_FORMAT, PLAYLIST_CACHE_KEY } from '../../src/services/idb-schema.ts';

export const FIXTURE_FORMATS: { playlistKey: string; epgFormat: string; catalogFormat: number } = {
  playlistKey: PLAYLIST_CACHE_KEY,
  epgFormat: PACKED_EPG_FORMAT,
  catalogFormat: CACHE_FORMAT.catalog,
};

export type BenchmarkFixtureOptions = typeof FIXTURE_FORMATS & {
  scale: number;
  accountId: string;
  epgUrl: string;
  backupKey: string;
  /** Install again over a run's state, keeping the first install's backup. */
  keepBackup?: boolean;
  profilePlaylist?: { id: string; url: string };
  /** `channel-state` records to back up, which cleanup restores or removes. */
  channelStateKeys?: string[];
};

export interface BenchmarkRunOptions {
  keySamples: number;
  querySamples: number;
}

export interface RawParserBenchmarkOptions {
  scale: number;
}

export interface ColdLoadFixtureOptions {
  accountId: string;
  url: string;
}

export interface BenchmarkSuites {
  channelList: {
    rendered: number;
  };
  interactions: Record<string, unknown>;
  search: {
    xtream: Record<string, unknown>;
    m3u?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

export interface StartupSettle {
  settledMs: number;
  maxLongTaskMs: number | null;
  longTaskTotalMs: number | null;
}

export interface StartupHoverBenchmark {
  hoverFrameMs: number;
  focusedSynchronously: boolean;
  focusedAtFrame: boolean;
}

export interface DerivedIndexBenchmark {
  durationMs: number;
  samplesMs: number[];
  channels: number;
  groups: number;
}

export interface DerivedIndexBenchmarkIo {
  evaluate<A, R>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  collectGarbage: () => Promise<unknown>;
}

export interface XMLTVPipelineBenchmark {
  retention: { maxProgrammes: number; pastWeight: number; holdForCache: boolean };
  droppedBudget: number;
  durationMs: number;
  maxFrameGapMs: number;
  memoryScope: string;
  transientParseHeapIncluded: boolean;
  workerTerminatedAfterIdle?: boolean;
  compressedBytes: number;
  uncompressedBytes: number;
  channels: number;
  catalogChannels: number;
  programmes: number;
  programmesSeen: number;
  samples: number;
  startMemoryMiB: number;
  peakMemoryMiB: number;
  averageMemoryMiB: number;
  peakMemoryDeltaMiB: number;
  averageMemoryDeltaMiB: number;
  peakV8HeapMiB: number;
  peakEmbedderHeapMiB: number;
  peakBackingStorageMiB: number;
  rssSamples?: number;
  startRssMiB?: number;
  peakRssMiB?: number;
  averageRssMiB?: number;
  peakRssDeltaMiB?: number;
  rendererHighWaterMiB?: number;
}

export interface XMLTVPipelineBenchmarkOptions {
  url: string;
  compressedBytes: number;
  uncompressedBytes: number;
  channelIds: string[];
  channelNames: string[];
}

export interface XMLTVPipelineBenchmarkIo extends DerivedIndexBenchmarkIo {
  memoryUsed: () => Promise<{
    usedSize: number;
    embedderHeapUsedSize?: number;
    backingStorageSize?: number;
  }>;
  delay: (milliseconds: number) => Promise<void>;
  startProcessMemorySampling?: () => Promise<
    () => Promise<Record<string, number> | null>
  >;
}

export interface XMLTVCatalogPass {
  durationMs: number;
  channels: number;
  catalogChannels: number;
  programmes: number;
  programmesSeen: number;
  retainedBytes: number;
}

export interface XMLTVCatalogBenchmark {
  bytes: number;
  sourceChannels: number;
  keptChannels: number;
  unfiltered: XMLTVCatalogPass;
  filtered: XMLTVCatalogPass;
  speedup: number;
  retainedHeapReductionPct: number;
}

export interface XMLTVCatalogBenchmarkIo {
  evaluate<A, R>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  collectGarbage: () => Promise<unknown>;
  heapUsed: () => Promise<number>;
}

export interface MixedScriptSearchFixture {
  channels: number;
  programmes: number;
  guideTitle: string;
  expected: { shorka: number[]; football: number[] };
}

export interface KeyDistribution {
  p50: number;
  p95: number;
  max: number;
  mean: number;
  frame: { p50: number; p95: number; max: number; mean: number };
  framesOver50Ms: number;
}

export interface GuideTimelineBenchmark {
  openMs: number;
  firstFrameMs: number;
  maxLongTaskMs: number | null;
  openedOn: string;
  channels: number;
  rendered: number;
  shownRows: number;
  cells: number;
  nodes: number;
  rows: { inPage: KeyDistribution; scrollDown: KeyDistribution; scrollUp: KeyDistribution };
  programmes: { inPage: KeyDistribution; pageRight: KeyDistribution; pageLeft: KeyDistribution };
  channelDown: KeyDistribution;
  channelUp: KeyDistribution;
  now: KeyDistribution;
}

export interface ParentalBenchmarkOptions {
  keySamples: number;
  parentalSource?: 'live' | 'vod';
}
