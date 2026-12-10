import type { PlaylistEntry, SeriesItem, VodItem } from '../../types';
import type { SearchCacheRecord } from '../../workers/tasks';
import {
  forgetAdoptedList,
  isPartialCatalogList,
  loadAllSeries,
  loadAllVodStreams,
  syncAllSeries,
  syncAllVodStreams,
} from '../xtream-catalog';

export type CatalogLoadResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: unknown };

export interface CatalogSources {
  movies: boolean;
  series: boolean;
}

export type CatalogSourceLoad<T> = { record: SearchCacheRecord; data: null } | { record: null; data: T[] };

type CatalogGate = () => Promise<void>;

/** A catalog the worker could not take as a record, where no page load stands in. */
export class CatalogUnavailable extends Error {
  constructor(readonly reason: string) {
    super(`catalog unavailable: ${reason}`);
  }
}

export type CatalogKind = 'movies' | 'series';

export interface CatalogLoadEach {
  promise: Promise<CatalogSources>;
  // Each list as soon as it is in, for a client that indexes the two apart.
  movies: Promise<boolean>;
  series: Promise<boolean>;
}

interface CatalogLoad extends CatalogLoadEach {
  accountId: string;
  controller: AbortController;
}

// The catalog load each search client runs, for one account at a time.
const loads = new WeakMap<object, CatalogLoad>();
// The client's loads that have finished, whose signals still lend a stale
// list's refresh the page fallback until abort().
const settled = new WeakMap<object, { accountId: string; controller: AbortController }[]>();

function captureCatalogLoad<T>(promise: Promise<T>): Promise<CatalogLoadResult<T>> {
  return promise.then(
    (data) => ({ ok: true, data }),
    (error: unknown) => ({ ok: false, error }),
  );
}

// The synced record when the worker can hold the catalog, else the list.
async function loadCatalogSource<T>(
  account: PlaylistEntry,
  signal: AbortSignal,
  sync: (
    account: PlaylistEntry,
    signal: AbortSignal,
    pageLoadGate?: CatalogGate | null,
  ) => Promise<SearchCacheRecord | null>,
  load: (account: PlaylistEntry, signal: AbortSignal) => Promise<T[]>,
  // A list landing on this thread holds it for seconds, so it waits for this.
  pageLoadGate: CatalogGate,
  pageLoad: boolean,
): Promise<CatalogSourceLoad<T>> {
  const record = await sync(account, signal, pageLoad ? pageLoadGate : null);
  if (record) return { record, data: null };
  if (!pageLoad) throw new CatalogUnavailable('not_synced');
  await pageLoadGate();
  return { record: null, data: await load(account, signal) };
}

