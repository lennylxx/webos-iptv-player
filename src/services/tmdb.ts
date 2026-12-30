import type { TmdbLanguage } from '../types';
import { StorageService } from './storage-service';
import { fetchWithTimeout, FetchTextError } from '../utils/fetch-helper';
import { createLogger } from '../utils/logger';
import { cleanSearchTitle } from './subtitle-search/title-cleanup';

const log = createLogger('Tmdb');

const API = 'https://api.themoviedb.org/3';
// Playback never waits on it: a late answer only switches the audio then.
export const TMDB_TIMEOUT_MS = 4000;

export type TmdbKind = 'movie' | 'tv';

const pending = new Map<string, Promise<TmdbLanguage | null>>();

function cacheKey(kind: TmdbKind, id: string): string {
  return `${kind}:${id}`;
}

export function cachedOriginalLanguage(kind: TmdbKind, id: string): TmdbLanguage | undefined {
  return StorageService.getTmdbLanguage(cacheKey(kind, id));
}

// A read access token is a JWT; an API key goes in the query.
function request(path: string, query: Record<string, string>, key: string): { url: string; init: RequestInit } {
  const bearer = /^eyJ/.test(key);
  const params = Object.keys(query).map(name => `${name}=${encodeURIComponent(query[name])}`);
  if (!bearer) params.push(`api_key=${encodeURIComponent(key)}`);
  const url = `${API}${path}${params.length ? `?${params.join('&')}` : ''}`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (bearer) headers.Authorization = `Bearer ${key}`;
  return { url, init: { headers } };
}

function fail(kind: TmdbKind, err: unknown): number {
  const status = err instanceof FetchTextError ? err.status : 0;
  const reason = status === 401 ? 'key' : status === 404 ? 'not_found' : status ? 'http' : 'network';
  log.warn('Original language lookup failed', 'event=tmdb.language.failed', `kind=${kind}`,
    `reason=${reason}`, `status=${String(status)}`);
  return status;
}

async function fetchJson(path: string, query: Record<string, string>, key: string): Promise<Record<string, unknown>> {
  const { url, init } = request(path, query, key);
  const raw: unknown = await (await fetchWithTimeout(url, init, TMDB_TIMEOUT_MS)).json();
  return raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
}

/** Letters and digits only, accents and case folded: "Kardeşliğin Ötesi" = "Kardesligin Otesi". */
export function comparableTitle(title: string): string {
  return title.toLowerCase().replace(/ı/g, 'i').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\u00c0-\uffff]+/g, ' ').trim();
}

/** The title and year a catalog name searches TMDB with. */
export function searchTitle(name: string, year = 0): { title: string; year: number } {
  const clean = cleanSearchTitle(name);
  // A provider may close a name with a bare year: "Title 2025".
  const bare = /^(.+?)\s+((?:19|20)\d{2})$/.exec(clean.title);
  return bare
    ? { title: bare[1], year: year || clean.year || Number(bare[2]) }
    : { title: clean.title, year: year || clean.year };
}

function countries(body: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === 'string' && /^[a-z]{2}$/i.test(value) && out.indexOf(value.toUpperCase()) < 0) {
      out.push(value.toUpperCase());
    }
  };
  if (Array.isArray(body.origin_country)) body.origin_country.forEach(add);
  if (Array.isArray(body.production_countries)) {
    body.production_countries.forEach(item => add((item as { iso_3166_1?: unknown } | null)?.iso_3166_1));
  }
  return out;
}

/** The title's original language, from the cache or TMDB; null when it can't tell. */
export function lookupOriginalLanguage(kind: TmdbKind, id: string, key: string): Promise<TmdbLanguage | null> {
  if (!/^\d+$/.test(id) || !key) return Promise.resolve(null);
  return cachedLookup(cacheKey(kind, id), async () => {
    try {
      const body = await fetchJson(`/${kind}/${id}`, {}, key);
      const lang = typeof body.original_language === 'string' ? body.original_language.trim().toLowerCase() : '';
      return { lang, countries: countries(body) };
    } catch (err) {
      // TMDB has no such title: asking again won't change that.
      return fail(kind, err) === 404 ? { lang: '', countries: [] } : null;
    }
  });
}

function searchKey(kind: TmdbKind, title: string, year: number): string {
  return `search:${kind}:${comparableTitle(title)}:${year || ''}`;
}

export function cachedTitleLanguage(kind: TmdbKind, title: string, year: number): TmdbLanguage | undefined {
  return StorageService.getTmdbLanguage(searchKey(kind, title, year));
}

function releaseYear(result: Record<string, unknown>): number {
  const date = result.first_air_date ?? result.release_date;
  return typeof date === 'string' ? Number(date.slice(0, 4)) || 0 : 0;
}

/** For a title the panel gives no TMDB id: the most popular result whose
 *  name, in the app's language or the original, is the title, in its year
 *  when the name gives one. Anything less certain is no answer. */
export function lookupOriginalLanguageByTitle(
  kind: TmdbKind,
  title: string,
  year: number,
  key: string,
  locale: string,
): Promise<TmdbLanguage | null> {
  const wanted = comparableTitle(title);
  if (!wanted || !key) return Promise.resolve(null);
  return cachedLookup(searchKey(kind, title, year), async () => {
    try {
      const body = await fetchJson(`/search/${kind}`, { query: title, language: locale, include_adult: 'false' }, key);
      const results = Array.isArray(body.results) ? body.results as Array<Record<string, unknown>> : [];
      const match = results.find(result => {
        const names = [result.name, result.title, result.original_name, result.original_title];
        if (!names.some(name => typeof name === 'string' && comparableTitle(name) === wanted)) return false;
        const released = releaseYear(result);
        return !year || !released || Math.abs(released - year) <= 1;
      });
      const id = match && (typeof match.id === 'number' || typeof match.id === 'string') ? String(match.id) : '';
      if (!id) return { lang: '', countries: [] };
      // The details name the production countries a search result may lack.
      const found = await lookupOriginalLanguage(kind, id, key);
      return found ?? null;
    } catch (err) {
      fail(kind, err);
      return null;
    }
  });
}

// One request per title at a time; an answer, or TMDB knowing none, is kept.
function cachedLookup(name: string, run: () => Promise<TmdbLanguage | null>): Promise<TmdbLanguage | null> {
  const cached = StorageService.getTmdbLanguage(name);
  if (cached) return Promise.resolve(cached.lang ? cached : null);
  const running = pending.get(name);
  if (running) return running;
  const lookup = run().then(result => {
    pending.delete(name);
    if (result) StorageService.setTmdbLanguage(name, result);
    return result && result.lang ? result : null;
  });
  pending.set(name, lookup);
  return lookup;
}
