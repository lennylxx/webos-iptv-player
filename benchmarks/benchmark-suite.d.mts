export const FIXTURE_FORMATS: {
  playlistKey: string;
  epgFormat: string;
  catalogFormat: number;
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
  interactions: Record<string, any>;
  search: {
    xtream: Record<string, any>;
    m3u?: Record<string, any>;
  };
  [key: string]: unknown;
}

export function measureFixtureSetup(
  options: BenchmarkFixtureOptions,
  io: {
    installParserBundle(): Promise<void>;
    evaluate(fn: typeof installBenchmarkFixture, options: BenchmarkFixtureOptions): Promise<unknown>;
  },
): Promise<number>;

export function installBenchmarkFixture(
  options: BenchmarkFixtureOptions,
): Promise<{ channels: number }>;

export function rebuildBenchmarkDatabase(): Promise<void>;

export function buildM3UFixture(scale: number): string;

export function installColdLoadFixture(
  options: ColdLoadFixtureOptions,
): { playlists: number };

export function waitForPlaylistLoaded(options?: { timeoutMs?: number }): Promise<void>;

export interface StartupSettle {
  settledMs: number;
  maxLongTaskMs: number | null;
  longTaskTotalMs: number | null;
}

export function waitForStartupSettled(
  options?: { quietMs?: number; timeoutMs?: number },
): Promise<StartupSettle>;

export interface StartupHoverBenchmark {
  hoverFrameMs: number;
  focusedSynchronously: boolean;
  focusedAtFrame: boolean;
}

export function measureStartupHoverBenchmark(): Promise<StartupHoverBenchmark>;

export function assertStartupHoverBenchmark(report: StartupHoverBenchmark): void;

export function preparePointerBenchmark(): Promise<{ x: number; y: number }>;

export function inspectPointerBenchmark(): Promise<Record<string, any>>;

export function assertPointerBenchmark(
  report: Record<string, any>,
  scale: number,
): void;

export function cleanupBenchmarkFixture(
  options: Pick<BenchmarkFixtureOptions, 'accountId' | 'epgUrl' | 'backupKey' | 'playlistKey'>,
): Promise<{ restored: boolean }>;

export function runBenchmarkSuites(
  options: BenchmarkRunOptions,
): Promise<BenchmarkSuites>;

export function runRawParserBenchmarks(
  options: RawParserBenchmarkOptions,
): {
  m3u: { durationMs: number; bytes: number; channels: number; groups: number };
  derivedIndexes?: DerivedIndexBenchmark;
  xmltv: { durationMs: number; bytes: number; channels: number; programmes: number };
  xmltvCatalog?: XMLTVCatalogBenchmark;
  xmltvPipeline?: XMLTVPipelineBenchmark;
};

export interface DerivedIndexBenchmark {
  durationMs: number;
  samplesMs: number[];
  channels: number;
  groups: number;
}

export interface DerivedIndexBenchmarkIo {
  evaluate: (fn: unknown, arg?: unknown) => Promise<any>;
  collectGarbage: () => Promise<unknown>;
}

export function measureDerivedIndexBenchmark(
  options: RawParserBenchmarkOptions,
  io: DerivedIndexBenchmarkIo,
): Promise<DerivedIndexBenchmark>;

