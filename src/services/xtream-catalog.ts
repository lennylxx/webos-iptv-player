import type { PlaylistEntry, VodCategory, VodItem, VodInfo, SeriesCategory, SeriesItem, SeriesInfo } from '../types';
import {
  createXtreamClient,
  isXtreamRequestCancelled,
  XtreamRequestError,
  type SyncCatalogOptions,
  type SyncedCatalog,
  type WholeCatalogOptions,
} from './xtream-client';
import {
  catalogCacheGeneration,
  getCachedCatalog,
  getCachedCatalogMetadata,
  setCachedCatalog,
  setCachedCatalogState,
  type CachedCatalogMetadata,
  type CatalogCompanion,
  type CatalogRenewal,
  type CatalogListState,
} from './idb-cache';
import { CATALOG_STORE } from './idb-schema';
import { wholeCatalogKey } from './catalog-chunks';
import { heldRecord, releaseHeldRecord, type HeldRecord } from './held-records';
import type { SearchCacheRecord } from '../workers/tasks';
import { sameCatalogItems } from '../utils/catalog-items';
import { CONFIG } from '../config';
import { createLogger } from '../utils/logger';
import { StorageService } from './storage-service';

const log = createLogger('Catalog');

// Per-account cached catalog access. Categories are cheap and fetched up front;
// streams are fetched per category on demand. Each result is cached in
// IndexedDB (keyed `${accountId}|action[|param]`). Expired lists are served
// at once and refreshed in the background; expired details are re-fetched
// first. Failed re-fetches keep stale data; successful empty item lists clear it.

function clientFor(a: PlaylistEntry) {
  return createXtreamClient(
    { baseUrl: a.url, username: a.xtream!.username, password: a.xtream!.password },
    a.id,
  );
}

function fresh(timestamp: number): boolean {
  return Date.now() - timestamp < StorageService.getXtreamCatalogRefreshIntervalMs();
}

function listExpiresAt(cached: CachedCatalogMetadata): number {
  if (cached.state && !cached.state.complete) return cached.state.refreshAfter;
  return Math.min(
    (cached.state?.freshSince ?? cached.timestamp)
      + StorageService.getXtreamCatalogRefreshIntervalMs(),
    cached.state?.refreshAfter ?? Infinity,
  );
}

async function wholeCatalogMetadata(key: string): Promise<CachedCatalogMetadata | null> {
  const cached = await getCachedCatalogMetadata(key);
  return cached?.state ? cached : null;
}

export async function getSearchCatalogExpiresAt(
  accountId: string,
): Promise<number | null> {
  const keys = [`${accountId}|vod_all`, `${accountId}|series_all`];
  const [vod, series] = await Promise.all(keys.map(async (key) => {
    const cached = await wholeCatalogMetadata(key);
    const kept = adoptedList(key, cached);
    return kept ? kept.until : cached ? listExpiresAt(cached) : null;
  }));
  if (vod === null || series === null) return null;
  return Math.min(vod, series);
}

function resourceFor(key: string): string {
  return key.split('|')[1] || 'unknown';
}

function ensureActive(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new XtreamRequestError('cancelled', 'Xtream request was cancelled');
  }
}

function ensureCatalogActive(generation: number, signal?: AbortSignal): void {
  ensureActive(signal);
  if (generation !== catalogCacheGeneration()) {
    throw new XtreamRequestError('cancelled', 'Catalog cache was cleared');
  }
}

interface CatalogListResult<T> {
  /** For a list kept in the worker, an empty stand-in that caches it. */
  data: T[];
  /** Item count when `data` is a stand-in. */
  count?: number;
  state?: CatalogListState;
  unchanged?: boolean;
  /** Its categories, fetched for it and written with it. */
  categories?: PendingList;
}

// A cached list's version; `data` only when the caller loaded the list.
type CatalogSnapshot<T> = CachedCatalogMetadata & { data?: T[] };

// The list a refresh compares against, read only once it needs it: a refresh
// waiting in the queue holds no catalog. `required`: a fallback fills titles
// in from it, so a list evicted or rewritten since fails the refresh rather
// than publish a catalog missing them.
type PreviousList<T> = (required?: boolean) => Promise<T[] | undefined>;

class PreviousCatalogGone extends Error {
  constructor() {
    super('The catalog a refresh falls back to is no longer cached');
  }
}

const previousGone = (): Promise<never> => Promise.reject(new PreviousCatalogGone());

function previousList<T>(key: string, cached: CatalogSnapshot<T> | undefined): PreviousList<T> | undefined {
  if (!cached) return undefined;
  const data = cached.data;
  if (data) return () => Promise.resolve(data);
  let read: Promise<T[] | undefined> | null = null;
  return (required = false) => {
    if (!read) {
      read = getCachedCatalog<T[]>(key).then(loaded => (
        loaded?.state && loaded.timestamp === cached.timestamp ? loaded.data : undefined
      ));
    }
    return required ? read.then(old => old ?? previousGone()) : read;
  };
}

type RefetchList<T> = (
  signal?: AbortSignal,
  cached?: CatalogSnapshot<T>,
) => Promise<T[] | CatalogListResult<T>>;

function listResult<T>(result: T[] | CatalogListResult<T>): CatalogListResult<T> {
  return Array.isArray(result) ? { data: result } : result;
}

function listCount(result: CatalogListResult<unknown>): number {
  return result.count ?? result.data.length;
}

function storeList<T>(
  key: string,
  result: CatalogListResult<T>,
  refused?: (held: HeldRecord, timestamp: number) => Promise<void>,
): Promise<number | null> {
  const ttl = StorageService.getXtreamCatalogRefreshIntervalMs();
  const companion = result.categories;
  if (companion && !companion.settled && !companion.renewal) {
    return setCachedCatalog(key, result.data, ttl, result.state, refused, { companion });
  }
  if (refused) return setCachedCatalog(key, result.data, ttl, result.state, refused);
  return result.state
    ? setCachedCatalog(key, result.data, ttl, result.state)
    : setCachedCatalog(key, result.data, ttl);
}

// A whole catalog's freshly fetched categories wait for its write, so one
// transaction stores both, or renews both when neither changed; meanwhile
// they serve whoever reads them.
interface PendingList extends CatalogCompanion {
  generation: number;
  done?: boolean;
  /** Unchanged from the cached list, which only needs this renewal. */
  renewal?: CatalogRenewal;
}

const pendingLists = new Map<string, PendingList>();

function pendingList(key: string, generation: number): PendingList | null {
  const pending = pendingLists.get(key);
  return pending && pending.generation === generation ? pending : null;
}

