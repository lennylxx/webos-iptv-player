import { expect, it, vi } from 'vitest';
import type { Channel } from '../../types';
import { SearchWorkerIndex } from '../../workers/search-index';
import { PageProgrammes } from './page-programmes';
import { CONFIG } from '../../config';

const { build, expand } = vi.hoisted(() => ({
  build: vi.fn<(id: string) => void>(),
  expand: vi.fn<(id: string, index: number) => void>(),
}));

const origin = vi.hoisted(() => ({}));

vi.mock('../epg-service', () => ({
  EpgService: {
    compactSchedule(id: string) {
      build(id);
      return {
        origin, id: id.split(':')[0], length: 130,
        fields: (i: number) => ['Alpha', '', i === 129 && id === 'c999' ? 'needle' : ''],
        programme(i: number) {
          expand(id, i);
          return { title: 'Alpha', category: '', description: 'needle', start: new Date(0), stop: new Date(1), icon: '' };
        },
      };
    },
  },
}));

it('ranks 650000 channel-program pairs while expanding only the five matching rows', async () => {
  const channels = Array.from({ length: 5000 }, (_, i) => ({
    id: 'c' + String(i % 1000), name: 'Item ' + String(i), group: 'A', url: 'http://host/' + String(i),
    logo: '', extras: null, playlistIds: ['p1'], catchup: '', catchupSource: '', catchupDays: 0,
  } satisfies Channel));
  const page = new PageProgrammes(channels);
  channels.forEach((channel, i) => page.add(channel.id, i));
  expect(build).toHaveBeenCalledTimes(1000);
  expect(page.unique).toBe(130000);
  expect(page.length).toBe(650000);
  const worker = new SearchWorkerIndex();
  const request = { owner: 'search' as const, sessionId: 1 };
  await worker.index({
    ...request, reset: true,
    chunk: { source: 'channels', start: 0, total: channels.length, documents: channels.map(c => [c.name, c.group]) },
  });
  const size = CONFIG.SEARCH.INDEX_CHUNK_SIZE;
  for (let start = 0; start < page.unique; start += size) {
    const documents = Array.from({ length: Math.min(size, page.unique - start) }, (_, i) => page.uniqueDocument(start + i));
    const result = await worker.index({
      ...request,
      chunk: { source: 'programmes', start, total: page.unique, documents, guide: start === 0 ? page.mapping() : undefined },
    });
    expect(result.accepted).toBe(true);
  }
  const response = await worker.query({ ...request, query: 'needle', limit: 5, includeCatalog: false });
  expect(expand).not.toHaveBeenCalled();
  const hits = page.results(response!.programmes.indices);
  expect(hits.map(hit => hit.channelIndex)).toEqual([999, 1999, 2999, 3999, 4999]);
  expect(expand).toHaveBeenCalledTimes(5);
  expect(expand).toHaveBeenCalledWith('c999', 129);
});

it('shares text across shifted aliases but materializes each hit with its own time shift', () => {
  const page = new PageProgrammes();
  page.add('c1:shift1', 0);
  page.add('c1:shift2', 1);
  expect(page.unique).toBe(130);
  expect(page.length).toBe(260);
  expand.mockClear();
  page.results([3, 133]);
  expect(expand.mock.calls).toEqual([['c1:shift1', 3], ['c1:shift2', 3]]);
});
