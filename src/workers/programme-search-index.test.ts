import { setFlagsFromString } from 'v8';
import { runInNewContext } from 'vm';
import { describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../config';
import * as scoring from '../utils/channel-search';
import * as unicode from '../utils/unicode-text';
import {
  foldSearchText,
  preparedHaveScript,
  prepareSearchDocuments,
  rankPreparedTopK,
  type PreparedSearchItem,
} from '../utils/channel-search';
import { GuideProgrammes, PostedProgrammes, type FieldRanking } from './programme-search-index';
import type { CachedRecord, SearchCacheReader } from './search-cache-reader';
import { SearchWorkerIndex } from './search-index';
import { buildSourceIndex, type SourceIndex } from './search-source-index';
import type { SearchCachedProgrammes } from './tasks';

type Programme = { title: string; category: string; description: string };

function guideIndex(url: string, programmes: Record<string, Programme[]>): SourceIndex {
  return buildSourceIndex(
    { store: 'epg-cache', key: url, timestamp: 1 },
    { url, timestamp: 1, data: { programmes } },
  );
}

function request(
  guides: Array<Record<string, Programme[]>>,
  runs: Array<{ channel: number; record: number; id: string }>,
  samples: SearchCachedProgrammes['samples'] = { indices: [], documents: [] },
): SearchCachedProgrammes {
  return {
    records: guides.map((_guide, at) => ({ store: 'epg-cache', key: `http://host/${String(at)}`, timestamp: 1 })),
    runChannels: new Uint32Array(runs.map(run => run.channel)),
    runRecords: new Uint32Array(runs.map(run => run.record)),
    runIds: runs.map(run => run.id),
    runCounts: new Uint32Array(runs.map(run => guides[run.record][run.id].length)),
    samples,
  };
}

describe('GuideProgrammes', () => {
  const fuzzy = { limit: 3, fuzzyFill: 200, strict: false, multilingual: false, byScript: false };

  function sharedGuide(count: number) {
    const rows = (title: string) => Array.from({ length: count }, () => ({ title, category: '', description: '' }));
    const guide = { e1: rows('Alpha'), e2: rows('Bravo') };
    const runs = ['e1', 'e2', 'e1'].map((id, channel) => ({ id, channel, record: 0 }));
    const channels = [['ch1', ''], ['ch2', ''], ['ch3', '']];
    return GuideProgrammes.from([guideIndex('http://host/0', guide)], request([guide], runs),
      channels, prepareSearchDocuments(channels, 'folded'));
  }

  it('only tokenizes visible blocks and reuses them when the mask changes', () => {
    const list = sharedGuide(2);
    const scan = vi.spyOn(unicode, 'forEachLetterNumberToken');
    try {
      expect(list.visible(new Uint8Array([1, 0, 1])).rank('bravx', fuzzy)).toEqual([2, 3]);
      expect(scan.mock.calls.map(call => call[0])).toEqual(['bravobravo']);
      expect(list.rank('alphx', fuzzy)).toEqual([0, 1, 4]);
      expect(list.rank('bravx', fuzzy)).toEqual([2, 3]);
      expect(scan.mock.calls.map(call => call[0])).toEqual(['bravobravo', 'alphaalpha']);
    } finally {
      scan.mockRestore();
    }
  });

  it('checks only the requested channel for a filtered Ask candidate', () => {
    const list = sharedGuide(100);
    const score = vi.spyOn(scoring, 'directScore');
    try {
      const matches = list.matcher('ch3', 2);
      expect(matches(204)).toBe(true);
      expect(matches(205)).toBe(true);
      expect(score.mock.calls.map(call => call[0].values)).toEqual([['ch3']]);
      const title = list.matcher('alpha', 2);
      expect(title(204)).toBe(true);
      expect(title(104)).toBe(false);
      expect(list.matcher('lpha', 1)(204)).toBe(false);
    } finally {
      score.mockRestore();
    }
  });

  it('bounds temporary scoring buffers without dropping late terms or changing tie order', () => {
    const list = sharedGuide(5000);
    list.rank('alphx', fuzzy);
    const query = 'alphx '.repeat(99);
    // Count allocations during ranking, before GC can reclaim the scratch space.
    let bytes = 0;
    for (const type of [Int8Array, Int32Array]) {
      vi.stubGlobal(type.name, new Proxy(type, {
        construct(target, args) {
          const buffer: Int8Array | Int32Array = Reflect.construct(target, args);
          bytes += buffer.byteLength;
          return buffer;
        },
      }));
    }
    try {
      expect(list.rank('alphx', fuzzy)).toEqual([0, 1, 2]);
      const short = bytes;
      bytes = 0;
      expect(list.rank(query + 'ch3', fuzzy)).toEqual([10000, 10001, 10002]);
      expect(bytes - short).toBeLessThanOrEqual(CONFIG.SEARCH.FUZZY_SCORE_BYTES + 100);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(list.rank(query + 'missing', fuzzy)).toEqual([]);
  });

  const WORDS = [
    'alpha', 'bravo', 'shorka', 'shork', 'sports', 'sport', 'football', 'futbol', 'kino', 'news', 'abce', 'abcd',
    'hd', '24', 'current', 'affairs', 'spotr', 'шорка', 'спорт', 'футбол', 'новости', 'Їжак', 'abcд', '体育',
    'Fußball', 'fútbol', 'x-1', 'a.b', 'a', 'ZORBEL', '-', '.',
  ];
  const QUERIES = [
    'shorka', 'sport', 'football', 'news', 'current affairs', 'find me sport', 'abcд', 'abce', 'шорка', 'спорт',
    'Їжак', 'spotr', 'bcde', '体育', 'a', '24', 'x', 'zorbel', 'alhpa', 'lpha', 'bravo hd', 'alpha news', ' ', '-',
    '.', '- alpha',
  ];
  let seed = 4321;
  const random = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 0x100000000;
  };
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
  const field = (): string => {
    if (random() < 0.2) return '';
    const words: string[] = [];
    for (let count = 1 + Math.floor(random() * 4); count > 0; count--) words.push(pick(WORDS));
    // A field may start with punctuation, which a query of punctuation alone hits.
    return (random() < 0.15 ? pick(['-', '- ', '. ']) : '') + words.join(random() < 0.8 ? ' ' : '');
  };

  // Guides several channels share, some guide channels with no playlist
  // channel, some with no programmes, and the documents they stand for.
  function setup(): { list: GuideProgrammes; documents: string[][]; channels: string[][]; runs: Array<{ channel: number }> } {
    const guides = Array.from({ length: 1 + Math.floor(random() * 2) }, () => {
      const guide: Record<string, Programme[]> = {};
      for (let id = 0; id < 4; id++) {
        guide[`e${String(id)}`] = Array.from({ length: Math.floor(random() * 5) }, () => (
          { title: field(), category: field(), description: field() }
        ));
      }
      return guide;
    });
    const channels = Array.from({ length: Math.floor(random() * 8) }, () => [field(), field(), field()].map(foldSearchText));
    const runs = channels.map((_channel, channel) => ({
      channel, record: Math.floor(random() * guides.length), id: `e${String(Math.floor(random() * 3))}`,
    })).filter(() => random() < 0.9);
    const documents: string[][] = [];
    for (const { channel, record, id } of runs) {
      for (const { title, category, description } of guides[record][id]) {
        documents.push([title, category, description].map(foldSearchText).concat(channels[channel].slice(0, 2)));
      }
    }
    const list = GuideProgrammes.from(
      guides.map((guide, at) => guideIndex(`http://host/${String(at)}`, guide)),
      request(guides, runs, { indices: documents.map((_document, at) => at), documents }),
      channels, prepareSearchDocuments(channels, 'folded'),
    );
    return {
      list, documents, channels,
      runs: runs.flatMap(({ channel, record, id }) => guides[record][id].map(() => ({ channel }))),
    };
  }

  function compare(
    list: ReturnType<GuideProgrammes['visible']>, items: PreparedSearchItem<number>[], label: string,
  ): void {
    expect(list.length, label).toBe(items.length);
    for (const script of ['latin', 'cyrillic', 'ukrainian'] as const) {
      expect(list.hasScript(script), `${label} ${script}`).toBe(preparedHaveScript(items, script));
    }
    for (let run = 0; run < 8; run++) {
      const query = pick(QUERIES);
      const options: FieldRanking = {
        limit: pick([1, 3, 10, 100]), fuzzyFill: pick([0, 1, 5, 200]),
        multilingual: random() < 0.5, strict: random() < 0.3, byScript: random() < 0.5,
      };
      const { limit, fuzzyFill, multilingual, strict, byScript } = options;
      const context = `${label} ${JSON.stringify({ query, ...options })}`;
      expect(list.rank(query, options), context)
        .toEqual(rankPreparedTopK(items, query, limit, fuzzyFill, multilingual, strict, byScript).items);
      const matches = list.matcher(query, items.length);
      expect(items.map(item => item.item).filter(matches).sort((a, b) => a - b), context)
        .toEqual(rankPreparedTopK(items, query, items.length, 0, false, true).items.sort((a, b) => a - b));
    }
  }

  it('ranks exactly as a document per channel and programme does, with and without hidden channels', () => {
    for (let round = 0; round < 400; round++) {
      const { list, documents, channels, runs } = setup();
      const items = prepareSearchDocuments(documents, 'folded');
      compare(list, items, `round ${String(round)}`);
      const mask = Uint8Array.from(channels, () => (random() < 0.4 ? 1 : 0));
      compare(list.visible(mask), items.filter(item => !mask[runs[item.item].channel]), `masked round ${String(round)}`);
    }
  });

  it('rejects samples and runs that differ from the guide', () => {
    const guide = { e1: [{ title: 'Alpha', category: 'News', description: '' }] };
    const indexes = [guideIndex('http://host/0', guide)];
    const runs = [{ channel: 0, record: 0, id: 'e1' }];
    const channels = [['ch1', 'group', '']];
    const samples = (title: string, at = 0) => ({ indices: [at], documents: [[title, 'News', '', 'ch1', 'group']] });
    const prepared = prepareSearchDocuments(channels, 'folded');
    const build = (request: SearchCachedProgrammes) => () => GuideProgrammes.from(indexes, request, channels, prepared);
    expect(build(request([guide], runs, samples('Alpha')))).not.toThrow();
    expect(build(request([guide], runs, samples('Bravo')))).toThrow('sample_mismatch');
    expect(build(request([guide], runs, samples('Alpha', 1)))).toThrow('sample_mismatch');
    expect(build({ ...request([guide], runs), runCounts: new Uint32Array([2]) })).toThrow('record_changed');
    expect(build({ ...request([guide], runs), runIds: ['e2'] })).toThrow('record_changed');
    expect(build({ ...request([guide], runs), runChannels: new Uint32Array([1]) })).toThrow('runs_invalid');
  });

  it('matches no programme for a keyword of punctuation alone, as ranking does', () => {
    const guide = { e1: [{ title: '- alpha', category: '', description: '' }] };
    const channels = [['ch1', '', '']];
    const guided = GuideProgrammes.from(
      [guideIndex('http://host/0', guide)], request([guide], [{ channel: 0, record: 0, id: 'e1' }]),
      channels, prepareSearchDocuments(channels, 'folded'),
    );
    const posted = new PostedProgrammes(prepareSearchDocuments([['- alpha', '', '', 'ch1', '']], 'folded'));
    for (const list of [guided, posted]) {
      expect(list.matcher('-', 1)(0)).toBe(false);
      expect(list.matcher('alpha', 1)(0)).toBe(true);
    }
  });
});

describe('SearchWorkerIndex memory', () => {
  it('reuses channel tokens without including original names in programme matches', async () => {
    const guide = { e1: [{ title: 'Alpha', category: '', description: '' }] };
    const channels = [
      { name: 'Bravo', group: 'Group', id: 'e1' },
      { name: 'Charlie', group: '', id: 'e1' },
    ];
    const reader: SearchCacheReader = {
      read: ref => Promise.resolve(ref.store === 'playlist-cache'
        ? { key: ref.key, timestamp: 1, data: { channels } }
        : ref.store === 'epg-cache' ? { url: ref.key, timestamp: 1, data: { programmes: guide } } : null),
      count: () => Promise.resolve(0),
      write: () => Promise.resolve(),
    };
    const index = new SearchWorkerIndex(reader);
    const session = { owner: 'search' as const, sessionId: 1 };
    const runs = [1, 0].map(channel => ({ channel, record: 0, id: 'e1' }));
    const result = await index.index({
      ...session, reset: true,
      cachedChannels: {
        record: { store: 'playlist-cache', key: 'combined', timestamp: 1 },
        length: 2, selection: new Uint32Array([0, 1]), overrideIndices: [1],
        overrides: [['Delta', '', 'Charlie']], samples: { indices: [], documents: [] },
      },
      cachedProgrammes: request([guide], runs),
    });
    expect(result.unresolved).toBeUndefined();
    const worker = index['sessions'].get(session.owner)!;
    const list = worker['programmes'] as GuideProgrammes;
    const entries = list['data'].channels;
    expect(entries[1]).toBe(worker['channels'][0]);
    expect(entries[0].fieldTokens).toBe(worker['channels'][1].fieldTokens);
    const search = (query: string) => index.query({ ...session, query, limit: 3, includeCatalog: false });
    expect(await search('charlie')).toMatchObject({ channels: { indices: [1] }, programmes: { indices: [] } });
    expect((await search('charlie alpha'))?.programmes.indices).toEqual([]);
    expect((await search('delta alpha'))?.programmes.indices).toEqual([0]);
    expect((await search('group alpha'))?.programmes.indices).toEqual([1]);
    await index.release(session);
  });

  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  // Typed arrays keep their contents outside the heap.
  const usedMB = (): number => {
    gc();
    const { heapUsed, arrayBuffers } = process.memoryUsage();
    return (heapUsed + arrayBuffers) / 1024 / 1024;
  };

  // `ids` guide channels of `count` programmes each; playlist channel i airs guide channel `airs[i]`.
  async function measure(ids: number, count: number, airs: number[], query: string) {
    const channels = airs.map((id, at) => ({ id: `e${String(id)}`, name: `ch${String(at)}`, group: 'Alpha', url: `http://host/${String(at)}` }));
    const guide: Record<string, Programme[]> = {};
    for (let id = 0; id < ids; id++) {
      guide[`e${String(id)}`] = Array.from({ length: count }, (_, at) => ({
        title: `Bravo ${String(at)}`, category: 'News', description: 'one two three four five six seven eight nine ten',
      }));
    }
    const records = new Map<string, CachedRecord>([
      ['combined', { key: 'combined', timestamp: 1, data: { channels } }],
      ['http://host/0', { url: 'http://host/0', timestamp: 1, data: { programmes: guide } }],
    ]);
    const reader: SearchCacheReader = {
      read: ref => Promise.resolve(records.get(ref.key) ?? null),
      count: () => Promise.resolve(0),
      write: () => Promise.resolve(),
    };
    const runs = airs.map((id, channel) => ({ channel, record: 0, id: `e${String(id)}` }));
    const index = new SearchWorkerIndex(reader);
    const session = { owner: 'search' as const, sessionId: 1 };
    const before = usedMB();
    const response = await index.index({
      ...session,
      reset: true,
      cachedChannels: {
        record: { store: 'playlist-cache', key: 'combined', timestamp: 1 },
        length: channels.length,
        selection: Uint32Array.from(channels, (_channel, at) => at),
        overrideIndices: [],
        overrides: [],
        samples: { indices: [], documents: [] },
      },
      cachedProgrammes: request([guide], runs),
    });
    expect(response.unresolved).toBeUndefined();
    const built = usedMB() - before;
    const answer = await index.query({ ...session, query, limit: 3, includeCatalog: false });
    const queried = usedMB() - before;
    return { index, session, before, built, queried, found: answer?.programmes.indices };
  }

  it('holds a guide many channels share once, not per channel', async () => {
    // 300,000 entries: a document each took over 200 MB.
    const { index, session, built, queried, found } = await measure(1, 200, Array.from({ length: 1500 }, () => 0), 'bravx 7');
    await index.release(session);
    expect(found).toEqual([7, 207, 407]);
    expect(built).toBeLessThan(10);
    expect(queried).toBeLessThan(10);
  });

  it('reads only the guide channels the playlist airs', async () => {
    // A typo search over all 100,000 programmes would locate a million words.
    const { index, session, before, built, queried, found } = await measure(500, 200, [7], 'bravx 7');
    await index.release(session);
    const released = usedMB() - before;
    expect(found).toEqual([7, 70, 71]);
    expect(built - released).toBeLessThan(0.5);
    expect(queried - built).toBeLessThan(0.5);
  });

  it('lets the words a search located go with the session, not with the guide', async () => {
    // 20,000 programmes of 12 words: about 2 MB of word offsets.
    const { index, session, found } = await measure(1, 20000, [0], 'bravx 7');
    expect(found).toEqual([7, 70, 71]);
    // Process-wide arrayBuffers accounting can lag GC. Track the actual backing stores.
    const buffers = (() => {
      const programmes = index['sessions'].get(session.owner)!['programmes'] as GuideProgrammes;
      const { starts, lengths, ends } = programmes['data'].blocks['tokens'][0];
      expect(starts.byteLength + lengths.byteLength + ends.byteLength).toBeGreaterThan(1024 * 1024);
      return [starts, lengths, ends].map(array => new WeakRef(array.buffer));
    })();
    expect(await index.release(session)).toMatchObject({ accepted: true });
    // A collection can leave a buffer alive, and deref() pins it until the next turn.
    for (let attempt = 0; attempt < 3; attempt++) {
      await new Promise(resolve => setImmediate(resolve));
      gc();
      if (buffers.every(buffer => buffer.deref() === undefined)) break;
    }
    for (const buffer of buffers) expect(buffer.deref()).toBeUndefined();
    expect(await index.query({ ...session, query: 'bravx 7', limit: 3, includeCatalog: false })).toBeNull();
  });
});

it('keeps paged guide ranking across cache restore, reversed runs and fuzzy queries', async () => {
  const { XmltvBlocks } = await import('../parsers/xmltv-blocks');
  const { parseSourceIndex, sourceIndexRecord } = await import('./search-source-index');
  const sink = new XmltvBlocks();
  const guide: Record<string, Programme[]> = {};
  const runs = [];
  for (let i = 0; i < 1600; i++) {
    const id = 'c' + String(i);
    const p = {
      title: 'Item ' + String(i), category: 'A', icon: '',
      description: 'example '.repeat(40) + (i === 1599 ? 'needle' : ''),
      start: new Date(1000), stop: new Date(2000),
    };
    guide[id] = [p];
    sink.programme(id, p);
    runs.push({ channel: 0, record: 0, id });
  }
  const data = sink.finish({ channels: {}, programmes: {}, tzOffsetMinutes: null });
  const selection = request([guide], runs.reverse());
  const ref = selection.records[0];
  const raw = sourceIndexRecord(buildSourceIndex(ref, { data, timestamp: 1 }));
  expect((raw.text as string).length).toBeLessThan(65536);
  const index = parseSourceIndex(ref, raw)!;
  const docs = [['ch1', 'group']];
  const make = (source: SourceIndex) =>
    GuideProgrammes.from([source], selection, docs, prepareSearchDocuments(docs, 'folded'));
  const paged = make(index);
  const plain = make(guideIndex(ref.key, guide));
  for (const query of ['needle', 'needlz', 'item 1243', 'ch1', 'item 0']) {
    const ranking = { limit: 3, fuzzyFill: 200, strict: false, multilingual: false, byScript: false };
    expect(paged.rank(query, ranking)).toEqual(plain.rank(query, ranking));
  }
});