// Writes a pending list alone unless it went with its catalog; the cache
// clearing since drops it.
async function settlePendingList(pending: PendingList | undefined): Promise<void> {
  if (!pending || pending.done) return;
  pending.done = true;
  try {
    if (pending.generation !== catalogCacheGeneration()) return;
    if (pending.settled) {
      if (pending.settled === 'written') notifyListWritten(pending.key);
      return;
    }
    const { renewal } = pending;
    if (renewal && (renewal.renewed || await setCachedCatalogState(
      renewal.key, renewal.timestamp, renewal.state, StorageService.getXtreamCatalogRefreshIntervalMs(),
    ))) return;
    // Renewing found the list gone or replaced: write it, unless a newer one is cached.
    if (pending.generation !== catalogCacheGeneration()) return;
    const stored = await setCachedCatalog(
      pending.key, pending.data, StorageService.getXtreamCatalogRefreshIntervalMs(),
      undefined, undefined, { timestamp: pending.timestamp },
    );
    if (stored !== null && pending.generation === catalogCacheGeneration()) notifyListWritten(pending.key);
  } catch (error) {
    log.debug('Pending list write failed', pending.key, error);
  } finally {
    if (pendingLists.get(pending.key) === pending) pendingLists.delete(pending.key);
  }
}

/** A whole catalog that only per-category loads on the page could fetch, which the caller forbade. */
export class WholeCatalogUnavailable extends Error {
  constructor() {
    super('whole catalog request failed');
  }
}

// Lists the worker kept when their cache write was refused, by key: a sync
// serves one instead of downloading it again while it is unexpired, the
// worker still holds it, and it is newer than the cached record.
const adoptedLists = new Map<string, { generation: number; timestamp: number; until: number; held: () => boolean }>();

function adoptedList(key: string, cached: CachedCatalogMetadata | null): { timestamp: number; until: number } | null {
  const kept = adoptedLists.get(key);
  if (!kept) return null;
  if (kept.generation === catalogCacheGeneration() && kept.held() && Date.now() < kept.until
    && (!cached || kept.timestamp > cached.timestamp)) return kept;
  adoptedLists.delete(key);
  return null;
}

// Keeps the list the worker took when its cache write was refused; false
// when it took none, so nothing replaces what was there.
function keepAdopted(
  key: string,
  generation: number,
  kept: { timestamp: number; held: () => boolean } | null,
  result: CatalogListResult<unknown>,
): boolean {
  if (!kept || generation !== catalogCacheGeneration()) return false;
  // Downloading it again would be refused the same way: the worker ranks the list it holds.
  log.info('Catalog kept in the worker without a cache write', 'event=xtream.catalog.held',
    `resource=${resourceFor(key)}`, `items=${String(listCount(result))}`);
  adoptedLists.set(key, {
    generation,
    timestamp: kept.timestamp,
    // Due as a cached record would be: a list missing categories soon.
    until: listExpiresAt({ timestamp: kept.timestamp, ...(result.state ? { state: result.state } : {}) }),
    held: kept.held,
  });
  return true;
}

// Stores a downloaded list, or has the worker keep it when the cache refuses
// it: null when it is neither.
async function storeOrAdopt<T>(key: string, generation: number, result: CatalogListResult<T>): Promise<number | null> {
  let adopted: { timestamp: number; held: () => boolean } | null = null;
  // Only a list the worker holds can be kept there.
  const timestamp = await (heldRecord(result.data) ? storeList(key, result, async (held, at) => {
    const kept = held.adopt ? await held.adopt(key, at, result.state) : null;
    if (kept) adopted = { timestamp: at, held: kept };
  }) : storeList(key, result));
  if (timestamp !== null) {
    adoptedLists.delete(key);
    return timestamp;
  }
  const kept = adopted as { timestamp: number; held: () => boolean } | null;
  return keepAdopted(key, generation, kept, result) ? kept!.timestamp : null;
}

// A refresh whose per-category load its callers stopped can use no gate lent
// while it cleans up: it runs once more after, for a caller still waiting.
interface QueuedRefresh {
  cancelled: boolean;
  again: (() => void) | null;
}

const queuedRefreshes = new Map<string, QueuedRefresh>();

function cancelQueuedRefresh(key: string): void {
  const queued = queuedRefreshes.get(key);
  if (queued) queued.cancelled = true;
}
const refreshQueue: Array<() => Promise<void>> = [];
let activeRefreshes = 0;

// Large lists can each be tens of megabytes, so stale ones are re-fetched a
// few at a time instead of all at once when Movies, Series, and Search open.
function pumpRefreshQueue(): void {
  while (
    activeRefreshes < CONFIG.XTREAM.BACKGROUND_REFRESH_CONCURRENCY
    && refreshQueue.length
  ) {
    const run = refreshQueue.shift()!;
    activeRefreshes++;
    const done = (): void => {
      activeRefreshes--;
      pumpRefreshQueue();
    };
    run().then(done, done);
  }
}

const refreshListeners: Array<(key: string, changed?: boolean) => void> = [];
const writeListeners: Array<(key: string) => void> = [];

/** Called with the cache key whenever a fetched or refreshed list is stored. */
export function onCatalogListWritten(listener: (key: string) => void): () => void {
  writeListeners.push(listener);
  return () => {
    const index = writeListeners.indexOf(listener);
    if (index >= 0) writeListeners.splice(index, 1);
  };
}

function notifyListWritten(key: string): void {
  for (const listener of writeListeners) listener(key);
}

/** A false second argument means only freshness changed, not the indexed data. */
export function onCatalogListRefreshed(listener: (key: string, changed?: boolean) => void): () => void {
  refreshListeners.push(listener);
  return () => {
    const index = refreshListeners.indexOf(listener);
    if (index >= 0) refreshListeners.splice(index, 1);
  };
}

