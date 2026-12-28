import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../config';
import { cachedChannelsRequest, ProgrammeRuns, sampleDocuments } from '../services/search/search-cache-source';
import type { Channel } from '../types';
import type { CachedRecord, SearchCacheKey, SearchCacheReader } from './search-cache-reader';
import { SearchCacheError } from './search-cache-reader';
import { SearchWorkerIndex } from './search-index';
import type {
  SearchCacheRecord,
  SearchCachedNames,
  SearchIndexRequest,
  SearchOwner,
  SearchQueryRequest,
  SearchReleaseRequest,
} from './tasks';
import { SEARCH_INDEX_FORMAT } from './search-source-index';

interface PostedSources {
  channels?: string[][];
  programmes?: string[][];
  movies?: string[];
  series?: string[];
}

// Posts each source as one chunk, the way the page posts a small source.
function post(
  index: SearchWorkerIndex,
  sessionId: number,
  sources: PostedSources,
  reset = true,
  owner: SearchOwner = 'search',
): boolean {
  let accepted = true;
  const take = (response: unknown): void => {
    if (!(response as { accepted?: boolean }).accepted) accepted = false;
  };
  if (reset) take(index.index({ owner, sessionId, reset: true }));
  for (const source of ['channels', 'programmes', 'movies', 'series'] as const) {
    const documents = sources[source];
    if (!documents) continue;
    const named = source === 'movies' || source === 'series';
    take(index.index({
      owner,
      sessionId,
      chunk: named
        ? { source, start: 0, total: documents.length, names: documents as string[] }
        : { source, start: 0, total: documents.length, documents: documents as string[][] },
    }));
  }
  return accepted;
}

class MemoryReader implements SearchCacheReader {
  reads = 0;
  failure: string | null = null;
  gate: Promise<void> | null = null;
  // Holds the reads of one record key.
  readonly gates = new Map<string, Promise<void>>();
  readonly log: string[] = [];
  readonly timeouts: number[] = [];
  // Simulates a read that takes this long (fake timers).
  delayMs = 0;

  constructor(readonly records: Map<string, CachedRecord>) {}

  async read(ref: SearchCacheKey, timeoutMs: number): Promise<CachedRecord | null> {
    this.reads++;
    this.log.push(`read:${ref.store === 'search-index-cache' ? 'index' : ref.key}`);
    this.timeouts.push(timeoutMs);
    if (this.gate) await this.gate;
    const gate = this.gates.get(ref.key);
    if (gate) await gate;
    if (this.delayMs) vi.advanceTimersByTime(this.delayMs);
    if (this.failure) throw new SearchCacheError(this.failure);
    return this.records.get(`${ref.store}|${ref.key}`) ?? null;
  }

  async count(ref: SearchCacheKey): Promise<number> {
    this.log.push(`count:${ref.store}`);
    if (this.failure) throw new SearchCacheError(this.failure);
    return this.records.has(`${ref.store}|${ref.key}`) ? 1 : 0;
  }

  async write(store: string, value: CachedRecord): Promise<void> {
    this.log.push(`write:${store}`);
    if (this.writeFailure) throw new SearchCacheError(this.writeFailure);
    this.records.set(`${store}|${String(value.key)}`, value);
  }

  writeFailure: string | null = null;
}

const PLAYLIST_REF = { store: 'playlist-cache', key: 'combined', timestamp: 10 } satisfies SearchCacheRecord;
const EPG_REF = { url: 'http://host/epg', timestamp: 20 };
const VOD_REF: SearchCacheRecord = { store: 'catalog-cache', key: 'a|vod_all', timestamp: 30 };

function channel(id: string, name: string, group: string): Channel {
  return { id, name, group, url: `http://host/${id}` } as Channel;
}

// Source playlist as the playlist-cache record stores it.
const sourceChannels = [
  channel('ch1', 'Alpha News', 'News'),
  channel('ch2', 'Bravo Sports', 'Sports'),
  channel('ch3', 'Charlie Movies', 'Movies'),
  channel('ch4', 'Alpha Kids', 'Kids'),
  channel('ch5', 'Bravo Alpha', 'News'),
];

const programmes: Record<string, Array<Record<string, string>>> = {
  e1: [
    { title: 'Alpha Report', category: 'News', description: 'Daily' },
    { title: 'Evening', category: 'News', description: 'Alpha recap' },
  ],
  e3: [{ title: 'Feature', category: 'Film', description: 'Bravo story' }],
};

const vod = [{ name: 'Alpha Movie' }, { name: 'Hidden Alpha' }, { name: 'Bravo Movie' }];

function reader(): MemoryReader {
  return new MemoryReader(new Map<string, CachedRecord>([
    ['playlist-cache|combined', { key: 'combined', timestamp: 10, data: { channels: sourceChannels } }],
    ['epg-cache|http://host/epg', { url: EPG_REF.url, timestamp: 20, data: { programmes } }],
    ['catalog-cache|a|vod_all', { key: 'a|vod_all', timestamp: 30, data: vod }],
  ]));
}

// Displayed channels: customized (ch5 renamed, ch2 regrouped), reordered,
// with ch3 hidden.
function displayedChannels(): { channels: Channel[]; selection: Uint32Array } {
  const renamed = { ...sourceChannels[4], name: 'Delta Alpha', sourceName: 'Bravo Alpha' };
  const regrouped = { ...sourceChannels[1], group: 'Favorites', sourceGroup: 'Sports' };
  return {
    channels: [renamed, { ...sourceChannels[0] }, regrouped, { ...sourceChannels[3] }],
    selection: new Uint32Array([4, 0, 1, 3]),
  };
}

function postedDocuments(channels: Channel[]): string[][] {
  return channels.map(item => [item.name, item.group, item.sourceName ?? '']);
}

function programmeDocuments(channels: Channel[], ids: Array<string | null>): string[][] {
  const documents: string[][] = [];
  channels.forEach((item, index) => {
    const id = ids[index];
    for (const programme of id ? programmes[id] ?? [] : []) {
      documents.push([
        programme.title,
        programme.category,
        programme.description,
        item.name,
        item.group,
      ]);
    }
  });
  return documents;
}

interface SharedInternals {
  catalogRecords: Map<string, CachedRecord>;
  pins: Map<CachedRecord, number>;
  offered: Set<string>;
  entries: Array<{ deps: unknown[] }>;
}

function sharedOf(index: SearchWorkerIndex): SharedInternals {
  return (index as unknown as { shared: SharedInternals }).shared;
}

// The catalog records the worker keeps, by key prefix, in LRU order.
function keptRecords(index: SearchWorkerIndex): string[] {
  return Array.from(sharedOf(index).catalogRecords.keys());
}

function gateKey(memory: MemoryReader, key: string): () => void {
  let release = (): void => {};
  memory.gates.set(key, new Promise<void>(resolve => { release = resolve; }));
  return () => {
    memory.gates.delete(key);
    release();
  };
}

function query(sessionId: number, text: string): SearchQueryRequest {
  return { owner: 'search', sessionId, query: text, limit: 10, includeCatalog: true };
}

function cachedNames(selection: Uint32Array | null, names: string[]): SearchCachedNames {
  return {
    record: VOD_REF,
    length: vod.length,
    selection,
    samples: sampleDocuments(names.length, index => [names[index]]),
  };
}

const EPG_IDS: Array<string | null> = ['e5', 'e1', null, 'e3'];

function cachedRequest(channels: Channel[], selection: Uint32Array): SearchIndexRequest {
  const runs = new ProgrammeRuns();
  const programmeDocs = programmeDocuments(channels, EPG_IDS);
  // ch5 has no programmes in the record (e5 is absent), so no run.
  runs.add(1, { url: EPG_REF.url, id: 'e1', timestamp: EPG_REF.timestamp }, 2);
  runs.add(3, { url: EPG_REF.url, id: 'e3', timestamp: EPG_REF.timestamp }, 1);
  const cachedChannels = cachedChannelsRequest(channels, {
    record: PLAYLIST_REF,
    length: sourceChannels.length,
    selection,
  });
  if (!cachedChannels) throw new Error('expected cached channels');
  const movies = ['Alpha Movie', 'Bravo Movie'];
  return {
    owner: 'search',
    sessionId: 1,
    cachedChannels,
    cachedProgrammes: runs.request(
      sampleDocuments(programmeDocs.length, index => programmeDocs[index]),
    ) ?? undefined,
    cachedMovies: cachedNames(new Uint32Array([0, 2]), movies),
  };
}

