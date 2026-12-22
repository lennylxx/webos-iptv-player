import { afterEach, expect, it, vi } from 'vitest';
import { waitForHeapProbe, waitForProbe } from './interactive.ts';
import { measureCategoryPages } from './catalog.ts';
import { generateInteractiveFixture, type InteractiveServer } from '../fixtures/interactive.ts';

vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));
afterEach(() => vi.unstubAllGlobals());

function pageProbe() {
  const probe = { done: false, pendingTasks: new Map<string, number>() };
  vi.stubGlobal('window', { __interactiveProbe: probe });
  vi.stubGlobal('document', { getElementById: () => null });
  return probe;
}

it.each([true, false])('samples simultaneous heaps with backing storage required=%s', async backing => {
  const probe = pageProbe();
  const pages = [10, 3, 100];
  const workers = [1, 14, 2];
  const { heap, samples } = await waitForHeapProbe({
    evaluate: async fn => fn(),
    pageHeap: async () => ({ usedSize: pages.shift()!, backingStorageSize: 0 }),
    async workerHeap() {
      probe.done = workers.length === 2;
      return { usedSize: workers.shift()!, backingStorageSize: workers.length ? 0 : null };
    },
    backing, timeline: backing,
  }, { settle: 'none' });
  expect(heap).toEqual({ peak: backing ? 10 : 100, workerPeak: 14, totalPeak: backing ? 17 : 102 });
  if (backing) expect(samples[2]).toMatchObject({ pageBytes: 100, workerBackingBytes: null });
  else expect(samples).toEqual([]);
});

it('waits for pending work and delayed renewal messages without a second idle window', async () => {
  const probe = pageProbe();
  probe.done = true;
  probe.pendingTasks.set('pending', 1);
  let polls = 0;
  await waitForProbe(async fn => fn(), {
    settle: 'pending',
    async sample() {
      if (++polls > 3) throw new Error('Unexpected extra poll');
      probe.pendingTasks.clear();
    },
    quiet: vi.fn<() => boolean>().mockReturnValueOnce(false).mockReturnValue(true),
  });
  expect(polls).toBe(3);
});

it('measures grid jumps relative to the warm Live heap and rejects an extra category request', async () => {
  const server: InteractiveServer = {
    origin: 'http://host',
    fixture: generateInteractiveFixture('http://host', {
      liveEntries: 1, movies: 2, series: 1, categories: 1, m3uChannels: 1, epgProgrammes: 2,
    }).summary,
    stats: { requests: 1, bytes: 0, byRoute: { 'get_vod_streams&category_id': 1 }, timeline: {} },
    close: async () => {}, changeGuideTitle() {}, setNetwork() {},
  };
  const measure = () => {
    const readings = [10, 18, 12, 15, 17];
    return measureCategoryPages(server, {
      retained: async () => readings.shift()! * 1048576,
      open: async () => {}, live: async () => {}, jump: async () => {},
    });
  };
  await expect(measure()).resolves.toEqual({ coldMiB: 8, warmMiB: 3, jumpMiB: 5 });
  server.stats.byRoute['get_vod_streams&category_id']++;
  await expect(measure()).rejects.toThrow(/category requests/);
});