// Refresh independently of the view. Unchanged catalogs only renew freshness,
// preserving the payload version and its prepared worker index.
function refreshListInBackground<T>(
  key: string,
  // `count`: the size of a list the refresh reads only if it needs it.
  cached: CatalogSnapshot<T> & { count?: number },
  refetch: RefetchList<T>,
  allowEmpty: boolean,
): void {
  const queued = queuedRefreshes.get(key);
  if (queued) {
    if (queued.cancelled) queued.again = () => refreshListInBackground(key, cached, refetch, allowEmpty);
    return;
  }
  const task: QueuedRefresh = { cancelled: false, again: null };
  queuedRefreshes.set(key, task);
  const generation = catalogCacheGeneration();
  refreshQueue.push(async () => {
    let stored = false;
    let categories: PendingList | undefined;
    try {
      if (generation !== catalogCacheGeneration()) return;
      let fetched: T[] | CatalogListResult<T>;
      try {
        fetched = await refetch(undefined, cached);
      } finally {
        // A caller leaving now stops no per-category load; the refresh stays theirs.
        const lent = refreshGates.get(key);
        if (lent) lent.fallback = null;
      }
      const result = listResult(fetched);
      categories = result.categories;
      if (generation !== catalogCacheGeneration()) {
        releaseHeldRecord(result.data);
        return;
      }
      const count = listCount(result);
      if (!count && !result.state && !allowEmpty) {
        log.warn(
          'Catalog refresh was empty; keeping stale data',
          'event=xtream.catalog.stale',
          `resource=${resourceFor(key)}`,
          'reason=empty',
          `items=${cached.data?.length ?? cached.count ?? 'unloaded'}`,
        );
        releaseHeldRecord(result.data);
        return;
      }
      // Search reads completeness from the payload, so a change requires a rewrite.
      if (result.unchanged && result.state && result.state.complete === cached.state?.complete) {
        releaseHeldRecord(result.data);
        const renewal = result.categories?.renewal;
        const ttl = StorageService.getXtreamCatalogRefreshIntervalMs();
        // An unchanged list renews its unchanged categories in the same transaction.
        const accepted = await (renewal
          ? setCachedCatalogState(key, cached.timestamp, result.state, ttl, [renewal])
          : setCachedCatalogState(key, cached.timestamp, result.state, ttl));
        stored = accepted;
        if (generation !== catalogCacheGeneration()) return;
        if (!accepted) {
          log.debug('Catalog freshness update was not accepted', key);
          return;
        }
        for (const listener of refreshListeners) listener(key, false);
        return;
      }
      const kept = await storeOrAdopt(key, generation, result);
      stored = kept !== null;
      if (generation !== catalogCacheGeneration()) return;
      if (kept === null) {
        log.warn('Catalog refresh could not be kept; keeping stale data', 'event=xtream.catalog.stale',
          `resource=${resourceFor(key)}`, 'reason=not_stored');
        return;
      }
      log.debug('refreshed', key, `(${count})`);
      if (!adoptedLists.has(key)) notifyListWritten(key);
      for (const listener of refreshListeners) listener(key);
    } catch (err) {
      if (generation !== catalogCacheGeneration()) return;
      log.warn(
        'Catalog refresh failed; keeping stale data',
        'event=xtream.catalog.stale',
        `resource=${resourceFor(key)}`,
        'reason=request_failed',
        `items=${cached.data?.length ?? cached.count ?? 'unloaded'}`,
        err,
      );
    } finally {
      await settlePendingList(categories);
      queuedRefreshes.delete(key);
      if (task.cancelled && !stored && task.again && refreshGates.get(key)?.gates.size) task.again();
      else releaseRefreshGates(key);
    }
  });
  pumpRefreshQueue();
}

// Lists cachedList served that miss categories, which a caller may load apart.
const partialLists = new WeakSet<object>();

/** A list loadAllVodStreams / loadAllSeries served is missing categories. */
export function isPartialCatalogList(list: object): boolean {
  return partialLists.has(list);
}

// Serve any cached list at once, re-fetching an expired one in the background;
// only a cold cache waits on the network.
async function cachedList<T>(
  key: string,
  signal: AbortSignal | undefined,
  refetch: RefetchList<T>,
  allowEmpty = false,
): Promise<T[]> {
  const generation = catalogCacheGeneration();
  ensureCatalogActive(generation, signal);
  const pending = pendingList(key, generation);
  if (pending) return pending.data as T[];
  const cached = await getCachedCatalog<T[]>(key);
  ensureCatalogActive(generation, signal);
  if (cached && (cached.state || !wholeCatalogKey(key))) {
    if (Date.now() >= listExpiresAt(cached)) {
      // The refresh reads the list again if it needs it, so none waits in the queue.
      const version: CachedCatalogMetadata & { count: number } = {
        timestamp: cached.timestamp, count: cached.data.length,
      };
      if (cached.state) version.state = cached.state;
      refreshListInBackground(key, version, refetch, allowEmpty);
    }
    log.debug('hit', key, `(${cached.data.length})`);
    if (cached.state?.complete === false) partialLists.add(cached.data);
    return cached.data;
  }
  const result = listResult(await refetch(signal));
  const { data } = result;
  try {
    ensureCatalogActive(generation, signal);
    if (data.length || result.state || allowEmpty) {
      await storeList(key, result);
      log.debug('fetched', key, `(${data.length})`);
      notifyListWritten(key);
      if (result.state?.complete === false) partialLists.add(data);
      return data;
    }
  } finally {
    await settlePendingList(result.categories);
  }
  log.warn(
    'Catalog returned no items and has no cache',
    'event=xtream.catalog.empty',
    `resource=${resourceFor(key)}`,
  );
  return data;
}

// cachedList for a list the worker keeps: the page gets the cached record's
// version, never its items. Null when there is no worker or the list could
// not be cached; the caller then loads the list itself. `gate` lets a failed
// whole request load per category on the page once it resolves; null forbids
// that, and such a caller leaves a stale list's refresh to the others.
async function syncedList<T>(
  key: string,
  signal: AbortSignal | undefined,
  gate: PageLoadGate | null | undefined,
  refetchWith: (gate: PageLoadGate | null | undefined) => RefetchList<T>,
): Promise<SearchCacheRecord | null> {
  const generation = catalogCacheGeneration();
  ensureCatalogActive(generation, signal);
  const cached = await wholeCatalogMetadata(key);
  ensureCatalogActive(generation, signal);
  const adopted = adoptedList(key, cached);
  if (adopted) return { store: CATALOG_STORE, key, timestamp: adopted.timestamp };
  if (cached) {
    if (Date.now() >= listExpiresAt(cached)) {
      // A caller that lets the page load per category lends the refresh its
      // gate, even one already queued, while it waits; without one, only a
      // whole request runs.
      if (gate !== null) lendRefreshGate(key, gate ?? (() => Promise.resolve()), signal);
      refreshListInBackground(key, cached, refetchWith(() => refreshGate(key)), false);
    }
    return { store: CATALOG_STORE, key, timestamp: cached.timestamp };
  }
  return joinColdSync(key, generation, signal, gate, refetchWith);
}

// Resolves once the page may load per category; a signal it resolves with
// stops that load when the callers that allowed it have left.
type PageLoadGate = () => Promise<AbortSignal | void>;

// The gates a list's background refresh may load per category behind, by
// key: those of the callers that lent one and have not left.
interface RefreshGates {
  gates: Set<PageLoadGate>;
  // Wakes a gate wait whenever a caller lends one or leaves.
  wakers: Array<() => void>;
  // The per-category load under way, stopped once the last of them left.
  fallback: AbortController | null;
  // Stops listening for the callers leaving.
  unlisten: Array<() => void>;
}

