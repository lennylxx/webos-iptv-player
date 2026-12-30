import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TmdbLanguage } from '../types';

const { store, warn } = vi.hoisted(() => ({ store: new Map<string, TmdbLanguage>(), warn: vi.fn() }));
vi.mock('./storage-service', () => ({
  StorageService: {
    getTmdbLanguage: vi.fn((key: string) => store.get(key)),
    setTmdbLanguage: vi.fn((key: string, value: TmdbLanguage) => { store.set(key, value); }),
  },
}));

vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn, debug: vi.fn(), error: vi.fn() }),
}));

import {
  comparableTitle,
  lookupOriginalLanguage,
  lookupOriginalLanguageByTitle,
  searchTitle,
} from './tmdb';

const KEY = 'k1';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.e30.x';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function requested(call: number): { url: string; headers: Record<string, string> } {
  const [url, init] = vi.mocked(globalThis.fetch).mock.calls[call] as [string, RequestInit];
  return { url, headers: (init.headers ?? {}) as Record<string, string> };
}

beforeEach(() => {
  vi.restoreAllMocks();
  store.clear();
  warn.mockClear();
});

describe('lookupOriginalLanguage', () => {
  it('reads the language and countries of a series, then answers from the cache', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(json({ original_language: 'fr', origin_country: ['FR'] }));
    await expect(lookupOriginalLanguage('tv', '101', KEY)).resolves.toEqual({ lang: 'fr', countries: ['FR'] });
    expect(requested(0).url).toBe('https://api.themoviedb.org/3/tv/101?api_key=k1');
    await expect(lookupOriginalLanguage('tv', '101', KEY)).resolves.toEqual({ lang: 'fr', countries: ['FR'] });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sends a read access token as a bearer header', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({
      original_language: 'pt', production_countries: [{ iso_3166_1: 'BR' }],
    }));
    await expect(lookupOriginalLanguage('movie', '7', TOKEN)).resolves.toEqual({ lang: 'pt', countries: ['BR'] });
    const { url, headers } = requested(0);
    expect(url).toBe('https://api.themoviedb.org/3/movie/7');
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('asks once while a lookup runs', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ original_language: 'de' }));
    const [a, b] = await Promise.all([lookupOriginalLanguage('tv', '5', KEY), lookupOriginalLanguage('tv', '5', KEY)]);
    expect(a).toEqual(b);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('remembers that TMDB has no such title, but retries a rejected key', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({}, 404));
    await expect(lookupOriginalLanguage('tv', '9', KEY)).resolves.toBeNull();
    await expect(lookupOriginalLanguage('tv', '9', KEY)).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Original language lookup failed', 'event=tmdb.language.failed',
      'kind=tv', 'reason=not_found', 'status=404');

    fetch.mockResolvedValue(json({}, 401));
    await expect(lookupOriginalLanguage('movie', '3', KEY)).resolves.toBeNull();
    await expect(lookupOriginalLanguage('movie', '3', KEY)).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenLastCalledWith('Original language lookup failed', 'event=tmdb.language.failed',
      'kind=movie', 'reason=key', 'status=401');
  });

  it('asks nothing without a key or a numeric id', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    await expect(lookupOriginalLanguage('tv', '101', '')).resolves.toBeNull();
    await expect(lookupOriginalLanguage('tv', 'tt1', KEY)).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('lookupOriginalLanguageByTitle', () => {
  it('takes the result whose name in the app language is the title, accents aside', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ results: [
        { id: 1, name: 'Alpha Bravo', original_name: 'Alpha Bravo', first_air_date: '2020-01-01' },
        { id: 2, name: 'Çharlie Ötesi', original_name: 'Charlie Beyond', first_air_date: '2021-01-01' },
      ] }))
      .mockResolvedValueOnce(json({ original_language: 'es', origin_country: ['ES'] }));
    await expect(lookupOriginalLanguageByTitle('tv', 'Charlie Otesi', 0, KEY, 'l1'))
      .resolves.toEqual({ lang: 'es', countries: ['ES'] });
    expect(requested(0).url)
      .toBe('https://api.themoviedb.org/3/search/tv?query=Charlie%20Otesi&language=l1&include_adult=false&api_key=k1');
    expect(requested(1).url).toBe('https://api.themoviedb.org/3/tv/2?api_key=k1');
    await lookupOriginalLanguageByTitle('tv', 'Charlie Otesi', 0, KEY, 'l1');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('matches the original name too, and keeps to the year a name gives', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ results: [
        { id: 3, title: 'Delta', original_title: 'Delta', release_date: '1990-05-01' },
        { id: 4, title: 'Echo', original_title: 'Delta', release_date: '2025-05-01' },
      ] }))
      .mockResolvedValueOnce(json({ original_language: 'it' }));
    await expect(lookupOriginalLanguageByTitle('movie', 'Delta', 2025, KEY, 'l1'))
      .resolves.toEqual({ lang: 'it', countries: [] });
    expect(requested(1).url).toBe('https://api.themoviedb.org/3/movie/4?api_key=k1');
  });

  it('gives no answer for a result that is not the title, and keeps that', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(json({ results: [{ id: 5, name: 'Foxtrot Returns', original_name: 'Foxtrot Returns' }] }));
    await expect(lookupOriginalLanguageByTitle('tv', 'Foxtrot', 0, KEY, 'l1')).resolves.toBeNull();
    await expect(lookupOriginalLanguageByTitle('tv', 'Foxtrot', 0, KEY, 'l1')).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('asks again after a failed search', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));
    await expect(lookupOriginalLanguageByTitle('tv', 'Golf', 0, KEY, 'l1')).resolves.toBeNull();
    await expect(lookupOriginalLanguageByTitle('tv', 'Golf', 0, KEY, 'l1')).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith('Original language lookup failed', 'event=tmdb.language.failed',
      'kind=tv', 'reason=network', 'status=0');
  });
});

describe('titles', () => {
  it('folds case, accents and the dotless i', () => {
    expect(comparableTitle('Kardeşliğin  ÖTESİ!')).toBe(comparableTitle('kardesligin otesi'));
    expect(comparableTitle('Işık')).toBe('isik');
  });

  it('takes the year off a catalog name', () => {
    expect(searchTitle('Alpha Bravo 2025')).toEqual({ title: 'Alpha Bravo', year: 2025 });
    expect(searchTitle('|EN| Alpha (2019) 4K')).toEqual({ title: 'Alpha', year: 2019 });
    expect(searchTitle('Alpha', 2001)).toEqual({ title: 'Alpha', year: 2001 });
  });
});