// The whole catalogs a search indexes, loaded once per account and cached.
export const SearchCatalogSources = {
  // A reopen shares the client's load in flight; only abort() or a load of
  // another account replaces it, so a stale load can't clobber the current one.
  load(
    client: object,
    account: PlaylistEntry,
    fetch: (signal: AbortSignal, landed: (kind: CatalogKind, ok: boolean) => void) => Promise<CatalogSources>,
  ): Promise<CatalogSources> {
    return this.loadEach(client, account, fetch).promise;
  },

  // As load(), with each list's outcome apart: a client joining the load in
  // flight learns at once of a list already in.
  loadEach(
    client: object,
    account: PlaylistEntry,
    fetch: (signal: AbortSignal, landed: (kind: CatalogKind, ok: boolean) => void) => Promise<CatalogSources>,
  ): CatalogLoadEach {
    const running = loads.get(client);
    if (running?.accountId === account.id) return running;
    const controller = new AbortController();
    const resolvers: Partial<Record<CatalogKind, (ok: boolean) => void>> = {};
    const movies = new Promise<boolean>((resolve) => { resolvers.movies = resolve; });
    const series = new Promise<boolean>((resolve) => { resolvers.series = resolve; });
    const landed = (kind: CatalogKind, ok: boolean): void => resolvers[kind]!(ok);
    const promise = fetch(controller.signal, landed);
    promise.then((sources) => {
      landed('movies', sources.movies);
      landed('series', sources.series);
    }, () => {
      landed('movies', false);
      landed('series', false);
    });
    const load: CatalogLoad = { accountId: account.id, controller, promise, movies, series };
    loads.set(client, load);
    const done = (): void => {
      if (loads.get(client) !== load) return;
      loads.delete(client);
      if (!controller.signal.aborted) {
        const finished = settled.get(client);
        const entry = { accountId: account.id, controller };
        if (finished) finished.push(entry);
        else settled.set(client, [entry]);
      }
    };
    load.promise.then(done, done);
    return load;
  },

  // The client still runs the load `signal` belongs to.
  current(client: object, signal: AbortSignal): boolean {
    return loads.get(client)?.controller.signal === signal;
  },

  loading(client: object, accountId: string): boolean {
    return loads.get(client)?.accountId === accountId;
  },

  loadingOther(client: object, accountId: string | undefined): boolean {
    const load = loads.get(client);
    return !!load && load.accountId !== accountId;
  },

  // `running` stops only the load in flight: a reload after one list's
  // refresh must not withdraw what the finished loads lent the other's.
  abort(client: object, running = false): void {
    loads.get(client)?.controller.abort();
    loads.delete(client);
    if (running) return;
    for (const { controller } of settled.get(client) ?? []) controller.abort();
    settled.delete(client);
  },

  // Stops the finished loads lent for an account other than `accountId`.
  abortOtherAccounts(client: object, accountId: string | undefined): void {
    const finished = settled.get(client);
    if (!finished) return;
    const kept = finished.filter(entry => entry.accountId === accountId);
    for (const entry of finished) if (entry.accountId !== accountId) entry.controller.abort();
    if (kept.length) settled.set(client, kept);
    else settled.delete(client);
  },

  // Each list's load apart, so one landing need not wait for the other.
  downloadEach(
    account: PlaylistEntry,
    signal: AbortSignal,
    gate: CatalogGate,
    pageLoad = true,
  ): [Promise<CatalogLoadResult<CatalogSourceLoad<VodItem>>>, Promise<CatalogLoadResult<CatalogSourceLoad<SeriesItem>>>] {
    return [
      captureCatalogLoad(loadCatalogSource(account, signal, syncAllVodStreams, loadAllVodStreams, gate, pageLoad)),
      captureCatalogLoad(loadCatalogSource(account, signal, syncAllSeries, loadAllSeries, gate, pageLoad)),
    ];
  },

  // `pageLoad`: a list the worker can't hold loads on the page instead; without
  // it, that list fails with CatalogUnavailable.
  download(
    account: PlaylistEntry,
    signal: AbortSignal,
    gate: CatalogGate,
    pageLoad = true,
  ): Promise<[CatalogLoadResult<CatalogSourceLoad<VodItem>>, CatalogLoadResult<CatalogSourceLoad<SeriesItem>>]> {
    return Promise.all([
      captureCatalogLoad(loadCatalogSource(account, signal, syncAllVodStreams, loadAllVodStreams, gate, pageLoad)),
      captureCatalogLoad(loadCatalogSource(account, signal, syncAllSeries, loadAllSeries, gate, pageLoad)),
    ]);
  },

  sync(
    source: 'movies' | 'series',
    account: PlaylistEntry,
    signal: AbortSignal,
    gate: CatalogGate | null,
  ): Promise<SearchCacheRecord | null> {
    return (source === 'movies' ? syncAllVodStreams : syncAllSeries)(account, signal, gate);
  },

  // The worker may have let go of a list it kept without a cache write.
  forgetHeld(source: 'movies' | 'series', account: PlaylistEntry): void {
    forgetAdoptedList(`${account.id}|${source === 'movies' ? 'vod_all' : 'series_all'}`);
  },

  loadMovies(account: PlaylistEntry, signal: AbortSignal): Promise<VodItem[]> {
    return loadAllVodStreams(account, signal);
  },

  loadSeries(account: PlaylistEntry, signal: AbortSignal): Promise<SeriesItem[]> {
    return loadAllSeries(account, signal);
  },

  // A list loaded on the page that misses categories, which may hold named ones.
  partial(list: object): boolean {
    return isPartialCatalogList(list);
  },
};
