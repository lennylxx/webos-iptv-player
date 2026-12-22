import { beforeEach, expect, it, vi } from 'vitest';
import { footprintProfile } from '../fixtures/profiles.ts';
import { withFixtureServer } from '../fixtures/server.ts';
import { footprintScenes, runFootprint } from './footprint.ts';

vi.mock('../fixtures/server.ts', () => ({
  withFixtureServer: vi.fn(async (_options, work) => work({ origin: 'http://host' })),
}));
vi.mock('./interactive.ts', () => ({
  searchProbe: {}, checkedSearch() {},
  waitForProbe: async () => ({ programmes: 2, indexedProgrammes: 2, dropped: 0 }),
}));

beforeEach(() => vi.clearAllMocks());

const profile = { ...footprintProfile('1'), programmeTotal: 2 };
type Environment = Parameters<typeof runFootprint>[1];

function environment() {
  const allocations = vi.fn<Environment['allocations']>(async kind => kind === 'm3u' ? 10 : 20);
  const posterWidth = vi.fn(async () => 300);
  const observe = vi.fn(async () => ({
    count: () => 1, sampleHeap: async () => 0, stop: async () => [],
    sampleMemory: async () => ({ usedSize: 2097152, backingStorageSize: null }),
  }));
  const env: Environment = {
    allocations,
    withApp: async (_server, work) => work({
      posterWidth, observe, retainedRss: async () => null, async launch() {}, async click() {},
      async call() { throw Error('unexpected call'); }, async evaluate() { throw Error('unexpected evaluation'); },
      collect: async () => ({}), heap: async () => ({ usedSize: 1048576, totalSize: 1048576, backingStorageSize: 0, embedderHeapUsedSize: 0 }),
    }),
  };
  return { env, allocations, posterWidth, observe };
}

it('only opens the poster fixture for a poster-only run', async () => {
  const { env, allocations, observe } = environment();
  expect(await runFootprint(profile, env, footprintScenes('poster'))).toEqual({
    footprint: { profile, posterWidthPx: 300 }, samples: [],
  });
  expect(withFixtureServer).toHaveBeenCalledOnce();
  expect(allocations).not.toHaveBeenCalled();
  expect(observe).not.toHaveBeenCalled();
});

it('preflights XMLTV when it is the only parser and skips the heap and poster', async () => {
  const { env, allocations, posterWidth, observe } = environment();
  allocations.mockResolvedValueOnce(30).mockResolvedValueOnce(10);
  expect(await runFootprint(profile, env, footprintScenes('xmltv'))).toEqual({
    footprint: { profile, xmltvAllocatedMiB: 20 },
    samples: [30, 10, 20].map(xmltvAllocatedMiB => ({ xmltvAllocatedMiB })),
  });
  expect(allocations.mock.calls).toEqual([true, false, false].map(flag => ['xmltv', 'http://host', flag]));
  expect(observe).not.toHaveBeenCalled();
  expect(posterWidth).not.toHaveBeenCalled();
  expect(withFixtureServer).toHaveBeenCalledOnce();
});

it('combines selected heap and parser metrics without marking skipped metrics unsupported', async () => {
  const { env, allocations, posterWidth, observe } = environment();
  const heap = { indexedProgrammes: 2, pageHeapMiB: 1, workerHeapMiB: 2, pageMiB: 1, workerMiB: null, retainedRssMiB: null };
  const row = { ...heap, m3uAllocatedMiB: 10 };
  const metrics = { profile, ...row, unsupported: ['workerMiB', 'retainedRssMiB'] };
  expect(await runFootprint(profile, env, footprintScenes('m3u,heap'))).toEqual({
    footprint: metrics, samples: [row, row, row],
  });
  expect(observe).toHaveBeenCalledTimes(3);
  expect(allocations).toHaveBeenCalledTimes(3);
  expect(posterWidth).not.toHaveBeenCalled();
  const full = await runFootprint(profile, env);
  expect(full.footprint).toEqual({ ...metrics, xmltvAllocatedMiB: 20, posterWidthPx: 300 });
  expect(posterWidth).toHaveBeenCalledOnce();
});

it('rejects an invalid selected allocation instead of dropping it from the median', async () => {
  const { env, allocations } = environment();
  allocations.mockResolvedValueOnce(Infinity);
  await expect(runFootprint(profile, env, footprintScenes('m3u'))).rejects.toThrow(/allocations/);
});
