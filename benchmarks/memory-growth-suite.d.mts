import type { InteractiveFixtureOptions, InteractiveProbeRaw, InteractiveServer } from './interactive-suite.mjs';

export function memoryGrowthCases(): Array<InteractiveFixtureOptions & { label: string; programmeTotal: number }>;
export function selectedGrowthCases(selection: string): ReturnType<typeof memoryGrowthCases>;

export interface SearchHeapSample {
  atMs: number;
  endMs: number;
  pending: string[];
  pageBytes: number;
  workerBytes: number;
  pageBackingBytes?: number;
  workerBackingBytes?: number | null;
}

export function searchHeapTimeline(samples: SearchHeapSample[], raw: InteractiveProbeRaw): unknown;
export function growthPeaks(samples: SearchHeapSample[]): {
  sampleCount: number;
  missingSamples: number;
  backingPeakMiB: number;
  combinedPeakMiB: number;
};

interface HeapUsage {
  usedSize: number;
  backingStorageSize: number | null;
}

export function growthHeap(samples: SearchHeapSample[], page: HeapUsage, worker: HeapUsage): ReturnType<typeof growthPeaks> & {
  pageBackingRetainedMiB: number;
  workerBackingRetainedMiB: number;
  combinedRetainedMiB: number;
};

export function readGrowthStorage(): Promise<{ originBytes?: number; cache: Record<string, number> }>;

export function runMemoryGrowth(selection: string, options: {
  cpuRate: number;
  measure(server: InteractiveServer, label: string): Promise<{
    raw: InteractiveProbeRaw;
    userAgent: string;
    growth: ReturnType<typeof growthHeap> | null;
    storage: Awaited<ReturnType<typeof readGrowthStorage>> | null;
  }>;
  writeReport(name: string, report: { results: unknown[]; failures: unknown[] }): Promise<void>;
}): Promise<void>;