export interface XMLTVPipelineBenchmark {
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

export interface XMLTVPipelineBenchmarkIo {
  evaluate: (fn: unknown, arg?: unknown) => Promise<any>;
  collectGarbage: () => Promise<unknown>;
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

export function buildXMLTVPipelineFixture(scale: number): {
  text: string;
  channelIds: string[];
  channelNames: string[];
};

export function measureXMLTVPipelineBenchmark(
  options: XMLTVPipelineBenchmarkOptions,
  io: XMLTVPipelineBenchmarkIo,
): Promise<XMLTVPipelineBenchmark>;

export function measureHostedXMLTVPipelineBenchmark(
  options: {
    scale: number;
    deviceIp: string;
    appId: string;
    chunkBytes?: number;
    chunkDelayMs?: number;
    advertisedHost?: string;
    port?: number;
  },
  io: XMLTVPipelineBenchmarkIo,
): Promise<XMLTVPipelineBenchmark>;

export function startTvRendererRssSampler(
  appId: string,
  intervalMs?: number,
): Promise<() => Promise<{
  rssSamples: number;
  startRssMiB: number;
  peakRssMiB: number;
  averageRssMiB: number;
  peakRssDeltaMiB: number;
  rendererHighWaterMiB: number;
} | null>>;

export function releaseXMLTVPipelineBenchmark(): void;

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
  evaluate: (fn: unknown, arg?: unknown) => Promise<never>;
  collectGarbage: () => Promise<unknown>;
  heapUsed: () => Promise<number>;
}

export function assertXMLTVCatalogBenchmark(catalog: XMLTVCatalogBenchmark): void;

export function measureXMLTVCatalogBenchmark(
  scale: number,
  io: XMLTVCatalogBenchmarkIo,
): Promise<XMLTVCatalogBenchmark>;

export function runViewReopenCycle(): Promise<{ nodes: number }>;

export function installUniqueGroupFixture(
  options: { scale: number; playlistKey: string },
): Promise<{ channels: number; groups: number }>;

export function installM3USearchFixture(options: { playlistKey: string }): Promise<{ playlists: number }>;

export function runM3USearchBenchmark(
  options: { querySamples: number },
): Promise<Record<string, any>>;

export interface BenchmarkAssertOptions {
  /** Warn instead of failing on the known TV-only deviations. */
  tvQuirks?: boolean;
}

export function assertM3USearchBenchmark(
  report: Record<string, any>,
  options?: BenchmarkAssertOptions,
): void;

export interface MixedScriptSearchFixture {
  channels: number;
  programmes: number;
  guideTitle: string;
  expected: { shorka: number[]; football: number[] };
}

export function installMixedScriptSearchFixture(options: {
  epgUrl: string;
  playlistKey: string;
  epgFormat: string;
  now?: number;
}): Promise<MixedScriptSearchFixture>;

export function installSettledWorkerProbe(): void;

export function rebuildBenchmarkCacheAccounting(): Promise<{ bytes: number; entries: number }>;

export function runSettledSearchBenchmark(options: {
  querySamples: number;
  catalogs: boolean;
  channels: number;
  programmes: number;
  guideTitle: string;
  expected: MixedScriptSearchFixture['expected'];
}): Promise<Record<string, any>>;

export function assertSettledSearchBenchmark(
  label: string,
  report: Record<string, any>,
  fixture: MixedScriptSearchFixture,
): void;

export function runGroupBenchmark(
  options: { keySamples: number },
): Promise<Record<string, any>>;

export function installGuideTimelineFixture(
  options: { epgUrl: string; playlistKey: string },
): Promise<{ original: unknown; channels: number; programmes: number }>;

export function restoreGuideTimelineFixture(original: unknown): Promise<void>;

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
  maxLongTaskMs: number;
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

export function runGuideTimelineBenchmark(
  options: { keySamples: number },
): Promise<GuideTimelineBenchmark>;

export function assertGuideTimelineBenchmark(report: GuideTimelineBenchmark, scale: number): void;

export function summarizeRetainedMemory(
  beforeBytes: number,
  cycleBytes: number[],
): {
  cycles: number;
  beforeMiB: number;
  samplesMiB: number[];
  growthMiB: number;
};

export function assertRetainedMemory(report: {
  samplesMiB: number[];
  growthMiB: number;
}): void;

export function assertGroupBenchmarkScale(
  report: Record<string, any>,
  scale: number,
): void;

export function assertBenchmarkScale(
  report: BenchmarkSuites,
  scale: number,
  options?: BenchmarkAssertOptions,
): void;

export function assertColdLoadBenchmark(
  report: { readyMs: number; rendered: number; channels: number },
  scale: number,
): void;

export interface ParentalBenchmarkOptions {
  keySamples: number;
}

export function runParentalBenchmark(
  options: ParentalBenchmarkOptions,
): Promise<Record<string, any>>;

export function assertParentalBenchmark(report: Record<string, any>, scale: number): void;

export function clearParentalConfig(): Promise<void>;

export function openParentalControls(options: { pin: string }): Promise<void>;
