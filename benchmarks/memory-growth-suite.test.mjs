import { describe, expect, it, vi } from 'vitest';
import { generateInteractiveFixture } from './interactive-suite.mjs';
import { growthHeap, growthPeaks, memoryGrowthCases, runMemoryGrowth, searchHeapTimeline } from './memory-growth-suite.mjs';

describe('memory growth fixtures', () => {
  it('rejects CPU profiling before measuring or publishing a growth sample', async () => {
    vi.stubEnv('BENCHMARK_INTERACTIVE_PROFILE_DIR', 'profiles');
    const measure = vi.fn();
    const writeReport = vi.fn();
    try {
      await expect(runMemoryGrowth('combined-xs', { cpuRate: 1, measure, writeReport }))
        .rejects.toThrow(/BENCHMARK_INTERACTIVE_PROFILE_DIR/);
      expect(measure).not.toHaveBeenCalled();
      expect(writeReport).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rejects the whole selection before starting a valid case if another label is unknown', async () => {
    let started = false;
    await expect(runMemoryGrowth('combined-xs,unknown', {
      measure: () => { started = true; },
    })).rejects.toThrow('Unknown growth case: unknown');
    expect(started).toBe(false);
  });

  it('changes only the selected source and generates the requested guide total', () => {
    const cases = memoryGrowthCases();
    const base = cases.find(point => point.label === 'combined-xs');
    const movies = cases.find(point => point.label === 'movies-s');
    const first = generateInteractiveFixture('http://host', base);
    const more = generateInteractiveFixture('http://host', movies);
    expect(first.xtreamPlaylist.equals(more.xtreamPlaylist)).toBe(true);
    expect(first.summary.vodMiB).toBeLessThan(more.summary.vodMiB);
    expect(first.summary.seriesMiB).toBe(more.summary.seriesMiB);
    const sparse = generateInteractiveFixture('http://host', {
      ...base, liveEntries: 5, epgProgrammes: 1, programmeTotal: 2,
    }).epg.toString();
    expect(sparse.match(/<channel id=/g)).toHaveLength(5);
    expect(sparse.match(/<programme start=/g)).toHaveLength(2);
  });
});

describe('searchHeapTimeline', () => {
  const growth = (atMs, heap, backing) => ({
    atMs, endMs: atMs + 1, pending: [], pageBytes: heap * 1048576, workerBytes: 0,
    pageBackingBytes: 0, workerBackingBytes: backing === null ? null : backing * 1048576,
  });
  it('ranks growth samples by combined bytes and excludes incomplete samples', () => {
    const samples = [growth(1, 90, 5), growth(3, 70, 45), growth(5, 130, null)];
    const { peaks, timeline } = searchHeapTimeline(samples, { marks: {}, events: {} });
    expect(peaks).toEqual([expect.objectContaining({ atMs: 3, combinedMiB: 115 })]);
    expect(timeline[2].missing).toBe(true);
  });
  it('tolerates an isolated missing sample but rejects unreliable growth curves', () => {
    const complete = growth(1, 70, 45);
    const missing = growth(3, 80, null);
    expect(growthPeaks([complete, missing, growth(5, 100, 10)])).toMatchObject({
      combinedPeakMiB: 115, backingPeakMiB: 45, missingSamples: 1, sampleCount: 3,
    });
    expect(() => growthPeaks([missing])).toThrow(/missing/i);
    expect(() => growthPeaks([complete, missing, missing])).toThrow(/missing/i);
  });
  it('counts both retained backing stores and requires a complete final measurement', () => {
    const samples = [growth(1, 70, 45)];
    const page = { usedSize: 4 * 1048576, backingStorageSize: 1048576 };
    const worker = { usedSize: 6 * 1048576, backingStorageSize: 2 * 1048576 };
    expect(growthHeap(samples, page, worker)).toMatchObject({
      pageBackingRetainedMiB: 1, workerBackingRetainedMiB: 2, combinedRetainedMiB: 13,
    });
    expect(() => growthHeap(samples, page, { ...worker, backingStorageSize: null })).toThrow(/missing retained/i);
  });
  it('keeps simultaneous heaps and pending work at each sampled stage peak', () => {
    const sample = (atMs, page, worker, ...pending) => ({
      atMs, endMs: atMs + 2, pageBytes: page * 1048576, workerBytes: worker * 1048576, pending,
    });
    const { peaks, timeline } = searchHeapTimeline([
      sample(5, 12, 0),
      sample(10, 10, 25, 'search.index', 'search.persist'),
      sample(12, 20, 8),
      sample(30, 11, 6, 'search.query'),
    ], {
      marks: { searchClickAt: 10, firstCandidate: 19, allResults: 25 },
      events: { 'playlist.load.completed': { first: 7 }, 'search.worker.index.ready': { first: 28 } },
    });
    expect(timeline).toHaveLength(4);
    expect(timeline[0]).toMatchObject({ atMs: 5, endMs: 7, stage: 'launch', endStage: 'playlist.load.completed' });
    expect(peaks.map(point => point.stage)).toEqual(['launch', 'searchClickAt', 'search.worker.index.ready']);
    expect(peaks[1]).toEqual({
      atMs: 10, endMs: 12, stage: 'searchClickAt', endStage: 'searchClickAt', pending: ['search.index', 'search.persist'],
      pageMiB: 10, workerMiB: 25, totalMiB: 35,
    });
  });
});
