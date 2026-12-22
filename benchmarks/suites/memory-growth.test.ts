import { describe, expect, it, vi } from 'vitest';
import { parseXMLTVWithStats } from '../../src/parsers/xmltv-parser.ts';
import { indexGuideChannelName, matchGuideChannel } from '../../src/services/epg-channel-match.ts';
import { generateInteractiveFixture } from '../fixtures/interactive.ts';
import { footprintHeap, growthHeap, growthPeaks, searchHeapTimeline } from '../metrics/memory.ts';
import { memoryGrowthCases, selectedGrowthCases } from '../fixtures/profiles.ts';
import { assertLiveDelivery, firstCandidateTiming, growthMemory, runMemoryGrowth, type GrowthOptions } from './memory-growth.ts';
import { footprintMedian } from './footprint.ts';
import { startGrowthRss } from '../driver/memory.ts';
import { measureGuideSearch } from '../probes/guide-search.ts';

it('isolates guide token storage and temporary scores from the renderer samples', () => {
  const constructors = [Int8Array, Int32Array];
  const sample = measureGuideSearch(globalThis);
  expect([Int8Array, Int32Array]).toEqual(constructors);
  expect(sample.visibleTokenBytes).toBeGreaterThan(0);
  expect(sample.visibleTokenBytes).toBeLessThan(100000);
  expect(sample.longQueryScoreBytes).toBeGreaterThan(0);
  expect(sample.longQueryScoreBytes).toBeLessThan(1000000);
  expect(sample.ask1000Ms).toBeGreaterThan(0);
});

it('keeps the first search result DOM observation separate from the following frame', () => {
  const marks = { firstCandidateTypedAt: 100, firstCandidateDom: 141.2, firstCandidate: 158 };
  expect(firstCandidateTiming(marks)).toEqual({ domMs: 41.2, nextFrameMs: 16.8 });
  expect(firstCandidateTiming({ firstCandidateTypedAt: 100, firstCandidate: 158 })).toBeNull();
  expect(firstCandidateTiming({ ...marks, firstCandidateDom: 159 })).toBeNull();
});

it('rounds footprint samples only after adding backing storage to each heap', () => {
  const usage = (heap: number, backing: number) => ({
    usedSize: Math.round(heap * 1048576), backingStorageSize: Math.round(backing * 1048576),
  });
  const before = usage(102.64, 0.14);
  const after = usage(103.86, 0.16);
  expect(footprintHeap(before, after)).toEqual({
    pageHeapMiB: 102.64, workerHeapMiB: 103.86, pageMiB: 102.78, workerMiB: 104.02,
  });
});

it('keeps each available backing store separate from JS-only footprint measurements', () => {
  const page = { usedSize: 1048576, backingStorageSize: 1048576 };
  const worker = { usedSize: 2097152, backingStorageSize: null };
  const heap = footprintHeap(page, worker);
  expect(heap).toEqual({ pageHeapMiB: 1, workerHeapMiB: 2, pageMiB: 2, workerMiB: null });
  const samples = [32, 12, 24].map(retainedRssMiB => ({ ...heap, retainedRssMiB, indexedProgrammes: 1 }));
  expect(footprintMedian(samples, 'workerMiB')).toBeNull();
  expect(footprintMedian(samples, 'retainedRssMiB')).toBe(24);
  samples[0].workerMiB = 3;
  expect(() => footprintMedian(samples, 'workerMiB')).toThrow(/incomplete/i);
});