const refreshGates = new Map<string, RefreshGates>();

function lendRefreshGate(key: string, gate: PageLoadGate, signal: AbortSignal | undefined): void {
  if (signal?.aborted) return;
  let lent = refreshGates.get(key);
  if (!lent) {
    lent = { gates: new Set(), wakers: [], fallback: null, unlisten: [] };
    refreshGates.set(key, lent);
  }
  const entry = lent;
  const own: PageLoadGate = () => gate();
  entry.gates.add(own);
  wakeRefreshGates(entry);
  if (!signal) return;
  const left = (): void => {
    signal.removeEventListener('abort', left);
    if (!entry.gates.delete(own)) return;
    if (!entry.gates.size && entry.fallback) {
      cancelQueuedRefresh(key);
      entry.fallback.abort();
      entry.fallback = null;
    }
    wakeRefreshGates(entry);
  };
  signal.addEventListener('abort', left);
  entry.unlisten.push(() => signal.removeEventListener('abort', left));
}

function wakeRefreshGates(lent: RefreshGates): void {
  for (const waker of lent.wakers.splice(0)) waker();
}

function releaseRefreshGates(key: string): void {
  const lent = refreshGates.get(key);
  if (!lent) return;
  refreshGates.delete(key);
  for (const unlisten of lent.unlisten.splice(0)) unlisten();
  lent.gates.clear();
  wakeRefreshGates(lent);
}

// Resolves with the signal of a per-category load once a caller still
// waiting lets it; with none left, it fails.
async function refreshGate(key: string): Promise<AbortSignal> {
  const lent = refreshGates.get(key);
  const none = (): WholeCatalogUnavailable => {
    cancelQueuedRefresh(key);
    return new WholeCatalogUnavailable();
  };
  if (!lent) throw none();
  for (;;) {
    if (!lent.gates.size || refreshGates.get(key) !== lent) throw none();
    const woken = new Promise<null>(resolve => lent.wakers.push(() => resolve(null)));
    const opened = await Promise.race<PageLoadGate | null>([
      woken,
      ...Array.from(lent.gates, gate => gate().then(() => gate, (error: unknown) => {
        if (lent.gates.has(gate)) throw error;
        return null;
      })),
    ]);
    if (opened && lent.gates.has(opened)) {
      const fallback = new AbortController();
      lent.fallback = fallback;
      return fallback.signal;
    }
  }
}

// One cold download per list and cache generation, whoever asks: it stops
// only once every caller has stopped waiting for it.
interface ColdSync {
  generation: number;
  controller: AbortController;
  callers: number;
  // The callers still waiting that let the page load per category, each with its gate.
  gates: Set<PageLoadGate>;
  // Wakes a gate wait whenever such a caller joins or leaves.
  wakers: Array<() => void>;
  // The per-category load under way, which stops once the last of them left;
  // each attempt has its own, so a caller joining later can start another.
  fallback: AbortController | null;
  // Set once the download is in and being written, which no abort stops.
  committing: boolean;
  // Its per-category load was stopped, so it fails: a caller arriving
  // meanwhile waits for that, then starts another.
  doomed: boolean;
  promise: Promise<SearchCacheRecord | null>;
}

const coldSyncs = new Map<string, ColdSync>();

function joinColdSync<T>(
  key: string,
  generation: number,
  signal: AbortSignal | undefined,
  gate: PageLoadGate | null | undefined,
  refetchWith: (gate: PageLoadGate | null | undefined) => RefetchList<T>,
): Promise<SearchCacheRecord | null> {
  let sync = coldSyncs.get(key);
  if (sync && sync.generation === generation
    && ((sync.controller.signal.aborted && sync.committing) || (sync.doomed && !sync.committing))) {
    // Every caller left once it was in, but its write still lands: serve
    // what it wrote. Or its per-category load was stopped: once that has
    // failed, start another.
    const writing = sync.promise;
    return writing.then(() => undefined, () => undefined)
      .then(() => syncedList(key, signal, gate, refetchWith));
  }
  // A download every caller left is stopping: a new caller starts another.
  if (!sync || sync.generation !== generation || sync.controller.signal.aborted) {
    const controller = new AbortController();
    const gates = new Set<PageLoadGate>();
    // A per-category load waits for a caller still waiting that allows one,
    // and is allowed by that caller's gate alone; with none left, it fails.
    const shared: PageLoadGate = async () => {
      for (;;) {
        if (!gates.size) throw new WholeCatalogUnavailable();
        const woken = new Promise<null>(resolve => started.wakers.push(() => resolve(null)));
        const opened = await Promise.race<PageLoadGate | null>([
          woken,
          ...Array.from(gates, gate => gate().then(() => gate, (error: unknown) => {
            if (gates.has(gate)) throw error;
            return null;
          })),
        ]);
        if (opened && gates.has(opened)) {
          const fallback = new AbortController();
          started.fallback = fallback;
          return fallback.signal;
        }
      }
    };
    const started: ColdSync = {
      generation,
      controller,
      callers: 0,
      gates,
      wakers: [],
      fallback: null,
      committing: false,
      doomed: false,
      promise: Promise.resolve().then(() => syncCold(key, generation, controller.signal, refetchWith(shared), () => {
        started.committing = true;
      })),
    };
    sync = started;
    coldSyncs.set(key, started);
    const done = (): void => {
      if (coldSyncs.get(key) === started) coldSyncs.delete(key);
    };
    started.promise.then(done, done);
  }
  const joined = sync;
  joined.callers++;
  const own: PageLoadGate | null = gate === null ? null : gate ?? (() => Promise.resolve());
  const wake = (): void => {
    for (const waker of joined.wakers.splice(0)) waker();
  };
  if (own) {
    joined.gates.add(own);
    wake();
  }
  return new Promise<SearchCacheRecord | null>((resolve, reject) => {
    let waiting = true;
    const leave = (): void => {
      if (!waiting) return;
      waiting = false;
      signal?.removeEventListener('abort', aborted);
      if (own) {
        joined.gates.delete(own);
        // A caller left waiting, such as the phone's, never loads per category alone.
        if (!joined.gates.size && joined.fallback) {
          joined.fallback.abort();
          joined.fallback = null;
          if (!joined.committing) joined.doomed = true;
        }
        wake();
      }
      joined.callers--;
    };
    const aborted = (): void => {
      leave();
      if (!joined.callers) joined.controller.abort();
      try {
        ensureActive(signal);
      } catch (error) {
        reject(error);
      }
    };
    if (signal?.aborted) {
      aborted();
      return;
    }
    signal?.addEventListener('abort', aborted);
    joined.promise.then((ref) => {
      if (!waiting) return;
      leave();
      resolve(ref);
    }, (error: unknown) => {
      if (!waiting) return;
      leave();
      reject(error);
    });
  });
}