describe('SearchWorkerIndex with cached documents', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('matches the cached channels to the guide itself and answers with their programme runs', async () => {
    const { channels, selection } = displayedChannels();
    const memory = reader();
    memory.records.set('epg-cache|http://host/epg', {
      url: EPG_REF.url,
      timestamp: 20,
      data: { channels: { e1: { name: 'Alpha News' }, e3: { name: 'Alpha Kids' } }, programmes },
    });
    const index = new SearchWorkerIndex(memory);
    const guideKey = (id: string): string => `${encodeURIComponent(EPG_REF.url)}::${id}`;
    const guide = (samples: Array<[number, string, number]>): SearchIndexRequest => ({
      owner: 'search',
      sessionId: 1,
      guideProgrammes: {
        sources: [{
          url: EPG_REF.url,
          kind: 'manual',
          playlistIds: [],
          record: { store: 'epg-cache', key: EPG_REF.url, timestamp: EPG_REF.timestamp },
        }],
        mappings: [],
        samples,
      },
    });
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const { cachedChannels } = cachedRequest(channels, selection);
    expect(await index.index({ owner: 'search', sessionId: 1, cachedChannels })).toMatchObject({ accepted: true });

    const response = await index.index(guide([[1, guideKey('e1'), 2], [2, '', 0]]));
    expect(response.unresolved).toBeUndefined();
    expect(Array.from(response.programmeRuns!.channels)).toEqual([1, 3]);
    expect(Array.from(response.programmeRuns!.counts)).toEqual([2, 1]);
    expect((await index.query(query(1, 'evening')))?.programmes.indices).toEqual([1]);

    expect((await index.index(guide([[1, guideKey('e3'), 1]]))).unresolved)
      .toEqual([{ source: 'programmes', reason: 'sample_mismatch' }]);
  });

  it('leaves the guide matching to the page when the channels were posted', async () => {
    const { channels } = displayedChannels();
    const index = new SearchWorkerIndex(reader());
    post(index, 1, { channels: postedDocuments(channels) });
    const response = await index.index({
      owner: 'search',
      sessionId: 1,
      guideProgrammes: { sources: [], mappings: [], samples: [] },
    });
    expect(response.unresolved).toEqual([{ source: 'programmes', reason: 'channels_unresolved' }]);
    expect(response.programmeRuns).toBeUndefined();
  });

  it('clears failed programmes but keeps the previous catalog until its post lands', async () => {
    const { channels, selection } = displayedChannels();
    const index = new SearchWorkerIndex(reader());
    post(index, 1, {
      channels: postedDocuments(channels),
      programmes: [['Old Alpha', '', '', 'Old', '']],
      movies: ['Old Alpha Movie'],
      series: ['Old Alpha Series'],
    });
    const request = cachedRequest(channels, selection);
    const changed = { ...VOD_REF, timestamp: 31 };

    const indexed = index.index({
      owner: 'search',
      sessionId: 1,
      cachedProgrammes: {
        ...request.cachedProgrammes!,
        records: [{ ...request.cachedProgrammes!.records[0], timestamp: 21 }],
      },
      cachedMovies: { ...request.cachedMovies!, record: changed },
      cachedSeries: { ...cachedNames(null, vod.map(item => item.name)), record: changed },
    });
    // Queued before the page's fallback post arrives.
    const answered = index.query(query(1, 'alpha'));

    expect((await indexed).unresolved).toEqual([
      { source: 'programmes', reason: 'record_changed' },
      { source: 'movies', reason: 'record_changed' },
      { source: 'series', reason: 'record_changed' },
    ]);
    const result = await answered;
    expect(result?.programmes.indices).toEqual([]);
    // The page maps catalog indices onto the list it last saw indexed.
    expect(result?.movies.indices).toEqual([0]);
    expect(result?.series.indices).toEqual([0]);
    expect(result?.channels.indices.length).toBeGreaterThan(0);
  });

  it('clears channels and programmes when the channel record fails', async () => {
    const { channels, selection } = displayedChannels();
    const index = new SearchWorkerIndex(reader());
    post(index, 1, {
      channels: [['Old Alpha', '', '']],
      programmes: [['Old Alpha', '', '', 'Old', '']],
    });
    const request = cachedRequest(channels, selection);

    const indexed = index.index({
      owner: 'search',
      sessionId: 1,
      cachedChannels: { ...request.cachedChannels!, length: 6 },
      cachedProgrammes: request.cachedProgrammes,
    });
    const answered = index.query(query(1, 'alpha'));

    expect((await indexed).unresolved?.map(entry => entry.source)).toEqual(['channels', 'programmes']);
    expect((await answered)?.channels.indices).toEqual([]);
    expect((await answered)?.programmes.indices).toEqual([]);
  });

  it('renews the read budget when the next guide starts', async () => {
    vi.useFakeTimers();
    const { channels } = displayedChannels();
    const memory = reader();
    memory.delayMs = Math.floor(CONFIG.SEARCH.CACHE_READ_TIMEOUT_MS * 0.6);
    const second = { url: 'http://host/epg2', timestamp: 22 };
    const record = (url: string, timestamp: number, data: object): CachedRecord => {
      const raw: CachedRecord = { url, timestamp };
      Object.defineProperty(raw, 'data', {
        get: () => {
          memory.log.push(`extract:${url}`);
          return data;
        },
      });
      return raw;
    };
    memory.records.set(
      `epg-cache|${EPG_REF.url}`,
      record(EPG_REF.url, EPG_REF.timestamp, { programmes: { e1: programmes.e1 } }),
    );
    memory.records.set(
      `epg-cache|${second.url}`,
      record(second.url, second.timestamp, { programmes: { e3: programmes.e3 } }),
    );
    const runs = new ProgrammeRuns();
    runs.add(1, { url: EPG_REF.url, id: 'e1', timestamp: EPG_REF.timestamp }, 2);
    runs.add(3, { url: second.url, id: 'e3', timestamp: second.timestamp }, 1);
    const docs = programmeDocuments(channels, EPG_IDS);
    const index = new SearchWorkerIndex(memory);
    post(index, 1, { channels: postedDocuments(channels) });

    expect(await index.index({
      owner: 'search',
      sessionId: 1,
      cachedProgrammes: runs.request(sampleDocuments(docs.length, i => docs[i])) ?? undefined,
    })).toMatchObject({ accepted: true, persist: [{}, {}] });
    expect(memory.log).toEqual([
      'read:index',
      `read:${EPG_REF.url}`,
      `extract:${EPG_REF.url}`,
      'read:index',
      `read:${second.url}`,
      `extract:${second.url}`,
    ]);
    expect((await index.query(query(1, 'bravo')))?.programmes.indices).toEqual([2]);
  });

  it('gives up on the cache once the read budget is spent', async () => {
    vi.useFakeTimers();
    const { channels, selection } = displayedChannels();
    const memory = reader();
    memory.delayMs = CONFIG.SEARCH.CACHE_READ_TIMEOUT_MS;
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });

    expect((await index.index(cachedRequest(channels, selection))).unresolved).toEqual([
      { source: 'channels', reason: 'read_timeout' },
      { source: 'programmes', reason: 'channels_unresolved' },
      { source: 'movies', reason: 'read_timeout' },
    ]);
    expect(memory.reads).toBe(1);
    expect(memory.timeouts).toEqual([CONFIG.SEARCH.CACHE_READ_TIMEOUT_MS]);
  });

  it('ranks cached documents exactly like posted documents', async () => {
    const { channels, selection } = displayedChannels();
    const posted = new SearchWorkerIndex();
    post(posted, 1, {
      channels: postedDocuments(channels),
      programmes: programmeDocuments(channels, EPG_IDS),
      movies: ['Alpha Movie', 'Bravo Movie'],
    });

    const cached = new SearchWorkerIndex(reader());
    cached.index({ owner: 'search', sessionId: 1, reset: true });
    expect(await cached.index(cachedRequest(channels, selection))).toEqual({
      accepted: true,
      loaded: { persisted: 0, built: 3 },
      persist: expect.any(Array),
    });

    for (const text of ['alpha', 'bravo', 'delta', 'favorites', 'sports', 'news', 'recap']) {
      expect(await cached.query(query(1, text))).toEqual(posted.query(query(1, text)));
    }
    expect((await cached.query(query(1, 'alpha')))?.channels.indices.length).toBeGreaterThan(0);
  });

  it('reads catalog names without a selection', async () => {
    const index = new SearchWorkerIndex(reader());
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const names = vod.map(item => item.name);
    expect(await index.index({ owner: 'search', sessionId: 1, cachedMovies: cachedNames(null, names) })).toEqual({
      accepted: true,
      loaded: { persisted: 0, built: 1 },
      persist: expect.any(Array),
    });
    expect((await index.query(query(1, 'alpha')))?.movies.indices).toEqual([0, 1]);
  });

  it('reports a changed record so the page posts that source', async () => {
    const { channels, selection } = displayedChannels();
    const request = cachedRequest(channels, selection);
    request.cachedMovies = { ...request.cachedMovies!, record: { ...VOD_REF, timestamp: 31 } };
    const index = new SearchWorkerIndex(reader());
    index.index({ owner: 'search', sessionId: 1, reset: true });

    expect(await index.index(request)).toEqual({
      accepted: true,
      unresolved: [{ source: 'movies', reason: 'record_changed' }],
      loaded: { persisted: 0, built: 2 },
      persist: expect.any(Array),
    });
    expect((await index.query(query(1, 'delta')))?.channels.indices).toEqual([0]);
  });

  it('rejects a record whose length or samples drifted', async () => {
    const { channels, selection } = displayedChannels();
    const request = cachedRequest(channels, selection);
    request.cachedChannels = { ...request.cachedChannels!, length: 6 };
    const shuffled = cachedRequest(channels, selection);
    shuffled.cachedMovies = cachedNames(new Uint32Array([2, 0]), ['Alpha Movie', 'Bravo Movie']);
    const index = new SearchWorkerIndex(reader());
    index.index({ owner: 'search', sessionId: 1, reset: true });

    expect(await index.index(request)).toEqual({
      accepted: true,
      unresolved: [
        { source: 'channels', reason: 'record_changed' },
        { source: 'programmes', reason: 'channels_unresolved' },
      ],
      loaded: { persisted: 0, built: 2 },
      persist: expect.any(Array),
    });
    expect((await index.index(shuffled)).unresolved)
      .toEqual([{ source: 'movies', reason: 'sample_mismatch' }]);
  });

  it('rejects whole catalog names whose length or samples drifted', async () => {
    const index = new SearchWorkerIndex(reader());
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const names = vod.map(item => item.name);
    expect((await index.index({ owner: 'search', sessionId: 1, cachedMovies: cachedNames(null, names.slice().reverse()) })).unresolved)
      .toEqual([{ source: 'movies', reason: 'sample_mismatch' }]);
    expect((await index.index({
      owner: 'search', sessionId: 1, cachedMovies: { ...cachedNames(null, names), length: vod.length + 1 },
    })).unresolved).toEqual([{ source: 'movies', reason: 'record_changed' }]);
  });

  it('rejects a programme run whose list no longer matches', async () => {
    const { channels } = displayedChannels();
    const runs = new ProgrammeRuns();
    runs.add(1, { url: EPG_REF.url, id: 'e1', timestamp: EPG_REF.timestamp }, 3);
    const index = new SearchWorkerIndex(reader());
    post(index, 1, { channels: postedDocuments(channels) });

    expect((await index.index({
      owner: 'search',
      sessionId: 1,
      cachedProgrammes: runs.request(sampleDocuments(0, () => [])) ?? undefined,
    })).unresolved).toEqual([{ source: 'programmes', reason: 'record_changed' }]);
  });

  it('reports every source when the database is unavailable', async () => {
    const { channels, selection } = displayedChannels();
    const memory = reader();
    memory.failure = 'upgrade_needed';
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });

    expect((await index.index(cachedRequest(channels, selection))).unresolved).toEqual([
      { source: 'channels', reason: 'upgrade_needed' },
      { source: 'programmes', reason: 'channels_unresolved' },
      { source: 'movies', reason: 'upgrade_needed' },
    ]);
  });

  it('reports cached sources when the worker has no reader', async () => {
    const index = new SearchWorkerIndex();
    index.index({ owner: 'search', sessionId: 1, reset: true });
    expect((await index.index({
      owner: 'search',
      sessionId: 1,
      cachedMovies: cachedNames(null, vod.map(item => item.name)),
    })).unresolved).toEqual([{ source: 'movies', reason: 'unavailable' }]);
  });

  it('answers a query only after a pending cached index', async () => {
    const { channels, selection } = displayedChannels();
    const memory = reader();
    let open: () => void = () => undefined;
    memory.gate = new Promise((resolve) => { open = resolve; });
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });

    const indexed = index.index(cachedRequest(channels, selection));
    const answered = index.query(query(1, 'delta'));
    open();

    expect(await indexed).toMatchObject({ accepted: true });
    expect((await indexed).unresolved).toBeUndefined();
    expect((await answered)?.channels.indices).toEqual([0]);
  });

  it('rejects a cached index for a stale session without reading', async () => {
    const { channels, selection } = displayedChannels();
    const memory = reader();
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 2, reset: true });

    expect(await index.index(cachedRequest(channels, selection))).toEqual({ accepted: false });
    expect(memory.reads).toBe(0);
  });
});