it('samples renderer RSS independently until GC and reads retained RSS separately', async () => {
  vi.useFakeTimers();
  try {
    const readings = [20, 45, 32, 25];
    const sample = vi.fn(async () => readings.shift() ?? null);
    const sampler = startGrowthRss(sample);
    await vi.advanceTimersByTimeAsync(205);
    await expect(sampler.retained()).resolves.toEqual({ peakRssMiB: 45, retainedRssMiB: 25, rssSamples: 3 });
    await vi.advanceTimersByTimeAsync(200);
    expect(sample).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});

describe('memory growth fixtures', () => {
  it.each([
    ['epg-shared', ['ch0', 'ch1', 'ch0', 'ch1', 'ch0']],
    ['epg-shared-heavy', ['ch0', 'ch1', 'ch0', 'ch1', 'ch0', 'ch1', 'ch0', 'ch1', 'ch0', 'ch1']],
    ['epg-sparse', ['ch0']],
  ] as const)('maps both playlist formats onto an independent guide for %s', (label, ids) => {
    const [point] = selectedGrowthCases(label);
    const fixture = generateInteractiveFixture('http://host', {
      ...point, liveEntries: ids.length, epgChannels: 2, epgProgrammes: 2, programmeTotal: 4,
      movies: 1, series: 1, categories: 1, exportMovies: 0, exportSeries: 0,
    });
    const streams: { epg_channel_id: string; name: string }[] = JSON.parse(fixture.liveStreams.toString());
    expect(streams.map(stream => stream.epg_channel_id)).toEqual(ids);
    expect(Array.from(fixture.xtreamPlaylist.toString().matchAll(/tvg-id="([^"]+)"/g), m => m[1])).toEqual(ids);
    const { data, stats } = parseXMLTVWithStats(fixture.epg.toString(), {
      channelIds: new Set(ids), channelNames: new Set(streams.map(stream => stream.name.toLowerCase())),
    });
    expect(stats.programmesKept).toBe(4);
    const names = new Map<string, string[]>();
    for (const id of Object.keys(data.channels).reverse()) indexGuideChannelName(names, data.channels[id].name, id);
    const matched = streams.map(stream => matchGuideChannel({
      id: stream.epg_channel_id, name: stream.name, playlistIds: ['p1'],
    }, undefined, {
      sources: () => [{ url: 'http://host/a', kind: 'xtream', playlistIds: ['p1'] }],
      hasChannel: id => !!data.channels[id],
      programmeKey: (_, id) => data.programmes[id]?.length ? id : null,
      idsByName: (_, name) => names.get(name),
    }));
    expect(matched).toEqual(ids);
  });

  it('rejects an object-only or incomplete Live run, missing exceptions, and missing timings', () => {
    const [mixed] = selectedGrowthCases('live-mixed');
    const delivery = { blocks: 390, compactRows: 179540, plainRows: 20460, exceptionRows: 19948, bufferBytes: 2992320 };
    const valid = { liveDelivery: delivery, liveVisibleMs: 100, playlistLoadedMs: 200 };
    assertLiveDelivery(mixed, valid);
    for (const liveDelivery of [undefined, { ...delivery, blocks: 0, compactRows: 0, plainRows: mixed.liveEntries },
      { ...delivery, plainRows: 0 }, { ...delivery, exceptionRows: 0 }, { ...delivery, bufferBytes: 0 }]) {
      expect(() => assertLiveDelivery(mixed, { ...valid, liveDelivery })).toThrow(/delivery/);
    }
    expect(() => assertLiveDelivery(mixed, { ...valid, liveVisibleMs: NaN })).toThrow(/timing/);
    expect(() => assertLiveDelivery(mixed, { ...valid, playlistLoadedMs: null })).toThrow(/timing/);
  });

  it('keeps the large Live workload but puts headers and wide names on distinct rows', () => {
    const [large, mixed] = selectedGrowthCases('live-xxl,live-mixed');
    expect(mixed).toEqual({ ...large, label: 'live-mixed', mixedLive: true });
    const text = generateInteractiveFixture('http://host', {
      ...mixed, liveEntries: 20, programmeTotal: 20, movies: 1, series: 1, exportMovies: 0, exportSeries: 0,
    }).xtreamPlaylist.toString();
    const rows = text.split('#EXTINF:').slice(1);
    const wide = rows.filter(row => /[^\x00-\x7f]/.test(row));
    expect(wide).toHaveLength(2);
    expect(rows.filter(row => row.includes('#EXTVLCOPT:'))).toHaveLength(2);
    expect(wide.every(row => !row.includes('#EXTVLCOPT:'))).toBe(true);
  });

  it('rejects CPU profiling before measuring or publishing a growth sample', async () => {
    vi.stubEnv('BENCHMARK_INTERACTIVE_PROFILE_DIR', 'profiles');
    const measure = vi.fn<GrowthOptions['measure']>();
    const writeReport = vi.fn<GrowthOptions['writeReport']>();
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
      cpuRate: 1,
      measure: async () => { started = true; throw new Error('Unexpected measurement'); },
      writeReport: vi.fn<GrowthOptions['writeReport']>(),
    })).rejects.toThrow('Unknown growth case: unknown');
    expect(started).toBe(false);
  });

  it('changes only the selected source and generates the requested guide total', () => {
    const cases = memoryGrowthCases();
    const base = cases.find(point => point.label === 'combined-xs')!;
    const movies = cases.find(point => point.label === 'movies-s')!;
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
  const growth = (atMs: number, heap: number, backing: number | null) => ({
    atMs, endMs: atMs + 1, pending: [], pageBytes: heap * 1048576, workerBytes: 0,
    pageBackingBytes: 0, workerBackingBytes: backing === null ? null : backing * 1048576,
  });
  it('ranks growth samples by combined bytes and excludes incomplete samples', () => {
    const samples = [growth(1, 90, 5), growth(3, 70, 45), growth(5, 130, null)];
    const { peaks, timeline } = searchHeapTimeline(samples, { marks: {}, events: {} });
    expect(peaks).toEqual([expect.objectContaining({ atMs: 3, combinedMiB: 115 })]);
    expect(timeline[2]).toMatchObject({ missing: true });
  });
  it('tolerates an isolated missing sample but rejects unreliable growth curves', () => {
    const complete = growth(1, 70, 45);
    const missing = growth(3, 80, null);
    expect(growthPeaks([complete, missing, growth(5, 100, 10)])).toMatchObject({
      heapPeakMiB: 100, combinedPeakMiB: 115, backingPeakMiB: 45, missingSamples: 1, sampleCount: 3,
    });
    expect(() => growthPeaks([missing])).toThrow(/missing/i);
    expect(() => growthPeaks([complete, missing, missing])).toThrow(/missing/i);
  });
  it('does not infer worker backing support from a sample before worker launch', () => {
    const samples = [growth(1, 4, 0), { ...growth(3, 7, null), workerBytes: 3 * 1048576 }];
    const heap = growthHeap(samples, { usedSize: 1048576, backingStorageSize: 0 },
      { usedSize: 2097152, backingStorageSize: null });
    expect(growthMemory(heap, { peakRssMiB: 42, retainedRssMiB: null })).toMatchObject({
      heapPeakMiB: 10, heapRetainedMiB: 3, combinedPeakMiB: null, combinedRetainedMiB: null,
      peakRssMiB: 42, retainedRssMiB: null, unsupported: ['combinedPeakMiB', 'combinedRetainedMiB', 'retainedRssMiB'],
    });
  });
  it('keeps a JS timeline and declares absent backing and RSS instead of substituting heap values', () => {
    const samples = [{ ...growth(1, 4, null), pageBackingBytes: undefined, workerBytes: 2097152 }];
    const heap = growthHeap(samples, { usedSize: 1048576 }, { usedSize: 2097152 });
    expect(growthMemory(heap, { peakRssMiB: null, retainedRssMiB: null })).toMatchObject({
      heapPeakMiB: 6, heapRetainedMiB: 3, combinedPeakMiB: null, combinedRetainedMiB: null,
      unsupported: ['combinedPeakMiB', 'combinedRetainedMiB', 'peakRssMiB', 'retainedRssMiB'],
    });
    const { peaks } = searchHeapTimeline(samples, { marks: {}, events: {} });
    expect(peaks[0]).toMatchObject({ totalMiB: 6 });
    expect(peaks[0]).not.toHaveProperty('combinedMiB');
  });
  it('preserves simultaneous JS peaks even when the combined peak occurs in a different sample', () => {
    const samples = [growth(1, 4, 9), { ...growth(3, 7, null), workerBytes: 3 * 1048576 },
      { ...growth(5, 5, 0), workerBytes: 1048576 }];
    const heap = growthHeap(samples, { usedSize: 1048576, backingStorageSize: 0 },
      { usedSize: 2097152, backingStorageSize: 1048576 });
    expect(growthMemory(heap, { peakRssMiB: 42, retainedRssMiB: 25 })).toMatchObject({
      heapPeakMiB: 10, heapRetainedMiB: 3, combinedPeakMiB: 13, combinedRetainedMiB: 4, unsupported: [],
    });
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
    const sample = (atMs: number, page: number, worker: number, ...pending: string[]) => ({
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