// A list's whole download, run once for every caller waiting on it.
async function syncCold<T>(
  key: string,
  generation: number,
  signal: AbortSignal,
  refetch: RefetchList<T>,
  committing: () => void,
): Promise<SearchCacheRecord | null> {
  const result = listResult(await refetch(signal));
  try {
    return await storeCold(key, generation, signal, result, committing);
  } finally {
    await settlePendingList(result.categories);
  }
}

async function storeCold<T>(
  key: string,
  generation: number,
  signal: AbortSignal,
  result: CatalogListResult<T>,
  committing: () => void,
): Promise<SearchCacheRecord | null> {
  try {
    ensureCatalogActive(generation, signal);
  } catch (error) {
    releaseHeldRecord(result.data);
    throw error;
  }
  committing();
  if (!listCount(result) && !result.state) {
    log.warn(
      'Catalog returned no items and has no cache',
      'event=xtream.catalog.empty',
      `resource=${resourceFor(key)}`,
    );
    releaseHeldRecord(result.data);
    return null;
  }
  const stored = await storeOrAdopt(key, generation, result);
  if (stored === null) return null;
  if (adoptedLists.has(key)) return { store: CATALOG_STORE, key, timestamp: stored };
  log.debug('synced', key, `(${listCount(result)})`);
  notifyListWritten(key);
  return { store: CATALOG_STORE, key, timestamp: stored };
}

/** Forgets a list the worker kept without a cache write, which it may have let go of since. */
export function forgetAdoptedList(key: string): void {
  adoptedLists.delete(key);
}

// Single-object variant of cachedList: caches a truthy result, otherwise serves
// the stale copy (or null) on an empty/failed re-fetch.
async function cachedItem<T>(
  key: string,
  signal: AbortSignal | undefined,
  refetch: () => Promise<T | null>,
): Promise<T | null> {
  ensureActive(signal);
  const cached = await getCachedCatalog<T>(key);
  ensureActive(signal);
  if (cached && fresh(cached.timestamp)) { log.debug('hit', key); return cached.data; }
  let data: T | null;
  try {
    data = await refetch();
  } catch (err) {
    if (isXtreamRequestCancelled(err)) throw err;
    if (cached) {
      log.warn(
        'Catalog detail refresh failed; serving stale data',
        'event=xtream.catalog.stale',
        `resource=${resourceFor(key)}`,
        'reason=request_failed',
        err,
      );
      return cached.data;
    }
    throw err;
  }
  ensureActive(signal);
  if (data) {
    await setCachedCatalog(key, data, StorageService.getXtreamCatalogRefreshIntervalMs());
    log.debug('fetched', key);
    return data;
  }
  if (cached) {
    log.warn(
      'Catalog detail refresh was empty; serving stale data',
      'event=xtream.catalog.stale',
      `resource=${resourceFor(key)}`,
      'reason=empty',
    );
    return cached.data;
  }
  log.warn(
    'Catalog detail returned no item and has no cache',
    'event=xtream.catalog.empty',
    `resource=${resourceFor(key)}`,
  );
  return null;
}

export function loadVodCategories(
  account: PlaylistEntry,
  signal?: AbortSignal,
): Promise<VodCategory[]> {
  return cachedList(
    `${account.id}|vod_categories`,
    signal,
    requestSignal => clientFor(account).getVodCategories(requestSignal),
  );
}

export function loadVodStreams(
  account: PlaylistEntry,
  categoryId: string,
  signal?: AbortSignal,
): Promise<VodItem[]> {
  return cachedList(
    `${account.id}|vod_streams|${categoryId}`,
    signal,
    requestSignal => clientFor(account).getVodStreams(categoryId, requestSignal),
    true,
  );
}

export function loadVodInfo(
  account: PlaylistEntry,
  vodId: string,
  signal?: AbortSignal,
): Promise<VodInfo | null> {
  return cachedItem(
    `${account.id}|vod_info|${vodId}`,
    signal,
    () => clientFor(account).getVodInfo(vodId, signal),
  );
}

export function loadSeriesCategories(
  account: PlaylistEntry,
  signal?: AbortSignal,
): Promise<SeriesCategory[]> {
  return cachedList(
    `${account.id}|series_categories`,
    signal,
    requestSignal => clientFor(account).getSeriesCategories(requestSignal),
  );
}

export function loadSeries(
  account: PlaylistEntry,
  categoryId: string,
  signal?: AbortSignal,
): Promise<SeriesItem[]> {
  return cachedList(
    `${account.id}|series|${categoryId}`,
    signal,
    requestSignal => clientFor(account).getSeries(categoryId, requestSignal),
    true,
  );
}

export function loadSeriesInfo(
  account: PlaylistEntry,
  seriesId: string,
  signal?: AbortSignal,
): Promise<SeriesInfo | null> {
  return cachedItem(
    `${account.id}|series_info|${seriesId}`,
    signal,
    () => clientFor(account).getSeriesInfo(seriesId, signal),
  );
}

type CatalogPartition<T> =
  | { ok: true; data: T[]; expiresAt: number; pending?: PendingList }
  | { ok: false; data: T[]; available: boolean; error: unknown; deferred: boolean };

interface CatalogLoadContext {
  generation: number;
  signal: AbortSignal | undefined;
  requestSignal: AbortSignal;
  timedOut: () => boolean;
}

const partitionQueue: Array<() => void> = [];
let activePartitions = 0;

function pumpPartitions(): void {
  while (activePartitions < CONFIG.XTREAM.CATALOG_LOAD_CONCURRENCY && partitionQueue.length) {
    partitionQueue.shift()!();
  }
}

function requestPartition<T>(signal: AbortSignal, request: () => Promise<T[]>): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const cancelled = (): void => {
      const index = partitionQueue.indexOf(run);
      if (index >= 0) partitionQueue.splice(index, 1);
      signal.removeEventListener('abort', cancelled);
      reject(new XtreamRequestError('cancelled', 'Catalog request was cancelled'));
    };
    const run = (): void => {
      signal.removeEventListener('abort', cancelled);
      if (signal.aborted) {
        cancelled();
        return;
      }
      activePartitions++;
      const done = (): void => {
        activePartitions--;
        pumpPartitions();
      };
      Promise.resolve().then(request).then(resolve, reject).then(done, done);
    };
    if (signal.aborted) {
      cancelled();
      return;
    }
    signal.addEventListener('abort', cancelled);
    partitionQueue.push(run);
    pumpPartitions();
  });
}