describe('SearchWorkerIndex with persisted source indexes', () => {
  // Builds, offers and stores every index, as the page's persist step would.
  async function persisted(memory: MemoryReader): Promise<void> {
    const { channels, selection } = displayedChannels();
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const response = await index.index(cachedRequest(channels, selection));
    const entries = (response.persist ?? [])
      .map(candidate => ({ key: candidate.key, prefix: candidate.prefix, fields: {} }));
    expect(entries).toHaveLength(3);
    expect((await index.persist({ entries })).written).toEqual(entries.map(entry => entry.key));
  }

  function sourceReads(memory: MemoryReader): string[] {
    return memory.log.filter(entry => entry.startsWith('read:') && entry !== 'read:index');
  }

  it('ranks from stored indexes without reading the source records', async () => {
    const memory = reader();
    await persisted(memory);
    memory.log.length = 0;
    const { channels, selection } = displayedChannels();
    const posted = new SearchWorkerIndex();
    post(posted, 1, {
      channels: postedDocuments(channels),
      programmes: programmeDocuments(channels, EPG_IDS),
      movies: ['Alpha Movie', 'Bravo Movie'],
    });

    const cached = new SearchWorkerIndex(memory);
    cached.index({ owner: 'search', sessionId: 1, reset: true });
    expect(await cached.index(cachedRequest(channels, selection)))
      .toEqual({ accepted: true, loaded: { persisted: 3, built: 0 } });
    expect(sourceReads(memory)).toEqual([]);
    for (const text of ['alpha', 'bravo', 'delta', 'favorites', 'sports', 'news', 'recap']) {
      expect(await cached.query(query(1, text))).toEqual(posted.query(query(1, text)));
    }
  });

  it('rebuilds from the source when the record was replaced since indexing', async () => {
    const memory = reader();
    await persisted(memory);
    memory.records.set('catalog-cache|a|vod_all', {
      key: 'a|vod_all', timestamp: 31, data: [{ name: 'Echo' }, { name: 'Alpha Two' }],
    });
    memory.log.length = 0;
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });

    const response = await index.index({
      owner: 'search',
      sessionId: 1,
      cachedMovies: {
        record: { ...VOD_REF, timestamp: 31 },
        length: 2,
        selection: null,
        samples: sampleDocuments(2, i => [['Echo', 'Alpha Two'][i]]),
      },
    });
    expect(response.unresolved).toBeUndefined();
    expect(response.persist?.map(candidate => candidate.key)).toEqual([`catalog-cache|a|vod_all|31|v${SEARCH_INDEX_FORMAT}`]);
    expect(sourceReads(memory)).toEqual(['read:a|vod_all']);
    expect((await index.query(query(1, 'alpha')))?.movies.indices).toEqual([1]);
  });

  it('ignores a stored index of another format or a broken shape', async () => {
    const memory = reader();
    await persisted(memory);
    const key = `catalog-cache|a|vod_all|30|v${SEARCH_INDEX_FORMAT}`;
    const stored = memory.records.get(`search-index-cache|${key}`)!;
    for (const broken of [
      { ...stored, format: 0 },
      { ...stored, ends: Array.from(stored.ends as Uint32Array) },
      { ...stored, text: `${String(stored.text)}x` },
    ]) {
      memory.records.set(`search-index-cache|${key}`, broken);
      memory.log.length = 0;
      const index = new SearchWorkerIndex(memory);
      index.index({ owner: 'search', sessionId: 1, reset: true });
      const response = await index.index({
        owner: 'search',
        sessionId: 1,
        cachedMovies: cachedNames(null, vod.map(item => item.name)),
      });
      expect(response.persist?.map(candidate => candidate.key)).toEqual([key]);
      expect(sourceReads(memory)).toEqual(['read:a|vod_all']);
      expect((await index.query(query(1, 'alpha')))?.movies.indices).toEqual([0, 1]);
    }
  });

  it('reads the source when the index store does not exist yet', async () => {
    const memory = reader();
    const read = memory.read.bind(memory);
    memory.read = async (ref, timeoutMs) => {
      if (ref.store === 'search-index-cache') throw new SearchCacheError('store_missing');
      return read(ref, timeoutMs);
    };
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const response = await index.index({
      owner: 'search',
      sessionId: 1,
      cachedMovies: cachedNames(null, vod.map(item => item.name)),
    });
    expect(response.unresolved).toBeUndefined();
    expect((await index.query(query(1, 'alpha')))?.movies.indices).toEqual([0, 1]);
  });

  it('keeps the in-memory index when the write fails and never offers it again', async () => {
    const memory = reader();
    memory.writeFailure = 'quota_exceeded';
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const names = vod.map(item => item.name);
    const first = await index.index({ owner: 'search', sessionId: 1, cachedMovies: cachedNames(null, names) });
    const entries = first.persist!.map(candidate => ({ ...candidate, fields: {} }));

    expect(await index.persist({ entries })).toEqual({
      written: [],
      failed: [{ key: entries[0].key, reason: 'quota_exceeded' }],
    });
    expect([...memory.records.keys()].some(key => key.startsWith('search-index-cache|'))).toBe(false);
    memory.log.length = 0;
    index.index({ owner: 'search', sessionId: 2, reset: true });
    const second = await index.index({ owner: 'search', sessionId: 2, cachedMovies: cachedNames(null, names) });
    expect(second).toEqual({ accepted: true, loaded: { persisted: 1, built: 0 } });
    expect(memory.log).toEqual([]);
    expect((await index.query(query(2, 'alpha')))?.movies.indices).toEqual([0, 1]);
  });

  it('offers an index the page declined again to the next index that asks for it back', async () => {
    const memory = reader();
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const names = vod.map(item => item.name);
    const first = await index.index({ owner: 'search', sessionId: 1, cachedMovies: cachedNames(null, names) });
    const key = first.persist![0].key;
    // The page declined it, as when playback took the worker.
    index.index({ owner: 'search', sessionId: 2, reset: true });
    expect((await index.index({ owner: 'search', sessionId: 2, cachedMovies: cachedNames(null, names) })).persist).toBeUndefined();

    index.index({ owner: 'search', sessionId: 3, reset: true, reoffer: [key] });
    const offered = await index.index({ owner: 'search', sessionId: 3, cachedMovies: cachedNames(null, names) });
    expect(offered.persist?.map(candidate => candidate.key)).toEqual([key]);
  });

  it('offers a declined index a session built to a prewarm without reading its record again', async () => {
    const { channels, selection } = displayedChannels();
    const memory = reader();
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const { cachedChannels } = cachedRequest(channels, selection);
    const built = await index.index({ owner: 'search', sessionId: 1, cachedChannels });
    const key = built.persist?.[0]?.key ?? '';
    expect(key).not.toBe('');
    const reads = memory.log.filter(entry => entry === 'read:combined').length;

    const prewarm = await index.prewarm({ sources: [{ ...PLAYLIST_REF }], reoffer: [key] });
    expect(prewarm.persist.map(candidate => candidate.key)).toEqual([key]);
    expect(memory.log.filter(entry => entry === 'read:combined')).toHaveLength(reads);
  });

  it('writes only the entries the page reserved, with the reserved fields', async () => {
    const memory = reader();
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const response = await index.index({
      owner: 'search',
      sessionId: 1,
      cachedMovies: cachedNames(null, vod.map(item => item.name)),
    });
    const candidate = response.persist![0];

    expect(await index.persist({
      entries: [
        { key: candidate.key, prefix: candidate.prefix, fields: { expiresAt: 5, bytes: 9 } },
        { key: `catalog-cache|other|1|v${SEARCH_INDEX_FORMAT}`, prefix: 'catalog-cache|other|', fields: {} },
      ],
    })).toEqual({ written: [candidate.key] });
    expect(memory.records.get(`search-index-cache|${candidate.key}`))
      .toMatchObject({ key: candidate.key, expiresAt: 5, bytes: 9, format: SEARCH_INDEX_FORMAT });
  });

  it('prewarms with the timestamp the cache metadata records', async () => {
    const memory = reader();
    memory.records.set('cache-meta|entry:catalog-cache:a|vod_all', { id: 'x', timestamp: 30 });
    const index = new SearchWorkerIndex(memory);

    const response = await index.prewarm({
      sources: [{ store: 'catalog-cache', key: 'a|vod_all' }],
    });
    expect(response.persist.map(candidate => candidate.key)).toEqual([`catalog-cache|a|vod_all|30|v${SEARCH_INDEX_FORMAT}`]);
    expect(memory.log).toEqual(['read:entry:catalog-cache:a|vod_all', 'count:search-index-cache', 'read:a|vod_all']);
  });

  it('prewarms nothing for a source whose index is already stored', async () => {
    const memory = reader();
    await persisted(memory);
    memory.log.length = 0;
    const index = new SearchWorkerIndex(memory);

    expect(await index.prewarm({
      sources: [
        { ...PLAYLIST_REF },
        { store: 'epg-cache', key: EPG_REF.url, timestamp: EPG_REF.timestamp },
        { ...VOD_REF },
      ],
    })).toEqual({ persist: [] });
    expect(sourceReads(memory)).toEqual([]);
  });

  it('skips a prewarm source that is missing or unreadable', async () => {
    const memory = reader();
    const index = new SearchWorkerIndex(memory);
    expect(await index.prewarm({
      sources: [{ store: 'catalog-cache', key: 'a|series_all', timestamp: 1 }],
    })).toEqual({ persist: [], skipped: [{ store: 'catalog-cache', reason: 'missing' }] });
    memory.failure = 'open_failed';
    expect(await index.prewarm({ sources: [{ ...VOD_REF }] }))
      .toEqual({ persist: [], skipped: [{ store: 'catalog-cache', reason: 'open_failed' }] });
  });
});

