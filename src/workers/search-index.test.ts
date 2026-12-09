import { describe, expect, it } from 'vitest';
import { SearchWorkerIndex } from './search-index';
import type { SearchQueryRequest, SearchQueryResponse } from './tasks';

interface PostedSources {
  channels?: string[][];
  programmes?: string[][];
  movies?: string[];
  series?: string[];
}

// Posts each source as one chunk, the way the page posts a small source.
function post(index: SearchWorkerIndex, sessionId: number, sources: PostedSources, reset = true): boolean {
  let accepted = true;
  const take = (response: unknown): void => {
    if (!(response as { accepted?: boolean }).accepted) accepted = false;
  };
  if (reset) take(index.index({ owner: 'search', sessionId, reset: true }));
  for (const source of ['channels', 'programmes', 'movies', 'series'] as const) {
    const documents = sources[source];
    if (!documents) continue;
    const named = source === 'movies' || source === 'series';
    take(index.index({
      owner: 'search',
      sessionId,
      chunk: named
        ? { source, start: 0, total: documents.length, names: documents as string[] }
        : { source, start: 0, total: documents.length, documents: documents as string[][] },
    }));
  }
  return accepted;
}

// With no index work pending, a query answers in the same turn.
function query(index: SearchWorkerIndex, request: SearchQueryRequest): SearchQueryResponse | null {
  const response = index.query(request);
  if (response instanceof Promise) throw new Error('expected a synchronous query');
  return response;
}

