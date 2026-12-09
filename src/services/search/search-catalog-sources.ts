import type { PlaylistEntry, SeriesItem, VodItem } from '../../types';
import type { SearchCacheRecord } from '../../workers/tasks';
import {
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

interface CatalogLoad {
  accountId: string;
  controller: AbortController;
  promise: Promise<CatalogSources>;
}

// The catalog load each search client runs, for one account at a time.
const loads = new WeakMap<object, CatalogLoad>();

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
    pageLoadGate: CatalogGate,
  ) => Promise<SearchCacheRecord | null>,
  load: (account: PlaylistEntry, signal: AbortSignal) => Promise<T[]>,
  // A list landing on this thread holds it for seconds, so it waits for this.
  pageLoadGate: CatalogGate,
): Promise<CatalogSourceLoad<T>> {
  const record = await sync(account, signal, pageLoadGate);
  if (record) return { record, data: null };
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
    fetch: (signal: AbortSignal) => Promise<CatalogSources>,
  ): Promise<CatalogSources> {
    const running = loads.get(client);
    if (running?.accountId === account.id) return running.promise;
    const controller = new AbortController();
    const load: CatalogLoad = { accountId: account.id, controller, promise: fetch(controller.signal) };
    loads.set(client, load);
    const done = (): void => {
      if (loads.get(client) === load) loads.delete(client);
    };
    load.promise.then(done, done);
    return load.promise;
  },

  // The client still runs the load `signal` belongs to.
  current(client: object, signal: AbortSignal): boolean {
    return loads.get(client)?.controller.signal === signal;
  },

  loadingOther(client: object, accountId: string | undefined): boolean {
    const load = loads.get(client);
    return !!load && load.accountId !== accountId;
  },

  abort(client: object): void {
    loads.get(client)?.controller.abort();
    loads.delete(client);
  },

  download(
    account: PlaylistEntry,
    signal: AbortSignal,
    gate: CatalogGate,
  ): Promise<[CatalogLoadResult<CatalogSourceLoad<VodItem>>, CatalogLoadResult<CatalogSourceLoad<SeriesItem>>]> {
    return Promise.all([
      captureCatalogLoad(loadCatalogSource(account, signal, syncAllVodStreams, loadAllVodStreams, gate)),
      captureCatalogLoad(loadCatalogSource(account, signal, syncAllSeries, loadAllSeries, gate)),
    ]);
  },

  sync(
    source: 'movies' | 'series',
    account: PlaylistEntry,
    signal: AbortSignal,
    gate: CatalogGate,
  ): Promise<SearchCacheRecord | null> {
    return (source === 'movies' ? syncAllVodStreams : syncAllSeries)(account, signal, gate);
  },

  loadMovies(account: PlaylistEntry, signal: AbortSignal): Promise<VodItem[]> {
    return loadAllVodStreams(account, signal);
  },

  loadSeries(account: PlaylistEntry, signal: AbortSignal): Promise<SeriesItem[]> {
    return loadAllSeries(account, signal);
  },
};