describe('SearchWorkerIndex with catalog records', () => {
  const items = [
    { streamId: 1, name: 'Alpha Movie', categoryId: 'c1' },
    { streamId: 2, name: 'Hidden Alpha', categoryId: 'c2' },
    { streamId: 3, name: 'Bravo Alpha', categoryId: 'c1', categoryIds: ['c1', 'c3'] },
  ];

  function catalogReader(): MemoryReader {
    return new MemoryReader(new Map<string, CachedRecord>([
      ['catalog-cache|a|vod_all', { key: 'a|vod_all', timestamp: 30, data: items }],
    ]));
  }

  const concealment = {
    sourceApproved: true,
    lockedCategories: ['c2'],
    allowedItems: [],
    protectedItems: [],
    uncategorizedLocked: false,
  };

  it('ranks the visible record items and sends each one to the page once', async () => {
    const memory = catalogReader();
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    expect((await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment } })).unresolved)
      .toBeUndefined();

    const first = await index.query({ ...query(1, 'alpha'), limit: 1 });
    expect(first?.movies).toEqual({ indices: [0] });
    expect(first?.items).toEqual({ epoch: 1, movies: [[0, items[0]]], series: [] });

    const more = await index.query({ ...query(1, 'alpha'), delivered: { epoch: 1, movies: 1, series: 0 } });
    expect(more?.movies.indices).toEqual([0, 1]);
    expect(more?.items).toEqual({ epoch: 1, movies: [[1, items[2]]], series: [] });
  });

  it('ranks and serves a whole catalog exactly as its posted names', async () => {
    const index = new SearchWorkerIndex(catalogReader());
    index.index({ owner: 'search', sessionId: 1, reset: true });
    await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    const posted = new SearchWorkerIndex();
    post(posted, 1, { movies: items.map(item => item.name) });

    for (const request of [
      query(1, 'alpha'),
      query(1, 'lpha'),
      { ...query(1, 'lpha'), strict: true },
      { ...query(1, 'bravo alpha'), settled: true },
      { ...query(1, 'alpha'), limit: 1 },
    ]) {
      expect((await index.query(request))?.movies).toEqual((await posted.query(request))?.movies);
    }
    const ranked = await index.catalog({
      owner: 'search', sessionId: 1, movies: true, series: false,
      op: { kind: 'rank', queries: ['bravo', 'alpha'], limit: 2, strict: false },
    });
    expect(ranked?.movies).toEqual([[items[2]], [items[0], items[2]]]);
    const categories = await index.catalog({
      owner: 'search', sessionId: 1, movies: true, series: false,
      op: { kind: 'categories', movies: ['c1'], series: [], keywords: ['bravo'], limit: 5, order: 'list' },
    });
    expect(categories?.movies).toEqual([[items[2], items[0]]]);
    expect(categories?.matched).toEqual({ movies: 1, series: 0 });
    for (const order of ['list', 'category'] as const) {
      const secondary = await index.catalog({
        owner: 'search', sessionId: 1, movies: true, series: false,
        op: { kind: 'categories', movies: ['c3'], series: [], keywords: [], limit: 5, order },
      });
      expect(secondary?.movies).toEqual([[items[2]]]);
    }
  });

  it('answers queries while a catalog record is still being read', async () => {
    const memory = catalogReader();
    let release = (): void => {};
    memory.gate = new Promise<void>(resolve => { release = resolve; });
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const indexing = index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    let answered = false;
    const early = Promise.resolve(index.query(query(1, 'alpha'))).then((answer) => {
      answered = true;
      return answer;
    });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(answered).toBe(true);
    expect((await early)?.movies.indices).toEqual([]);

    release();
    await indexing;
    expect((await index.query(query(1, 'alpha')))?.movies.indices).toHaveLength(3);
  });

  it('drops a catalog read that a newer session superseded', async () => {
    const memory = catalogReader();
    let release = (): void => {};
    memory.gate = new Promise<void>(resolve => { release = resolve; });
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const stale = index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    index.index({ owner: 'search', sessionId: 2, reset: true });
    release();
    await stale;
    expect((await index.query(query(2, 'alpha')))?.movies.indices).toEqual([]);
  });

  it('reads a catalog record once when two requests want it at the same time', async () => {
    const memory = catalogReader();
    let release = (): void => {};
    memory.gate = new Promise<void>(resolve => { release = resolve; });
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const first = index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    const second = index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment } });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    release();
    await Promise.all([first, second]);
    expect(memory.log.filter(entry => entry === 'read:a|vod_all')).toHaveLength(1);
    expect((await index.query(query(1, 'alpha')))?.movies.indices).toHaveLength(2);
  });

  it('keeps a newer written record over an older one read meanwhile, and serves it to older references', async () => {
    const memory = catalogReader();
    let release = (): void => {};
    memory.gate = new Promise<void>(resolve => { release = resolve; });
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const older = index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const newer = { key: 'a|vod_all', timestamp: 40, data: [...items, { streamId: 4, name: 'Delta Alpha', categoryId: 'c1' }] };
    index.retainCatalogRecord('catalog-cache', newer);
    release();
    await older;

    await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: { ...VOD_REF, timestamp: 40 }, concealment: null } });
    await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    expect(memory.log.filter(entry => entry === 'read:a|vod_all')).toHaveLength(1);
    expect((await index.query(query(1, 'alpha')))?.movies.indices).toHaveLength(4);
  });

  it('shares a catalog read between Search and a prewarm without keeping it for the prewarm', async () => {
    const memory = catalogReader();
    let release = (): void => {};
    memory.gate = new Promise<void>(resolve => { release = resolve; });
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const indexing = index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const prewarm = index.prewarm({ sources: [{ ...VOD_REF }] });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    release();
    await Promise.all([indexing, prewarm]);
    expect(memory.log.filter(entry => entry === 'read:a|vod_all')).toHaveLength(1);

    const alone = new SearchWorkerIndex(catalogReader());
    await alone.prewarm({ sources: [{ ...VOD_REF }] });
    expect(keptRecords(alone)).toEqual([]);
  });

  it('answers a Search open while a prewarm still reads a catalog record', async () => {
    const memory = catalogReader();
    let release = (): void => {};
    memory.gate = new Promise<void>(resolve => { release = resolve; });
    const index = new SearchWorkerIndex(memory);
    const prewarm = index.prewarm({ sources: [{ ...VOD_REF }] });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    let answered = false;
    const early = Promise.resolve(index.index({ owner: 'search', sessionId: 1, reset: true }))
      .then(() => index.query(query(1, 'alpha')))
      .then((answer) => {
        answered = true;
        return answer;
      });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(answered).toBe(true);
    expect((await early)?.movies.indices).toEqual([]);

    release();
    expect((await prewarm).persist.map(candidate => candidate.prefix)).toEqual(['catalog-cache|a|vod_all|']);
  });

  it('keeps the catalog record written last even when its timestamp is older', async () => {
    const memory = catalogReader();
    const index = new SearchWorkerIndex(memory);
    index.retainCatalogRecord('catalog-cache', { key: 'a|vod_all', timestamp: 40, data: items });
    const written = { key: 'a|vod_all', timestamp: 35, data: [items[1]] };
    index.retainCatalogRecord('catalog-cache', written);
    expect(await index.catalogList({ ...VOD_REF, timestamp: 35 })).toBe(written.data);
  });

  it('offers a refresh only the exact version it compares with, never a newer one kept', async () => {
    const index = new SearchWorkerIndex(catalogReader());
    const kept = { key: 'a|vod_all', timestamp: 40, data: [items[1]] };
    index.retainCatalogRecord('catalog-cache', kept);
    expect(await index.catalogList(VOD_REF)).toBe(kept.data);
    expect(await index.catalogList(VOD_REF, true)).toBeNull();
    expect(await index.catalogList({ ...VOD_REF, timestamp: 40 }, true)).toBe(kept.data);
  });

  it('never serves an adopted list for the older stored version the page went back to', async () => {
    const index = new SearchWorkerIndex(catalogReader());
    const adopted = { key: 'a|vod_all', timestamp: 40, data: [items[1]] };
    index.adoptCatalogList(adopted.key, adopted.timestamp, adopted.data, { complete: false });
    expect(await index.catalogList({ ...VOD_REF, timestamp: 40 })).toBe(adopted.data);
    expect(await index.catalogList(VOD_REF)).toEqual(items);
    expect(await index.catalogList(VOD_REF, true)).toEqual(items);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    expect((await index.query(query(1, 'alpha')))?.movies.indices).toHaveLength(3);
  });

  it('lets a rejected request leave the current session\'s catalog read alone', async () => {
    const memory = catalogReader();
    let release = (): void => {};
    memory.gate = new Promise<void>(resolve => { release = resolve; });
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 2, reset: true });
    const current = index.index({ owner: 'search', sessionId: 2, catalogMovies: { record: VOD_REF, concealment: null } });
    expect((await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } })).accepted)
      .toBe(false);
    release();
    await current;
    expect((await index.query(query(2, 'alpha')))?.movies.indices).toHaveLength(3);
  });

  it('lets posted names supersede a catalog read in flight', async () => {
    const memory = catalogReader();
    let release = (): void => {};
    memory.gate = new Promise<void>(resolve => { release = resolve; });
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const reading = index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    await index.index({ owner: 'search', sessionId: 1, chunk: { source: 'movies', start: 0, total: 1, names: ['Zulu Alpha'] } });
    release();
    await reading;
    expect((await index.query(query(1, 'alpha')))?.movies.indices).toEqual([0]);
    expect((await index.query(query(1, 'alpha')))?.items).toBeUndefined();
  });

  it('lets stored names supersede a catalog read in flight', async () => {
    const memory = reader();
    let release = (): void => {};
    memory.gate = new Promise<void>(resolve => { release = resolve; });
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const reading = index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const names = index.index({ owner: 'search', sessionId: 1, cachedMovies: cachedNames(null, vod.map(item => item.name)) });
    release();
    await Promise.all([reading, names]);
    const answer = await index.query(query(1, 'alpha'));
    expect(answer?.movies.indices).toHaveLength(2);
    expect(answer?.items).toBeUndefined();
  });

  it('returns ruled and multi-category memberships without exposing title text', async () => {
    const index = new SearchWorkerIndex(catalogReader());
    expect(await index.catalogMembers({ record: VOD_REF, idField: 'streamId', ids: ['1', '9'] }))
      .toEqual({ members: [['1', ['c1']], ['3', ['c1', 'c3']]], adultCategories: [], complete: true });
    expect(await index.catalogMembers({
      record: { ...VOD_REF, key: 'a|series_all' },
      idField: 'streamId',
      ids: ['3'],
    })).toBeNull();
  });

  it('hides a title in search when only its secondary category is locked', async () => {
    const index = new SearchWorkerIndex(catalogReader());
    index.index({ owner: 'search', sessionId: 1, reset: true });
    await index.index({ owner: 'search', sessionId: 1, catalogMovies: {
      record: VOD_REF, concealment: { ...concealment, lockedCategories: ['c3'] },
    } });
    expect((await index.query(query(1, 'bravo')))?.movies.indices).toEqual([]);
  });

  it.each(['read', 'written'] as const)('delivers %s record items with exactly their stored fields', async (path) => {
    const stored = [
      { accountId: 'a', streamId: '1', name: 'Alpha One', categoryId: 'c1', rating: '7', containerExtension: 'mp4' },
      { accountId: 'a', streamId: '2', name: 'Alpha Two', categoryId: '7', rating: 7, genre: 'Drama' },
      { accountId: 'a', streamId: '3', name: 'Alpha Three', categoryId: null, containerExtension: 'mp4', genre: 'Drama' },
    ];
    const record = { key: 'a|vod_all', timestamp: 30, data: structuredClone(stored) };
    const index = new SearchWorkerIndex(new MemoryReader(new Map<string, CachedRecord>(
      path === 'read' ? [['catalog-cache|a|vod_all', record]] : [],
    )));
    if (path === 'written') index.retainCatalogRecord('catalog-cache', record);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });

    const delivered = (await index.query(query(1, 'alpha')))?.items?.movies ?? [];
    expect(delivered.sort((a, b) => a[0] - b[0])).toStrictEqual(stored.map((item, i) => [i, item]));
  });

  it('starts a new epoch when the page lost a delivery', async () => {
    const index = new SearchWorkerIndex(catalogReader());
    index.index({ owner: 'search', sessionId: 1, reset: true });
    await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    await index.query(query(1, 'alpha'));

    const resent = await index.query({ ...query(1, 'alpha'), delivered: { epoch: 1, movies: 1, series: 0 } });
    expect(resent?.items?.epoch).toBe(2);
    expect(resent?.items?.movies.map(([position]) => position).sort()).toEqual([0, 1, 2]);
  });

  it('keeps the read record for a later session and drops items for posted names', async () => {
    const memory = catalogReader();
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    const reads = memory.log.filter(entry => entry === 'read:a|vod_all').length;

    index.index({ owner: 'search', sessionId: 2, reset: true });
    await index.index({ owner: 'search', sessionId: 2, catalogMovies: { record: VOD_REF, concealment } });
    expect(memory.log.filter(entry => entry === 'read:a|vod_all')).toHaveLength(reads);
    expect((await index.query(query(2, 'hidden')))?.movies.indices).toEqual([]);

    index.index({ owner: 'search', sessionId: 2, chunk: { source: 'movies', start: 0, total: 1, names: ['Alpha'] } });
    expect((await index.query(query(2, 'alpha')))?.items).toBeUndefined();
  });

  it('searches a catalog it just wrote without reading it back', async () => {
    const memory = catalogReader();
    const index = new SearchWorkerIndex(memory);
    const written = { key: 'a|vod_all', timestamp: 40, data: [items[1]] };
    index.retainCatalogRecord('catalog-cache', written);
    expect(await index.catalogList({ ...VOD_REF, timestamp: 40 })).toBe(written.data);

    index.index({ owner: 'search', sessionId: 1, reset: true });
    await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: { ...VOD_REF, timestamp: 40 }, concealment: null } });
    expect(memory.log).not.toContain('read:a|vod_all');
    expect((await index.query(query(1, 'hidden')))?.movies.indices).toEqual([0]);
  });

  it('takes names from the stored record\'s version, not the page\'s older one', async () => {
    const memory = catalogReader();
    const first = new SearchWorkerIndex(memory);
    first.index({ owner: 'search', sessionId: 1, reset: true });
    const response = await first.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    const entries = (response.persist ?? [])
      .map(candidate => ({ key: candidate.key, prefix: candidate.prefix, fields: {} }));
    await first.persist({ entries });
    // A refresh replaces the record with as many, differently named items.
    const refreshed = [
      { streamId: 7, name: 'Charlie Movie', categoryId: 'c1' },
      { streamId: 8, name: 'Delta Movie', categoryId: 'c1' },
      { streamId: 9, name: 'Echo Alpha', categoryId: 'c1' },
    ];
    memory.records.set('catalog-cache|a|vod_all', { key: 'a|vod_all', timestamp: 31, data: refreshed });

    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    expect((await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } })).unresolved)
      .toBeUndefined();
    const result = await index.query(query(1, 'alpha'));
    expect(result?.movies.indices).toEqual([2]);
    expect(result?.items?.movies).toEqual([[2, refreshed[2]]]);
  });

  it('gives a catalog\'s index read its own budget after a slow record read', async () => {
    vi.useFakeTimers();
    try {
      const memory = catalogReader();
      const index = new SearchWorkerIndex(memory);
      memory.delayMs = CONFIG.SEARCH.CACHE_READ_TIMEOUT_MS + 1;
      index.index({ owner: 'search', sessionId: 1, reset: true });
      expect((await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } })).unresolved)
        .toBeUndefined();
      expect((await index.query(query(1, 'alpha')))?.movies.indices).toEqual([0, 2, 1]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SearchWorkerIndex with several owners', () => {
  const items = [
    { streamId: 1, name: 'Alpha Movie', categoryId: 'c1' },
    { streamId: 2, name: 'Hidden Alpha', categoryId: 'c2' },
  ];
  const locked = {
    sourceApproved: true,
    lockedCategories: ['c2'],
    allowedItems: [],
    protectedItems: [],
    uncategorizedLocked: false,
  };

  function catalogReader(): MemoryReader {
    return new MemoryReader(new Map<string, CachedRecord>([
      ['catalog-cache|a|vod_all', { key: 'a|vod_all', timestamp: 30, data: items }],
    ]));
  }

  function ownerQuery(owner: SearchOwner, sessionId: number, text: string): SearchQueryRequest {
    return { ...query(sessionId, text), owner };
  }

  function sessionOf(index: SearchWorkerIndex, owner: SearchOwner): {
    channels: unknown;
    movies: unknown;
    movieItems: unknown;
  } {
    return (index as unknown as { sessions: Map<SearchOwner, never> }).sessions.get(owner)!;
  }

  it('keeps each owner\'s resets, staged chunks, and queries apart', async () => {
    const index = new SearchWorkerIndex();
    index.index({ owner: 'search', sessionId: 1, reset: true });
    index.index({ owner: 'companion', sessionId: 1, reset: true });
    index.index({
      owner: 'search',
      sessionId: 1,
      chunk: { source: 'channels', start: 0, total: 2, documents: [['Alpha']] },
    });
    index.index({
      owner: 'companion',
      sessionId: 1,
      chunk: { source: 'channels', start: 0, total: 1, documents: [['Bravo']] },
    });
    // The companion's next session leaves Search's staged channels alone.
    index.index({ owner: 'companion', sessionId: 2, reset: true });
    expect((await index.index({
      owner: 'search',
      sessionId: 1,
      chunk: { source: 'channels', start: 1, total: 2, documents: [['Alpha Two']] },
    })).accepted).toBe(true);

    expect((await index.query(ownerQuery('search', 1, 'alpha')))?.channels.indices).toEqual([0, 1]);
    expect((await index.query(ownerQuery('search', 1, 'bravo')))?.channels.indices).toEqual([]);
    expect(await index.query(ownerQuery('companion', 1, 'bravo'))).toBeNull();
    expect((await index.query(ownerQuery('companion', 2, 'bravo')))?.channels.indices).toEqual([]);
  });

  it('reads one record once for two owners and shares the view of the same rules', async () => {
    const memory = catalogReader();
    let release = (): void => {};
    memory.gate = new Promise<void>(resolve => { release = resolve; });
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    index.index({ owner: 'companion', sessionId: 1, reset: true });
    const search = index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: locked } });
    const companion = index.index({ owner: 'companion', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: locked } });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    release();
    await Promise.all([search, companion]);

    expect(memory.log.filter(entry => entry === 'read:a|vod_all')).toHaveLength(1);
    expect(sessionOf(index, 'companion').movies).toBe(sessionOf(index, 'search').movies);
    expect(sessionOf(index, 'companion').movieItems).toBe(sessionOf(index, 'search').movieItems);
    expect((await index.query(ownerQuery('companion', 1, 'hidden')))?.movies.indices).toEqual([]);
  });

  it('gives owners with different rules their own views of one record', async () => {
    const index = new SearchWorkerIndex(catalogReader());
    index.index({ owner: 'search', sessionId: 1, reset: true });
    index.index({ owner: 'companion', sessionId: 1, reset: true });
    await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    await index.index({ owner: 'companion', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: locked } });

    expect(sessionOf(index, 'companion').movies).not.toBe(sessionOf(index, 'search').movies);
    expect((await index.query(ownerQuery('search', 1, 'hidden')))?.movies.indices).toEqual([1]);
    expect((await index.query(ownerQuery('companion', 1, 'hidden')))?.movies.indices).toEqual([]);
  });

  it('shares the channels two owners read from the same cached selection', async () => {
    const { channels, selection } = displayedChannels();
    const index = new SearchWorkerIndex(reader());
    const { cachedChannels } = cachedRequest(channels, selection);
    for (const owner of ['search', 'companion'] as const) {
      index.index({ owner, sessionId: 1, reset: true });
      await index.index({ owner, sessionId: 1, cachedChannels });
    }
    expect(sessionOf(index, 'companion').channels).toBe(sessionOf(index, 'search').channels);
  });

  it('keeps a record an owner ranks past the limit until the owner releases it', async () => {
    const index = new SearchWorkerIndex(catalogReader());
    index.index({ owner: 'search', sessionId: 1, reset: true });
    await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    const written = (key: string): CachedRecord => ({ key, timestamp: 50, data: [] });
    index.retainCatalogRecord('catalog-cache', written('b|vod_all'));
    index.retainCatalogRecord('catalog-cache', written('c|vod_all'));
    expect(keptRecords(index)).toEqual(['catalog-cache|a|vod_all|', 'catalog-cache|c|vod_all|']);

    expect((await index.release({ owner: 'search', sessionId: 2 })).accepted).toBe(false);
    expect((await index.release({ owner: 'search', sessionId: 1 })).accepted).toBe(true);
    expect(await index.query(ownerQuery('search', 1, 'alpha'))).toBeNull();
    index.retainCatalogRecord('catalog-cache', written('d|vod_all'));
    expect(keptRecords(index)).toEqual(['catalog-cache|c|vod_all|', 'catalog-cache|d|vod_all|']);
  });

  it('answers one owner while another owner\'s cached index is still being read', async () => {
    const { channels, selection } = displayedChannels();
    const memory = reader();
    let release = (): void => {};
    memory.gate = new Promise<void>(resolve => { release = resolve; });
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const building = index.index({ ...cachedRequest(channels, selection), owner: 'search' });
    post(index, 1, { channels: [['Bravo']] }, true, 'companion');
    let answered = false;
    const early = Promise.resolve(index.query(ownerQuery('companion', 1, 'bravo'))).then((answer) => {
      answered = true;
      return answer;
    });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(answered).toBe(true);
    expect((await early)?.channels.indices).toEqual([0]);

    release();
    await building;
    expect((await index.query(ownerQuery('search', 1, 'delta')))?.channels.indices).toEqual([0]);
  });

  it('builds a source a prewarm and an owner both need only once', async () => {
    const { channels, selection } = displayedChannels();
    const memory = reader();
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const prewarm = index.prewarm({ sources: [{ ...PLAYLIST_REF }] });
    const { cachedChannels } = cachedRequest(channels, selection);
    const indexing = index.index({ owner: 'search', sessionId: 1, cachedChannels });
    await Promise.all([prewarm, indexing]);
    expect(memory.log.filter(entry => entry === 'read:combined')).toHaveLength(1);
  });
});

