import { afterEach, expect, it, vi } from 'vitest';
import { CONFIG } from '../../src/config.ts';
import { fetchAndParseXMLTVInWorker } from '../../src/parsers/xmltv-loader.ts';
import { releaseHeldValue } from '../../src/workers/held-values.ts';
import type { XMLTVWorkerChunk, XMLTVWorkerRequest } from '../../src/workers/tasks.ts';
import { loadXMLTV } from './xmltv.ts';

// Run both sides of the worker boundary in process, including the packed guide transfer.
const release = vi.fn(releaseHeldValue);
vi.mock('../../src/workers/app-worker-client', () => ({
  appWorkerGeneration: () => 1,
  retainAppWorker: () => () => {},
  runAppWorkerTask: async (task: string, request: XMLTVWorkerRequest, emit: (chunk: XMLTVWorkerChunk) => void) => {
    if (task === 'xmltv.load') return fetchAndParseXMLTVInWorker(request, emit);
    if (task === 'cache.release-held') return release(request.token!);
    throw new Error(`Unexpected task: ${task}`);
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  release.mockClear();
});

const past = '<programme channel="ch1" start="20240601100000 +0000" stop="20240601110000 +0000"><title>Past</title></programme>';
function run(entries: string) {
  vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2024, 5, 1, 12));
  vi.stubGlobal('fetch', async () => new Response(`<tv>${entries}</tv>`));
  return loadXMLTV('http://host/guide', { channelIds: ['ch1'], retainChannelCatalog: true });
}

it('releases the worker cache copy without losing the decoded guide', async () => {
  const result = await run(past);
  expect(release).toHaveBeenCalledOnce();
  expect(result.retained.programmes.ch1[0].title).toBe('Past');
});

it('caps matched programs and favors a later airing over a nearer past one', async () => {
  const limit = CONFIG.EPG.MAX_RETAINED_PROGRAMMES;
  const next = '<programme channel="ch1" start="20240601133000 +0000" stop="20240601140000 +0000"><title>Next</title></programme>';
  const result = await run(past.repeat(limit) + next);
  expect(result.programmesSeen).toBe(limit + 1);
  expect(result.programmes).toBe(limit);
  expect(result.droppedBudget).toBe(1);
  expect(result.retained.programmes.ch1[limit - 1].title).toBe('Next');
  expect(release).not.toHaveBeenCalled();
}, 30000);