async function fetchPartition<T>(
  key: string,
  context: CatalogLoadContext,
  refetch: (signal?: AbortSignal) => Promise<T[]>,
  previous?: T[] | PreviousList<T>,
  keepStaleOnEmpty = false,
  // Leave a changed list for the caller to write with its catalog.
  defer = false,
): Promise<CatalogPartition<T>> {
  const { generation, signal } = context;
  const ttl = StorageService.getXtreamCatalogRefreshIntervalMs();
  const waiting = pendingList(key, generation);
  if (waiting) return { ok: true, data: waiting.data as T[], expiresAt: waiting.timestamp + ttl };
  const cached = await getCachedCatalog<T[]>(key);
  ensureCatalogActive(generation, signal);
  if (cached && Date.now() < listExpiresAt(cached)) {
    return { ok: true, data: cached.data, expiresAt: listExpiresAt(cached) };
  }
  // The list this falls back to, read only once the request cannot serve.
  const staleData = async (): Promise<T[] | undefined> => {
    if (cached) return cached.data;
    if (typeof previous !== 'function') return previous;
    const old = await previous(true);
    ensureCatalogActive(generation, signal);
    return old;
  };
  const budgetError = (): XtreamRequestError =>
    new XtreamRequestError('timeout', 'Catalog load exceeded its time budget');
  if (context.timedOut()) {
    const stale = await staleData();
    return {
      ok: false, data: stale ?? [], available: stale !== undefined,
      error: budgetError(), deferred: true,
    };
  }
  let data: T[];
  try {
    data = await refetch(context.requestSignal);
    ensureCatalogActive(generation, signal);
    if (keepStaleOnEmpty && !data.length) {
      const stale = await staleData();
      if (stale?.length) {
        log.warn(
          'Catalog refresh was empty; keeping stale data',
          'event=xtream.catalog.stale',
          `resource=${resourceFor(key)}`,
          'reason=empty',
          `items=${stale.length}`,
        );
      }
      throw new XtreamRequestError('request_failed', 'Catalog refresh returned no items');
    }
  } catch (error) {
    ensureCatalogActive(generation, signal);
    const deferred = context.timedOut();
    if (isXtreamRequestCancelled(error) && !deferred) throw error;
    const stale = await staleData();
    return {
      ok: false, data: stale ?? [], available: stale !== undefined,
      error: deferred ? budgetError() : error, deferred,
    };
  }
  const now = Date.now();
  const expiresAt = now + ttl;
  if (defer) {
    // An unchanged list only renews its freshness, with its catalog's.
    const same = !!cached && sameCatalogItems(cached.data as object[], data as object[]);
    const pending: PendingList = {
      key, data: same ? cached!.data : data, timestamp: now, generation,
      ...(same ? {
        renewal: { key, timestamp: cached!.timestamp, state: { complete: true, refreshAfter: expiresAt, freshSince: now } },
      } : {}),
    };
    pendingLists.set(key, pending);
    return { ok: true, data: pending.data as T[], expiresAt, pending };
  }
  await setCachedCatalog(key, data, ttl);
  ensureCatalogActive(generation, signal);
  notifyListWritten(key);
  return { ok: true, data, expiresAt };
}