describe('SearchWorkerIndex sharing across owners', () => {
  const movies = [{ streamId: 1, name: 'Alpha Movie', categoryId: 'c1' }];
  const shows = [{ seriesId: 2, name: 'Alpha Show', categoryId: 'c1' }];
  const A_SERIES: SearchCacheRecord = { store: 'catalog-cache', key: 'a|series_all', timestamp: 30 };
  const B_VOD: SearchCacheRecord = { store: 'catalog-cache', key: 'b|vod_all', timestamp: 30 };

  function catalogs(): MemoryReader {
    return new MemoryReader(new Map<string, CachedRecord>([
      ['catalog-cache|a|vod_all', { key: 'a|vod_all', timestamp: 30, data: movies }],
      ['catalog-cache|a|series_all', { key: 'a|series_all', timestamp: 30, data: shows }],
      ['catalog-cache|b|vod_all', { key: 'b|vod_all', timestamp: 30, data: movies.slice() }],
    ]));
  }

  const ticks = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  it('loads every guide of an index before a prewarm that arrives meanwhile builds any', async () => {
    const { channels } = displayedChannels();
    const memory = reader();
    const second = { url: 'http://host/epg2', timestamp: 22 };
    memory.records.set(`epg-cache|${second.url}`, {
      url: second.url,
      timestamp: second.timestamp,
      data: { programmes: { e3: programmes.e3 } },
    });
    const runs = new ProgrammeRuns();
    runs.add(1, { url: EPG_REF.url, id: 'e1', timestamp: EPG_REF.timestamp }, 2);
    runs.add(3, { url: second.url, id: 'e3', timestamp: second.timestamp }, 1);
    const docs = programmeDocuments(channels, EPG_IDS);
    const index = new SearchWorkerIndex(memory);
    post(index, 1, { channels: postedDocuments(channels) });
    const releaseFirst = gateKey(memory, EPG_REF.url);
    const indexing = index.index({
      owner: 'search',
      sessionId: 1,
      cachedProgrammes: runs.request(sampleDocuments(docs.length, i => docs[i])) ?? undefined,
    });
    await ticks();
    const prewarm = index.prewarm({ sources: [{ store: 'epg-cache', key: second.url, timestamp: second.timestamp }] });
    await ticks();
    expect(memory.log.filter(entry => entry.startsWith('count:') || entry === `read:${second.url}`)).toEqual([]);

    releaseFirst();
    expect((await indexing).unresolved).toBeUndefined();
    expect((await prewarm).persist).toEqual([]);
    expect(memory.log.filter(entry => entry === `read:${second.url}`)).toHaveLength(1);
    expect(memory.log.filter(entry => entry.startsWith('count:'))).toEqual([]);
  });

  it('keeps a third record an owner reads past the limit and lets it go once released', async () => {
    const memory = catalogs();
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    await index.index({
      owner: 'search',
      sessionId: 1,
      catalogMovies: { record: VOD_REF, concealment: null },
      catalogSeries: { record: A_SERIES, concealment: null },
    });
    index.index({ owner: 'companion', sessionId: 1, reset: true });
    await index.index({ owner: 'companion', sessionId: 1, catalogMovies: { record: B_VOD, concealment: null } });
    expect(keptRecords(index)).toHaveLength(3);
    await index.catalogList(B_VOD);
    expect(memory.log.filter(entry => entry === 'read:b|vod_all')).toHaveLength(1);

    await index.release({ owner: 'companion', sessionId: 1 });
    expect(keptRecords(index)).toEqual(['catalog-cache|a|vod_all|', 'catalog-cache|a|series_all|']);
    await index.release({ owner: 'search', sessionId: 1 });
    index.retainCatalogRecord('catalog-cache', { key: 'c|vod_all', timestamp: 50, data: [] });
    expect(keptRecords(index)).toEqual(['catalog-cache|a|series_all|', 'catalog-cache|c|vod_all|']);
  });

  it('keeps no replaced index or record alive through what owners share', async () => {
    const { channels, selection } = displayedChannels();
    const memory = catalogs();
    memory.records.set('playlist-cache|combined', { key: 'combined', timestamp: 10, data: { channels: sourceChannels } });
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    await index.index({ ...cachedRequest(channels, selection), owner: 'search', cachedProgrammes: undefined });
    await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    const shared = sharedOf(index);
    expect(shared.entries.length).toBeGreaterThan(0);
    expect(shared.entries.every(entry => entry.deps.every(dep => typeof dep !== 'object'))).toBe(true);

    // A write replaces the record the view came from: only the view holds the old one.
    const old = shared.catalogRecords.get('catalog-cache|a|vod_all|');
    index.retainCatalogRecord('catalog-cache', { key: 'a|vod_all', timestamp: 40, data: movies.slice() });
    expect(Array.from(shared.pins.keys())).toEqual([old]);
    await index.release({ owner: 'search', sessionId: 1 });
    expect(shared.pins.size).toBe(0);
    expect(shared.entries).toEqual([]);
  });

  it('releases a view whose catalog read lands after the release', async () => {
    const memory = catalogs();
    const releaseRead = gateKey(memory, 'a|vod_all');
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const indexing = index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    await ticks();
    expect((await index.release({ owner: 'search', sessionId: 1 })).accepted).toBe(true);
    releaseRead();
    await indexing;
    const shared = sharedOf(index);
    expect(shared.pins.size).toBe(0);
    expect(shared.entries).toEqual([]);
    index.retainCatalogRecord('catalog-cache', { key: 'c|vod_all', timestamp: 50, data: [] });
    index.retainCatalogRecord('catalog-cache', { key: 'd|vod_all', timestamp: 50, data: [] });
    expect(keptRecords(index)).toEqual(['catalog-cache|c|vod_all|', 'catalog-cache|d|vod_all|']);
  });

  it('falls back once its deadline passes behind a prewarm build still running', async () => {
    vi.useFakeTimers();
    try {
      const { channels, selection } = displayedChannels();
      const memory = reader();
      const releaseGuide = gateKey(memory, EPG_REF.url);
      const index = new SearchWorkerIndex(memory);
      const prewarm = index.prewarm({ sources: [{ store: 'epg-cache', key: EPG_REF.url, timestamp: EPG_REF.timestamp }] });
      await ticks();
      expect(memory.log).toContain(`read:${EPG_REF.url}`);

      index.index({ owner: 'search', sessionId: 1, reset: true });
      let settled = false;
      const indexing = Promise.resolve(index.index({
        owner: 'search',
        sessionId: 1,
        cachedChannels: cachedRequest(channels, selection).cachedChannels,
      })).then((response) => {
        settled = true;
        return response;
      });
      await ticks();
      await vi.advanceTimersByTimeAsync(CONFIG.SEARCH.CACHE_READ_TIMEOUT_MS + 1);
      expect(settled).toBe(true);
      expect((await indexing).unresolved).toEqual([{ source: 'channels', reason: 'read_timeout' }]);
      expect(memory.log).not.toContain('read:combined');

      releaseGuide();
      await prewarm;
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a prewarmed catalog record only once its turn in the lane comes', async () => {
    const memory = catalogs();
    memory.records.set(`epg-cache|${EPG_REF.url}`, { url: EPG_REF.url, timestamp: 20, data: { programmes } });
    const releaseGuide = gateKey(memory, EPG_REF.url);
    const index = new SearchWorkerIndex(memory);
    const guide = index.prewarm({ sources: [{ store: 'epg-cache', key: EPG_REF.url, timestamp: EPG_REF.timestamp }] });
    await ticks();
    const catalog = index.prewarm({ sources: [{ ...VOD_REF }] });
    await ticks();
    expect(memory.log).not.toContain('read:a|vod_all');

    releaseGuide();
    await Promise.all([guide, catalog]);
    expect(memory.log.filter(entry => entry === 'read:a|vod_all')).toHaveLength(1);
  });

  it('reads one copy of a version two owners ask for under different timestamps', async () => {
    const memory = catalogs();
    memory.records.set('catalog-cache|a|vod_all', { key: 'a|vod_all', timestamp: 40, data: movies.slice() });
    const releaseRead = gateKey(memory, 'a|vod_all');
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    index.index({ owner: 'companion', sessionId: 1, reset: true });
    const search = index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    const companion = index.index({
      owner: 'companion',
      sessionId: 1,
      catalogMovies: { record: { ...VOD_REF, timestamp: 40 }, concealment: null },
    });
    await ticks();
    releaseRead();
    await Promise.all([search, companion]);

    expect(memory.log.filter(entry => entry === 'read:a|vod_all')).toHaveLength(1);
    expect(sharedOf(index).pins.size).toBe(1);
    const sessions = (index as unknown as { sessions: Map<string, { movies: unknown }> }).sessions;
    expect(sessions.get('companion')!.movies).toBe(sessions.get('search')!.movies);
  });

  it('starts no further catalog read of a request released during the first', async () => {
    const memory = catalogs();
    const releaseRead = gateKey(memory, 'a|vod_all');
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const indexing = index.index({
      owner: 'search',
      sessionId: 1,
      catalogMovies: { record: VOD_REF, concealment: null },
      catalogSeries: { record: A_SERIES, concealment: null },
    });
    await ticks();
    await index.release({ owner: 'search', sessionId: 1 });
    releaseRead();
    await indexing;
    expect(memory.log).not.toContain('read:a|series_all');
    expect(sharedOf(index).entries).toEqual([]);
  });

  it('ignores the release of an older session once a newer one reset', async () => {
    const index = new SearchWorkerIndex();
    post(index, 1, { channels: [['Alpha']] });
    post(index, 2, { channels: [['Alpha']] });
    expect((await index.release({ owner: 'search', sessionId: 1 })).accepted).toBe(false);
    expect((await index.query(query(2, 'alpha')))?.channels.indices).toEqual([0]);
  });

  it('rejects a request with an unknown owner or a malformed session', async () => {
    const memory = catalogs();
    const index = new SearchWorkerIndex(memory);
    index.index({ owner: 'search', sessionId: 1, reset: true });
    const response = await index.index({ owner: 'search', sessionId: 1, catalogMovies: { record: VOD_REF, concealment: null } });
    const key = response.persist?.[0]?.key ?? '';
    expect(sharedOf(index).offered.has(key)).toBe(true);
    const malformed = [
      { owner: 'other', sessionId: 1 },
      { sessionId: 1 },
      { owner: 'search', sessionId: null },
      { owner: 'search' },
      { owner: 'search', sessionId: 1.5 },
      { owner: 'search', sessionId: Number.NaN },
    ] as unknown as SearchIndexRequest[];
    for (const request of malformed) {
      expect(await index.index({ ...request, reset: true, reoffer: [key] })).toEqual({ accepted: false });
      expect(await index.query({ query: 'alpha', limit: 10, includeCatalog: true, ...request } as SearchQueryRequest))
        .toBeNull();
      expect(await index.release(request as unknown as SearchReleaseRequest)).toEqual({ accepted: false });
    }
    expect(await index.index({
      owner: 'search', sessionId: 2, reset: true, reoffer: {} as unknown as string[],
    })).toEqual({ accepted: true });
    expect(await index.prewarm({ sources: [], reoffer: {} as unknown as string[] })).toEqual({ persist: [] });
    expect(sharedOf(index).offered.has(key)).toBe(true);
  });
});