describe('SearchWorkerIndex', () => {
  it('indexes and ranks every search collection', () => {
    const index = new SearchWorkerIndex();
    expect(post(index, 1, {
      channels: [['XAlpha', 'News'], ['Alpha', 'Drama']],
      programmes: [['Evening Report', 'News'], ['Alpha Report', 'Drama']],
      movies: ['XAlpha Movie', 'Alpha Movie'],
      series: ['XAlpha Series', 'Alpha Series'],
    })).toBe(true);

    expect(query(index, {
      owner: 'search',
      sessionId: 1,
      query: 'alpha',
      limit: 10,
      includeCatalog: true,
    })).toEqual({
      channels: { indices: [1, 0] },
      programmes: { indices: [1] },
      movies: { indices: [1, 0] },
      series: { indices: [1, 0] },
    });
  });

  it('ranks an AI keyword by whole words and word starts, without typos', () => {
    const index = new SearchWorkerIndex();
    post(index, 1, {
      channels: [['Charlie', 'News']],
      programmes: [['Weekly Summary', 'News', 'Lo más visto de la semana.'], ['Marsh Life', 'Nature', ''], ['Dámaso Report', 'News', '']],
      movies: ['Smarsh', 'Mars Trip'],
      series: [],
    });
    const ask = (q: string, strict: boolean) => query(index, { owner: 'search', sessionId: 1, query: q, limit: 10, includeCatalog: true, strict });
    expect(ask('mars', false)?.programmes.indices).toEqual([1, 0]);
    expect(ask('mars', true)?.programmes.indices).toEqual([1]);
    expect(ask('mars', true)?.movies.indices).toEqual([1]);
    // Accents still fold.
    expect(ask('damaso', true)?.programmes.indices).toEqual([2]);
  });

  it('rejects stale index updates and queries', () => {
    const index = new SearchWorkerIndex();
    post(index, 2, { channels: [['Alpha']] });

    expect(post(index, 1, { channels: [['Bravo']] }, false)).toBe(false);
    expect(query(index, {
      owner: 'search',
      sessionId: 1,
      query: 'alpha',
      limit: 10,
      includeCatalog: false,
    })).toBeNull();
    expect(query(index, {
      owner: 'search',
      sessionId: 2,
      query: 'alpha',
      limit: 10,
      includeCatalog: false,
    })?.channels.indices).toEqual([0]);
  });

  it('caps results at the limit', () => {
    const index = new SearchWorkerIndex();
    post(index, 1, { movies: ['Alpha 1', 'Alpha 2', 'Alpha 3'] });

    expect(query(index, {
      owner: 'search',
      sessionId: 1,
      query: 'alpha',
      limit: 2,
      includeCatalog: true,
    })?.movies).toEqual({ indices: [0, 1] });
  });

  it('ranks a close fuzzy match above direct ones buried in long titles', () => {
    // More direct matches than the limit, fewer than the fuzzy fill.
    const buried = Array.from({ length: 150 }, () => [`${'x'.repeat(900)} alpha`, 'Drama']);
    const index = new SearchWorkerIndex();
    post(index, 1, { channels: [...buried, ['Alhpa', 'Drama']], programmes: [...buried, ['Alhpa', 'Drama']] });

    const response = query(index, { owner: 'search', sessionId: 1, query: 'alpha', limit: 100, includeCatalog: false });
    expect(response?.channels.indices).toContain(150);
    expect(response?.programmes.indices).toContain(150);
  });

  it('assembles a source from ordered chunks and serves it only once complete', () => {
    const index = new SearchWorkerIndex();
    post(index, 1, { channels: [['Old Alpha']] });
    const ask = () => query(index, { owner: 'search', sessionId: 1, query: 'alpha', limit: 10, includeCatalog: false });

    expect(index.index({
      owner: 'search',
      sessionId: 1,
      chunk: { source: 'channels', start: 0, total: 3, documents: [['Alpha 1'], ['Bravo']] },
    })).toEqual({ accepted: true });
    // The old channel list is gone while the new one is still arriving.
    expect(ask()?.channels.indices).toEqual([]);
    expect(index.index({
      owner: 'search',
      sessionId: 1,
      chunk: { source: 'channels', start: 2, total: 3, documents: [['Alpha 3']] },
    })).toEqual({ accepted: true });
    expect(ask()?.channels.indices).toEqual([0, 2]);
  });

  it('keeps serving the previous catalog until a refresh post completes', () => {
    const index = new SearchWorkerIndex();
    post(index, 1, { movies: ['Alpha Movie'], series: ['Alpha Series'] });
    const ask = () => query(index, { owner: 'search', sessionId: 1, query: 'alpha', limit: 10, includeCatalog: true });

    index.index({
      owner: 'search',
      sessionId: 1,
      chunk: { source: 'movies', start: 0, total: 3, names: ['Bravo Movie', 'Alpha Movie'] },
    });
    expect(ask()?.movies.indices).toEqual([0]);
    expect(index.index({
      owner: 'search',
      sessionId: 1,
      chunk: { source: 'movies', start: 5, total: 3, names: ['Alpha Two'] },
    })).toEqual({ accepted: false });
    // A rejected post leaves the previous list as well.
    expect(ask()?.movies.indices).toEqual([0]);
    expect(ask()?.series.indices).toEqual([0]);

    index.index({
      owner: 'search',
      sessionId: 1,
      chunk: { source: 'movies', start: 0, total: 3, names: ['Bravo Movie', 'Alpha Movie'] },
    });
    index.index({ owner: 'search', sessionId: 1, chunk: { source: 'movies', start: 2, total: 3, names: ['Alpha Two'] } });
    expect(ask()?.movies.indices.slice().sort()).toEqual([1, 2]);
  });

  it('rejects a chunk that skips or overruns the staged documents', () => {
    const index = new SearchWorkerIndex();
    index.index({ owner: 'search', sessionId: 1, reset: true });
    index.index({ owner: 'search', sessionId: 1, chunk: { source: 'movies', start: 0, total: 3, names: ['Alpha 1'] } });

    expect(index.index({
      owner: 'search',
      sessionId: 1,
      chunk: { source: 'movies', start: 2, total: 3, names: ['Alpha 3'] },
    })).toEqual({ accepted: false });
    expect(index.index({
      owner: 'search',
      sessionId: 1,
      chunk: { source: 'series', start: 0, total: 1, names: ['Alpha 1', 'Alpha 2'] },
    })).toEqual({ accepted: false });
  });

  it('drops staged chunks when a new session resets the index', () => {
    const index = new SearchWorkerIndex();
    index.index({ owner: 'search', sessionId: 1, reset: true });
    index.index({ owner: 'search', sessionId: 1, chunk: { source: 'series', start: 0, total: 2, names: ['Alpha 1'] } });
    index.index({ owner: 'search', sessionId: 2, reset: true });

    expect(index.index({
      owner: 'search',
      sessionId: 2,
      chunk: { source: 'series', start: 1, total: 2, names: ['Alpha 2'] },
    })).toEqual({ accepted: false });
  });

  it('appends matches of the alternatives and the transliteration after the query\'s own', () => {
    const index = new SearchWorkerIndex();
    post(index, 1, {
      channels: [['Bravo Quix', 'Sport'], ['Alpha Zorb', 'Sport'], ['Шорка', 'Sport']],
      programmes: [['Quix Night', 'Sport']],
      movies: ['Quix Movie', 'Zorb Movie'],
      series: [],
    });
    const response = query(index, {
      owner: 'search',
      sessionId: 1, query: 'zorb', limit: 10, includeCatalog: true, alternatives: ['quix'],
    });
    expect(response?.channels.indices).toEqual([1, 0]);
    expect(response?.movies.indices).toEqual([1, 0]);
    expect(response?.programmes.indices).toEqual([0]);
    expect(response?.expanded).toEqual(['quix']);

    expect(query(index, { owner: 'search', sessionId: 1, query: 'shorka', limit: 10, includeCatalog: true })?.channels.indices).toEqual([]);
    const shorka = query(index, { owner: 'search', sessionId: 1, query: 'shorka', limit: 10, includeCatalog: true, settled: true });
    expect(shorka?.channels.indices).toEqual([2]);
    expect(shorka?.expanded).toEqual(['шорка']);
    expect(query(index, { owner: 'search', sessionId: 1, query: 'shorka', limit: 10, includeCatalog: true })?.moreWhenSettled).toBe(true);
    expect(shorka?.moreWhenSettled).toBeUndefined();
    expect(query(index, { owner: 'search', sessionId: 1, query: 'zorb', limit: 10, includeCatalog: true })?.expanded).toBeUndefined();
  });

  it('says a settled ranking adds nothing for a Latin query when no list uses Cyrillic', () => {
    const index = new SearchWorkerIndex();
    post(index, 1, { channels: [['Alpha', 'News']], programmes: [['Bravo Report', 'News']], movies: [], series: [] });
    expect(query(index, { owner: 'search', sessionId: 1, query: 'zorb', limit: 10, includeCatalog: true })?.moreWhenSettled).toBeUndefined();
    expect(query(index, { owner: 'search', sessionId: 1, query: 'kids', limit: 10, includeCatalog: true })?.moreWhenSettled).toBe(true);
  });
});