async function fetchWholeCatalog<T extends { categoryId: string }>(
  accountId: string,
  resource: 'vod_all' | 'series_all',
  signal: AbortSignal | undefined,
  fetchItems: (categoryId: string, signal?: AbortSignal) => Promise<T[]>,
  fetchCategories: (signal?: AbortSignal) => Promise<Array<{ id: string }>>,
  itemId: (item: T) => string,
  previous?: PreviousList<T>,
  fetchAll?: WholeCatalogFetch<T>,
): Promise<CatalogListResult<T>> {
  ensureActive(signal);
  if (fetchAll) {
    const whole = await fetchCatalogInOneRequest(
      accountId, resource, signal, fetchAll, fetchCategories, previous,
    );
    if (whole) return whole;
  }
  const controller = new AbortController();
  const deadline = Date.now() + CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS;
  let expired = false;
  const expire = (): void => {
    expired = true;
    controller.abort();
  };
  const cancel = (): void => controller.abort();
  signal?.addEventListener('abort', cancel);
  const timer = setTimeout(expire, CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS);
  const context: CatalogLoadContext = {
    generation: catalogCacheGeneration(),
    signal,
    requestSignal: controller.signal,
    timedOut: () => {
      if (!expired && Date.now() >= deadline) expire();
      return expired;
    },
  };
  try {
    return await fetchCatalogPartitions(
      accountId, resource, context, fetchItems, fetchCategories, itemId, previous,
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    controller.abort();
  }
}

// One streamed request instead of one per category: thousands of categories
// otherwise take minutes. A panel that can't serve it falls back to
// per-category loads until the catalog's next refresh.
type WholeCatalogFetch<T> = (
  categoryIds: string[],
  signal?: AbortSignal,
  options?: WholeCatalogOptions,
) => Promise<T[] | SyncedCatalog>;

interface WholeList<T> {
  data: T[] | null;
  count: number;
  unchanged?: boolean;
}

async function fetchCatalogInOneRequest<T extends { categoryId: string }>(
  accountId: string,
  resource: 'vod_all' | 'series_all',
  signal: AbortSignal | undefined,
  fetchAll: WholeCatalogFetch<T>,
  fetchCategories: (signal?: AbortSignal) => Promise<Array<{ id: string }>>,
  previous?: PreviousList<T>,
): Promise<CatalogListResult<T> | null> {
  const generation = catalogCacheGeneration();
  const fallbackKey = `${accountId}|${resource}_whole`;
  const fallback = await getCachedCatalog<{ code: string; retryAt?: number }>(fallbackKey);
  ensureCatalogActive(generation, signal);
  if (fallback && fresh(fallback.timestamp)
    && !(typeof fallback.data.retryAt === 'number' && Date.now() >= fallback.data.retryAt)) return null;
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  signal?.addEventListener('abort', cancel);
  const context: CatalogLoadContext = {
    generation,
    signal,
    requestSignal: controller.signal,
    timedOut: () => false,
  };
  const oldCategories = previous ? async (required?: boolean): Promise<Array<{ id: string }> | undefined> => {
    const ids = Array.from(new Set(((await previous(required)) ?? []).map(item => item.categoryId)))
      .filter(id => !!id)
      .map(id => ({ id }));
    return ids.length ? ids : undefined;
  } : undefined;
  // Fetched categories the result carries; any other exit writes them alone.
  let pending: PendingList | undefined;
  let handed = false;
  try {
    // The worker orders the catalog by category, so it needs the ids first.
    const categories = await fetchPartition(
      `${accountId}|${resource === 'vod_all' ? 'vod_categories' : 'series_categories'}`,
      context, fetchCategories,
      oldCategories,
      true,
      true,
    );
    if (categories.ok) pending = categories.pending;
    ensureCatalogActive(generation, signal);
    if (!categories.ok && !categories.available) return null;
    const categoryIds = Array.from(new Set(categories.data.map(category => category.id)));
    const whole = await fetchAll(categoryIds, controller.signal, {
      keepUnknownCategories: !categories.ok,
    }).then(
      data => ({
        ok: true as const,
        list: Array.isArray(data) ? { data: data as T[] | null, count: data.length } : data as WholeList<T>,
      }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    try {
      ensureCatalogActive(generation, signal);
    } catch (error) {
      if (whole.ok) releaseHeldRecord(whole.list.data);
      throw error;
    }
    let code: string | null = null;
    if (!whole.ok) {
      if (isXtreamRequestCancelled(whole.error)) throw whole.error;
      code = whole.error instanceof XtreamRequestError ? whole.error.code : 'request_failed';
    } else if (!whole.list.count && categoryIds.length) {
      // Some panels answer an unfiltered request with an empty list.
      code = 'empty';
      releaseHeldRecord(whole.list.data);
    }
    if (code !== null) {
      log.warn(
        'Whole catalog request failed; loading per category',
        'event=xtream.catalog.whole_failed',
        `resource=${resource}`,
        `code=${code}`,
      );
      // A timeout or a lost worker may clear up; a bad answer won't.
      const marker = code === 'timeout' || code === 'request_failed'
        ? { code, retryAt: Date.now() + CONFIG.XTREAM.WHOLE_CATALOG_RETRY_MS }
        : { code };
      await setCachedCatalog(fallbackKey, marker, StorageService.getXtreamCatalogRefreshIntervalMs());
      ensureCatalogActive(generation, signal);
      return null;
    }
    const list: WholeList<T> = whole.ok ? whole.list : { data: [], count: 0 };
    const result = list.data ?? [];
    let unchanged = list.unchanged;
    if (unchanged === undefined) {
      const old = previous ? await previous() : undefined;
      unchanged = old !== undefined && sameCatalogItems(old, result);
    }
    const now = Date.now();
    handed = true;
    return {
      ...(pending ? { categories: pending } : {}),
      data: result,
      count: list.count,
      unchanged,
      // Stale category ids put newer categories' items last; reorder later.
      state: categories.ok
        ? {
          complete: true,
          refreshAfter: now + StorageService.getXtreamCatalogRefreshIntervalMs(),
          freshSince: now,
        }
        : { complete: false, refreshAfter: now + CONFIG.XTREAM.WHOLE_CATALOG_RETRY_MS },
    };
  } finally {
    signal?.removeEventListener('abort', cancel);
    controller.abort();
    if (!handed) await settlePendingList(pending);
  }
}

async function fetchCatalogPartitions<T extends { categoryId: string }>(
  accountId: string,
  resource: 'vod_all' | 'series_all',
  context: CatalogLoadContext,
  fetchItems: (categoryId: string, signal?: AbortSignal) => Promise<T[]>,
  fetchCategories: (signal?: AbortSignal) => Promise<Array<{ id: string }>>,
  itemId: (item: T) => string,
  loadPrevious?: PreviousList<T>,
): Promise<CatalogListResult<T>> {
  const { generation, signal } = context;
  const previous = loadPrevious ? await loadPrevious() : undefined;
  ensureCatalogActive(generation, signal);
  // The list was evicted since it was served: a category that must fall back has none.
  const gone = !!loadPrevious && previous === undefined;
  const oldPartitions = new Map<string, T[]>();
  for (const item of previous ?? []) {
    const partition = oldPartitions.get(item.categoryId);
    if (partition) partition.push(item);
    else oldPartitions.set(item.categoryId, [item]);
  }
  const categoryResource = resource === 'vod_all' ? 'vod_categories' : 'series_categories';
  const itemResource = resource === 'vod_all' ? 'vod_streams' : 'series';
  const oldCategories = Array.from(oldPartitions.keys())
    .filter(id => !!id)
    .map(id => ({ id }));
  const cursorKey = `${accountId}|${resource}_cursor`;
  const [categories, cursor] = await Promise.all([
    fetchPartition(
      `${accountId}|${categoryResource}`, context, fetchCategories,
      gone ? previousGone : oldCategories.length ? oldCategories : undefined,
      true,
    ),
    getCachedCatalog<{ nextCategory: string }>(cursorKey),
  ]);
  ensureCatalogActive(generation, signal);
  if (!categories.ok && !categories.available) throw categories.error;
  const categoryIds = Array.from(new Set(categories.data.map(category => category.id)));
  const start = Math.max(0, categoryIds.indexOf(cursor?.data.nextCategory ?? ''));
  const partitions = new Map<string, CatalogPartition<T>>();
  let next = 0;
  let lastStarted: string | null = null;
  const load = async (): Promise<void> => {
    while (next < categoryIds.length) {
      const categoryId = categoryIds[(start + next++) % categoryIds.length];
      ensureCatalogActive(generation, signal);
      const partition = await fetchPartition(
        `${accountId}|${itemResource}|${categoryId}`, context,
        requestSignal => requestPartition(context.requestSignal, () => {
          ensureCatalogActive(generation, signal);
          ensureActive(context.requestSignal);
          lastStarted = categoryId;
          return fetchItems(categoryId, requestSignal);
        }),
        gone ? previousGone : oldPartitions.get(categoryId),
      );
      partitions.set(categoryId, partition);
    }
  };
  const loads: Array<Promise<void>> = [];
  for (let i = 0; i < CONFIG.XTREAM.CATALOG_LOAD_CONCURRENCY; i++) loads.push(load());
  await Promise.all(loads);
  ensureCatalogActive(generation, signal);
  const result: T[] = [];
  const seen = new Set<string>();
  let expiresAt = categories.ok ? categories.expiresAt : 0;
  let failure = categories.ok ? null : { error: categories.error };
  let failed = 0;
  let stale = 0;
  let available = 0;
  let deferred = 0;
  // Merge in server order, not completion order, so cached indexes stay stable.
  for (const categoryId of categoryIds) {
    const partition = partitions.get(categoryId)!;
    if (partition.ok) {
      available++;
      expiresAt = Math.min(expiresAt, partition.expiresAt);
    } else {
      failed++;
      if (partition.deferred) deferred++;
      if (!failure) failure = { error: partition.error };
      if (partition.available) {
        available++;
        stale++;
      }
    }
    for (const item of partition.data) {
      const id = itemId(item);
      if (seen.has(id)) continue;
      seen.add(id);
      result.push(item);
    }
  }
  if (failure) {
    const budgetExhausted = context.timedOut();
    if (budgetExhausted && categoryIds.length) {
      // Rotate past attempted requests even if none succeeded, so slow early
      // categories cannot starve the rest on every retry.
      const resume = lastStarted === null ? start : (categoryIds.indexOf(lastStarted) + 1) % categoryIds.length;
      await setCachedCatalog(cursorKey, { nextCategory: categoryIds[resume] },
        StorageService.getXtreamCatalogRefreshIntervalMs());
      ensureCatalogActive(generation, signal);
    }
    log.warn(
      'Catalog is incomplete; failed partitions will be retried',
      'event=xtream.catalog.partial',
      `resource=${resource}`,
      `categories=${categoryIds.length}`,
      `failed=${failed}`,
      `stale=${stale}`,
      `missing=${failed - stale}`,
      `categoryListFailed=${String(!categories.ok)}`,
      `deferred=${deferred}`,
      `budgetExhausted=${String(budgetExhausted)}`,
    );
    if (categoryIds.length && !available) throw failure.error;
  }
  return {
    data: result,
    unchanged: previous !== undefined && sameCatalogItems(previous, result),
    state: {
      complete: !failure,
      refreshAfter: failure ? Date.now() + CONFIG.XTREAM.CATALOG_RETRY_DELAY_MS : expiresAt,
      ...(!failure ? {
        freshSince: expiresAt - StorageService.getXtreamCatalogRefreshIntervalMs(),
      } : {}),
    },
  };
}

export function loadAllVodStreams(
  account: PlaylistEntry,
  signal?: AbortSignal,
): Promise<VodItem[]> {
  return cachedList(
    `${account.id}|vod_all`,
    signal,
    (requestSignal, cached) => {
      const client = clientFor(account);
      return fetchWholeCatalog(
        account.id,
        'vod_all',
        requestSignal,
        client.getVodStreams,
        client.getVodCategories,
        item => item.streamId,
        previousList(`${account.id}|vod_all`, cached),
        typeof Worker === 'undefined' ? undefined : client.getAllVodStreams,
      );
    },
  );
}

export function loadAllSeries(
  account: PlaylistEntry,
  signal?: AbortSignal,
): Promise<SeriesItem[]> {
  return cachedList(
    `${account.id}|series_all`,
    signal,
    (requestSignal, cached) => {
      const client = clientFor(account);
      return fetchWholeCatalog(
        account.id,
        'series_all',
        requestSignal,
        client.getSeries,
        client.getSeriesCategories,
        item => item.seriesId,
        previousList(`${account.id}|series_all`, cached),
        typeof Worker === 'undefined' ? undefined : client.getAllSeries,
      );
    },
  );
}

// The search's whole-catalog load: the list stays in the worker and its
// cache write happens there. A panel that needs per-category loads gets
// them through the page, as loadAll* would.
function syncedRefetch<T extends { categoryId: string }>(
  account: PlaylistEntry,
  resource: 'vod_all' | 'series_all',
  sync: (categoryIds: string[], signal?: AbortSignal, options?: SyncCatalogOptions) => Promise<SyncedCatalog>,
  fetchCategories: (signal?: AbortSignal) => Promise<Array<{ id: string }>>,
  listRefetch: RefetchList<T>,
  pageLoadGate?: PageLoadGate | null,
): RefetchList<T> {
  const key = `${account.id}|${resource}`;
  return async (signal, cached) => {
    const previous = cached ? { key, timestamp: cached.timestamp } : undefined;
    const complete = cached?.state?.complete;
    const whole = await fetchCatalogInOneRequest<T>(
      account.id, resource, signal,
      (categoryIds, requestSignal, options) => sync(categoryIds, requestSignal, {
        ...options,
        ...(previous && complete === !options?.keepUnknownCategories ? { previous } : {}),
      }),
      fetchCategories,
    );
    if (whole) return whole;
    if (pageLoadGate === null) throw new WholeCatalogUnavailable();
    // The whole request just failed, so this loads per category, on this
    // thread, once the caller lets it.
    const allowed = pageLoadGate ? await pageLoadGate() : undefined;
    const loadSignal = allowed ? eitherSignal(signal, allowed) : signal;
    try {
      // The version alone: the loader reads the list only if a fallback needs
      // it, and fails the refresh if it was evicted or replaced since.
      return await listRefetch(loadSignal, cached);
    } catch (error) {
      if (allowed?.aborted && !signal?.aborted) throw new WholeCatalogUnavailable();
      throw error;
    }
  };
}

function eitherSignal(first: AbortSignal | undefined, second: AbortSignal): AbortSignal {
  if (!first) return second;
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  if (first.aborted || second.aborted) abort();
  first.addEventListener('abort', abort);
  second.addEventListener('abort', abort);
  return controller.signal;
}

/**
 * The cached movie catalog's record, synced off the UI thread; null means use
 * loadAllVodStreams. A null gate forbids per-category loads on the page.
 */
export function syncAllVodStreams(
  account: PlaylistEntry,
  signal?: AbortSignal,
  pageLoadGate?: (() => Promise<void>) | null,
): Promise<SearchCacheRecord | null> {
  if (typeof Worker === 'undefined') return Promise.resolve(null);
  const client = clientFor(account);
  return syncedList<VodItem>(
    `${account.id}|vod_all`,
    signal,
    pageLoadGate,
    gate => syncedRefetch<VodItem>(account, 'vod_all', client.syncAllVodStreams, client.getVodCategories,
      (requestSignal, cached) => fetchWholeCatalog(
        account.id, 'vod_all', requestSignal, client.getVodStreams, client.getVodCategories,
        item => item.streamId, previousList(`${account.id}|vod_all`, cached),
      ), gate),
  );
}

/** The cached series catalog's record, synced off the UI thread; null means use loadAllSeries. */
export function syncAllSeries(
  account: PlaylistEntry,
  signal?: AbortSignal,
  pageLoadGate?: (() => Promise<void>) | null,
): Promise<SearchCacheRecord | null> {
  if (typeof Worker === 'undefined') return Promise.resolve(null);
  const client = clientFor(account);
  return syncedList<SeriesItem>(
    `${account.id}|series_all`,
    signal,
    pageLoadGate,
    gate => syncedRefetch<SeriesItem>(account, 'series_all', client.syncAllSeries, client.getSeriesCategories,
      (requestSignal, cached) => fetchWholeCatalog(
        account.id, 'series_all', requestSignal, client.getSeries, client.getSeriesCategories,
        item => item.seriesId, previousList(`${account.id}|series_all`, cached),
      ), gate),
  );
}
