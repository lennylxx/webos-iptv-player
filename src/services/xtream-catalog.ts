import { playbackMemory } from './playback-memory';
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
  type CachedCatalogEntry,
  type CachedCatalogMetadata,
  type CatalogCompanion,
  type CatalogRenewal,
  type CatalogListState,
} from './idb-cache';
import { CATALOG_STORE } from './idb-schema';
import { wholeCatalogKey } from './catalog-chunks';
import { heldRecord, releaseHeldRecord, type HeldRecord } from './held-records';
import type { SearchCacheRecord } from '../workers/tasks';
import { mergeMembership, sameCatalogItems } from '../utils/catalog-items';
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

function verifiedAt(cached: CachedCatalogMetadata): number {
  return cached.state?.freshSince ?? cached.timestamp;
}

// Only a whole catalog has a retry deadline or a cap from its oldest partition.
function wholeExpiresAt(cached: CachedCatalogMetadata): number {
  if (cached.state && !cached.state.complete) return cached.state.refreshAfter;
  return Math.min(
    verifiedAt(cached) + StorageService.getXtreamCatalogRefreshIntervalMs(),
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
    return kept ? kept.until : cached ? wholeExpiresAt(cached) : null;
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
  matched?: CachedCatalogMetadata;
  /** Its categories, fetched for it and written with it. */
  categories?: PendingList;
}

// The list a refresh compares against, read only once it needs it: a refresh
// waiting in the queue holds no catalog. `required`: a fallback fills titles
// in from it, so a list evicted or rewritten since fails the refresh rather
// than publish a catalog missing them.
type PreviousList<T> = (required?: boolean) => Promise<CachedCatalogEntry<T[]> | undefined> | undefined;

class PreviousCatalogGone extends Error {
  constructor() {
    super('The catalog a refresh falls back to is no longer cached');
  }
}

const previousGone = (): Promise<never> => Promise.reject(new PreviousCatalogGone());

function previousList<T>(key: string, access?: FallbackAccess): PreviousList<T> {
  let read: Promise<CachedCatalogEntry<T[]> | undefined> | null = null;
  let version: number | undefined;
  return (required = false) => {
    // A later caller can turn a cold download into a refresh mid-flight.
    const timestamp = access?.stale?.timestamp;
    if (timestamp === undefined) return undefined;
    if (!read || version !== timestamp) {
      version = timestamp;
      read = getCachedCatalog<T[]>(key).then(loaded => (
        loaded?.state && loaded.timestamp === timestamp ? loaded : undefined
      ));
    }
    return required ? read.then(old => old ?? previousGone()) : read;
  };
}

function matchingVersion<T extends object>(
  previous: CachedCatalogEntry<T[]> | undefined, data: T[],
): CachedCatalogMetadata | undefined {
  if (!previous || !sameCatalogItems(previous.data, data)) return undefined;
  return { timestamp: previous.timestamp, state: previous.state };
}

function previousCategories<T extends { categoryId: string; categoryIds?: string[] }>(previous: PreviousList<T>) {
  return async () => {
    const list = await previous(true);
    if (!list) return undefined;
    const ids = new Set<string>();
    let secondary: Set<string> | undefined;
    for (const item of list.data) {
      if (item.categoryId) ids.add(item.categoryId);
      if (!item.categoryIds) continue;
      if (!secondary) secondary = new Set<string>();
      for (const id of item.categoryIds) if (id !== item.categoryId) secondary.add(id);
    }
    // Primary categories decide which copy of a duplicate title survives.
    if (secondary) for (const id of secondary) ids.add(id);
    return ids.size ? Array.from(ids, id => ({ id })) : undefined;
  };
}

type RefetchList<T> = (
  signal?: AbortSignal,
  access?: FallbackAccess,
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

// Categories waiting for the whole catalog's write and unchanged partitions
// waiting for a batch renewal serve other readers in the meantime.
interface PendingList extends CatalogCompanion {
  data: unknown[];
  generation: number;
  done?: boolean;
  notifyRefresh?: boolean;
  /** Unchanged from the cached list, which only needs this renewal. */
  renewal?: CatalogRenewal;
}

const pendingLists = new Map<string, PendingList>();

function holdPendingList<T extends PendingList>(pending: T): T {
  // Publishing 'pending' makes an already queued refresh skip its own download.
  if (pending.renewal) pending.notifyRefresh = queuedRefreshes.get(pending.key)?.generation === pending.generation;
  publishList(pending.key, 'pending');
  pendingLists.set(pending.key, pending);
  return pending;
}

function pendingList(key: string, generation: number): PendingList | null {
  const pending = pendingLists.get(key);
  return pending && pending.generation === generation ? pending : null;
}

interface PartitionResult<T> {
  data: T[];
  freshSince: number;
  stored?: 'written' | 'renewed';
}

interface PartitionLoad {
  generation: number;
  controller: AbortController;
  callers: number;
  phase: 'queued' | 'downloading' | 'committing';
  result: Promise<PartitionResult<unknown>>;
}

type PendingRenewal = PendingList & { renewal: CatalogRenewal };

// A Search slot can join a browser download or wait in the network queue.
interface PartitionAttempt {
  load?: PartitionLoad;
  renewals?: PendingRenewal[];
}

// Browse, background refresh and per-category Search share the download
// through its write. Each caller still owns its timeout and stale fallback.
const partitionLoads = new Map<string, PartitionLoad>();

function activePartition(key: string, generation: number): PartitionLoad | undefined {
  const load = partitionLoads.get(key);
  return load?.generation === generation && !load.controller.signal.aborted ? load : undefined;
}

// A cache read can outlive an entire download. On a refused write only
// readers already in flight can take the actual rows instead of re-reading.
type ListRows = Pick<PartitionResult<unknown>, 'data' | 'freshSince'>;

interface ListRead {
  changed?: CachedCatalogMetadata | 'pending' | 'refused';
  needsRows: boolean;
  rows?: ListRows;
}

const listReads = new Map<string, Set<ListRead>>();

function beginListRead(key: string, needsRows = true): () => ListRead {
  const readers = listReads.get(key) ?? new Set<ListRead>();
  const read: ListRead = { needsRows };
  readers.add(read);
  listReads.set(key, readers);
  return () => {
    readers.delete(read);
    if (!readers.size) listReads.delete(key);
    return read;
  };
}

// A refused worker-only write has no page rows, but a concurrent version
// read must still recheck the record before returning it.
function publishList(key: string, change: NonNullable<ListRead['changed']>, rows?: ListRows): void {
  listReads.get(key)?.forEach(read => {
    read.changed = change;
    if (read.needsRows) read.rows = rows;
  });
}

function needsReread(read: ListRead, cached: CachedCatalogMetadata | null): boolean {
  const change = read.changed;
  if (!change) return false;
  if (typeof change === 'string' || !cached || change.timestamp !== cached.timestamp) return true;
  // A renewal can supersede the metadata without changing the payload.
  if (change.state) cached.state = change.state;
  return false;
}

function waitForList<T>(
  result: Promise<T>, signal?: AbortSignal, onAbort?: () => void,
  budget?: { signal: AbortSignal; load: PartitionLoad },
): Promise<T> {
  if (!signal && !budget) return result;
  return new Promise((resolve, reject) => {
    let waiting = true;
    const leave = (): void => {
      waiting = false;
      signal?.removeEventListener('abort', abort);
      budget?.signal.removeEventListener('abort', expire);
    };
    const abort = (): void => {
      if (!waiting) return;
      leave();
      onAbort?.();
      reject(new XtreamRequestError('cancelled', 'Catalog request was cancelled'));
    };
    // The network deadline cannot discard rows already being committed.
    const expire = (): void => { if (budget?.load.phase !== 'committing') abort(); };
    signal?.addEventListener('abort', abort);
    budget?.signal.addEventListener('abort', expire);
    if (signal?.aborted) abort();
    else if (budget?.signal.aborted) expire();
    result.then(value => { leave(); resolve(value); }, (error: unknown) => { leave(); reject(error); });
  });
}

async function renewPartition(
  generation: number, renewal: CatalogRenewal, data: unknown[], ttl: number,
): Promise<'renewed' | 'present' | 'missing'> {
  const { key, timestamp, state } = renewal;
  const accepted = await setCachedCatalogState(key, timestamp, state, ttl);
  ensureCatalogActive(generation);
  if (accepted) {
    renewal.renewed = true;
    publishList(key, renewal);
    return 'renewed';
  }
  // A failed metadata write does not mean the body needs replacing.
  const latest = await getCachedCatalogMetadata(key);
  ensureCatalogActive(generation);
  if (!latest) return 'missing';
  if (latest.timestamp === timestamp) publishList(key, 'refused', { data, freshSince: verifiedAt(renewal) });
  else publishList(key, latest);
  return 'present';
}

function loadPartition<T extends object>(
  key: string,
  generation: number,
  signal: AbortSignal | undefined,
  fetch: (signal: AbortSignal) => Promise<T[]>,
  allowEmpty: boolean,
  cached?: CachedCatalogEntry<T[]> | (CachedCatalogMetadata & { count?: number }),
  defer?: (pending: PendingList) => void,
  context?: CatalogLoadContext,
): Promise<PartitionResult<T>> {
  ensureCatalogActive(generation, signal);
  const ttl = StorageService.getXtreamCatalogRefreshIntervalMs();
  const pending = pendingList(key, generation);
  if (pending) return Promise.resolve({ data: pending.data as T[], freshSince: pending.timestamp });
  let load = activePartition(key, generation);
  if (!load) {
    const controller = new AbortController();
    const created: PartitionLoad = {
      generation, controller, callers: 0, phase: 'queued',
      result: Promise.resolve().then(async (): Promise<PartitionResult<T>> => {
        const start = (): Promise<T[]> => {
          ensureCatalogActive(generation, controller.signal);
          created.phase = 'downloading';
          return fetch(controller.signal);
        };
        const data = context?.attempt ? await requestPartition(controller.signal, start) : await start();
        ensureCatalogActive(generation, controller.signal);
        const timestamp = Date.now();
        const result: PartitionResult<T> = { data, freshSince: timestamp };
        if (!allowEmpty && !data.length) return result;
        created.phase = 'committing';
        // Search already read the rows. A queued refresh holds only the
        // version and count, so read the body only if it could match.
        let previous: CachedCatalogEntry<T[]> | undefined;
        if (cached && 'data' in cached) previous = cached;
        else if (cached?.count === data.length) {
          previous = await getCachedCatalog<T[]>(key) ?? undefined;
          ensureCatalogActive(generation);
          if (previous && (previous.timestamp !== cached.timestamp || verifiedAt(previous) > verifiedAt(cached))) {
            return { data: previous.data, freshSince: verifiedAt(previous) };
          }
        }
        const matched = matchingVersion(previous, data);
        const renewal: CatalogRenewal | undefined = matched && {
          key, timestamp: matched.timestamp, state: { complete: true, refreshAfter: timestamp + ttl, freshSince: timestamp },
        };
        if (defer && !signal?.aborted) {
          defer(holdPendingList({ key, data, timestamp, generation, renewal }));
          return result;
        }
        if (renewal) {
          const batch = context?.attempt?.renewals;
          if (batch && previous && !signal?.aborted) {
            // The stored array carries the version reference used by paged browsing.
            result.data = previous.data;
            batch.push(holdPendingList({ key, data: result.data, timestamp, generation, renewal }));
            return result;
          }
          const outcome = await renewPartition(generation, renewal, data, ttl);
          if (outcome === 'renewed') result.stored = outcome;
          if (outcome !== 'missing') return result;
          ensureCatalogActive(generation);
        }
        const written = renewal
          ? await setCachedCatalog(key, data, ttl, undefined, undefined, { timestamp })
          : await setCachedCatalog(key, data, ttl);
        ensureCatalogActive(generation);
        if (written === null) {
          publishList(key, 'refused', result);
          return result;
        }
        notifyListWritten(key, written);
        result.stored = 'written';
        return result;
      }),
    };
    partitionLoads.set(key, created);
    const done = (): void => {
      if (partitionLoads.get(key) === created) partitionLoads.delete(key);
    };
    created.result.then(done, done);
    load = created;
  }
  const joined = load;
  if (context?.attempt) context.attempt.load = joined;
  joined.callers++;
  const budget = context?.budgetSignal;
  const result = joined.result as Promise<PartitionResult<T>>;
  return waitForList(result, signal, () => {
    if (--joined.callers === 0 && joined.phase !== 'committing') joined.controller.abort();
  }, budget && { signal: budget, load: joined });
}

// Writes a pending list alone unless its shared transaction succeeded.
async function settlePendingList(pending: PendingList | undefined): Promise<void> {
  if (!pending || pending.done) return;
  pending.done = true;
  try {
    if (pending.generation !== catalogCacheGeneration()) return;
    if (pending.settled) {
      if (pending.settled === 'written') notifyListWritten(pending.key, pending.timestamp);
      return;
    }
    if (pending.renewal?.renewed) {
      publishList(pending.key, pending.renewal);
      return;
    }
    const ttl = StorageService.getXtreamCatalogRefreshIntervalMs();
    if (pending.renewal && await renewPartition(pending.generation, pending.renewal, pending.data, ttl) !== 'missing') return;
    if (pending.generation !== catalogCacheGeneration()) return;
    const stored = await setCachedCatalog(
      pending.key, pending.data, ttl,
      undefined, undefined, { timestamp: pending.timestamp },
    );
    if (pending.generation !== catalogCacheGeneration()) return;
    if (stored !== null) {
      pending.settled = 'written';
      notifyListWritten(pending.key, stored);
      return;
    }
    if (!listReads.has(pending.key)) return;
    // A timestamped write can also be refused because a newer list won.
    const latest = await getCachedCatalogMetadata(pending.key);
    if (pending.generation !== catalogCacheGeneration()) return;
    if (latest && latest.timestamp > pending.timestamp) publishList(pending.key, latest);
    else publishList(pending.key, 'refused', { data: pending.data, freshSince: pending.timestamp });
  } catch (error) {
    log.debug('Pending list write failed', pending.key, error);
  } finally {
    if (pendingLists.get(pending.key) === pending) pendingLists.delete(pending.key);
    if (pending.notifyRefresh && pending.generation === catalogCacheGeneration()) {
      if (pending.renewal?.renewed) notifyListRefreshed(pending.key, true);
      else if (pending.settled === 'written') notifyListRefreshed(pending.key, false);
    }
  }
}

async function settlePartitionRenewals(batch: PendingRenewal[]): Promise<void> {
  if (!batch.length) return;
  try {
    if (batch.length > 1 && batch[0].generation === catalogCacheGeneration()) {
      const [first, ...also] = batch.map(list => list.renewal);
      first.renewed = await setCachedCatalogState(
        first.key, first.timestamp, first.state, StorageService.getXtreamCatalogRefreshIntervalMs(), also,
      );
    }
  } finally {
    // Only unconfirmed entries retry individually and check for eviction.
    await Promise.all(batch.map(settlePendingList));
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
    until: wholeExpiresAt({ timestamp: kept.timestamp, ...(result.state ? { state: result.state } : {}) }),
    held: kept.held,
  });
  return true;
}

// A sync needs a usable version. A page needs actual rows. A worker
// adoption can provide the former without persisting the latter.
interface WholeResult {
  record: SearchCacheRecord | null;
  data?: unknown[];
  outcome: 'written' | 'renewed' | 'refused';
}

async function commitWhole<T>(key: string, generation: number, result: CatalogListResult<T>): Promise<WholeResult> {
  const data = pageRows(result);
  const { matched, state } = result;
  // Search reads completeness from the payload, so a change requires a rewrite.
  if (matched && state && state.complete === matched.state?.complete) {
    releaseHeldRecord(result.data);
    const renewal = result.categories?.renewal;
    const ttl = StorageService.getXtreamCatalogRefreshIntervalMs();
    const accepted = await (renewal
      ? setCachedCatalogState(key, matched.timestamp, state, ttl, [renewal])
      : setCachedCatalogState(key, matched.timestamp, state, ttl));
    ensureCatalogActive(generation);
    if (!accepted) {
      log.debug('Catalog freshness update was not accepted', key);
      return { record: null, data, outcome: 'refused' };
    }
    publishList(key, { timestamp: matched.timestamp, state });
    return { record: { store: CATALOG_STORE, key, timestamp: matched.timestamp }, data, outcome: 'renewed' };
  }
  const adoption: { kept?: { timestamp: number; held: () => boolean } } = {};
  // Only a list the worker holds can be kept there.
  const timestamp = await (heldRecord(result.data) ? storeList(key, result, async (held, at) => {
    const kept = held.adopt ? await held.adopt(key, at, result.state) : null;
    if (kept) adoption.kept = { timestamp: at, held: kept };
  }) : storeList(key, result));
  ensureCatalogActive(generation);
  if (timestamp !== null) {
    adoptedLists.delete(key);
    notifyListWritten(key, timestamp, result.state);
    return { record: { store: CATALOG_STORE, key, timestamp }, data, outcome: 'written' };
  }
  const kept = adoption.kept;
  const record: SearchCacheRecord | null = kept && keepAdopted(key, generation, kept, result)
    ? { store: CATALOG_STORE, key, timestamp: kept.timestamp } : null;
  return { record, data, outcome: 'refused' };
}

// A cold load can become a refresh while it runs. Both commit and hand
// off the result only once, including reads that overlap category settlement.
async function runWholeLoad<T>(
  key: string,
  generation: number,
  refetch: RefetchList<T>,
  access: FallbackAccess,
  signal?: AbortSignal,
): Promise<WholeResult> {
  ensureCatalogActive(generation, signal);
  const result = listResult(await refetch(signal, access));
  let completed: WholeResult;
  try {
    if (signal?.aborted || generation !== catalogCacheGeneration()) releaseHeldRecord(result.data);
    ensureCatalogActive(generation, signal);
    access.close();
    completed = await commitWhole(key, generation, result);
  } finally {
    await settlePendingList(result.categories);
  }
  ensureCatalogActive(generation);
  if (completed.outcome === 'refused') {
    publishList(key, 'refused', completed.data ? { data: completed.data, freshSince: 0 } : undefined);
  }
  if (access.stale && completed.record) {
    notifyListRefreshed(key, completed.outcome === 'renewed');
  } else if (access.stale) {
    log.warn('Catalog refresh could not be kept; keeping stale data', 'event=xtream.catalog.stale',
      `resource=${resourceFor(key)}`, 'reason=not_stored');
  }
  return completed;
}

type RefreshOutcome = WholeResult | { error: unknown } | undefined;

// A refresh whose per-category load its callers stopped can use no gate lent
// while it cleans up: it runs once more after, for a caller still waiting.
interface QueuedRefresh {
  foreground?: boolean;
  generation: number;
  finished: Promise<RefreshOutcome>;
  access: FallbackAccess;
}

const queuedRefreshes = new Map<string, QueuedRefresh>();
const refreshQueue: Array<{ task: QueuedRefresh; run: () => Promise<void> }> = [];
let refreshDelay = () => 0;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

export function setCatalogRefreshDelay(delay: () => number): void {
  refreshDelay = delay;
  pumpRefreshQueue();
}

let activeRefreshes = 0;

// Large lists can each be tens of megabytes, so stale ones are re-fetched a
// few at a time instead of all at once when Movies, Series, and Search open.
function pumpRefreshQueue(): void {
  if (refreshTimer !== null) clearTimeout(refreshTimer);
  refreshTimer = null;
  const limit = playbackMemory.compact() ? 1 : CONFIG.XTREAM.BACKGROUND_REFRESH_CONCURRENCY;
  while (
    activeRefreshes < limit
    && refreshQueue.length
  ) {
    const delay = refreshDelay();
    const index = delay > 0 ? refreshQueue.findIndex(entry => entry.task.foreground) : 0;
    if (index < 0) {
      refreshTimer = setTimeout(pumpRefreshQueue, Math.min(500, delay));
      return;
    }
    const { run } = refreshQueue.splice(index, 1)[0];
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

function notifyListWritten(key: string, timestamp: number, state?: CatalogListState): void {
  publishList(key, { timestamp, state });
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

function notifyListRefreshed(key: string, renewed: boolean): void {
  for (const listener of refreshListeners) {
    if (renewed) listener(key, false);
    else listener(key);
  }
}

// Refresh independently of the view. Unchanged catalogs only renew freshness,
// preserving the payload version and its prepared worker index.
function refreshListInBackground<T extends object>(
  key: string,
  // `count`: the size of a list the refresh reads only if it needs it.
  cached: CachedCatalogMetadata & { count?: number },
  refetch: RefetchList<T>,
  allowEmpty: boolean,
  signal: AbortSignal | undefined,
  caller: PageLoadGate | null | undefined,
): void {
  const generation = catalogCacheGeneration();
  const pending = pendingList(key, generation);
  if (pending?.renewal) {
    pending.notifyRefresh = true;
    return;
  }
  const queued = queuedRefreshes.get(key);
  if (queued?.generation === generation) {
    if (queued.access.stopped && caller !== null) {
      void queued.finished.then(outcome => {
        if (outcome && 'error' in outcome && outcome.error instanceof WholeCatalogUnavailable
          && !signal?.aborted && generation === catalogCacheGeneration()) {
          refreshListInBackground(key, cached, refetch, allowEmpty, signal, caller);
        }
      });
    } else if (wholeCatalogKey(key)) queued.access.join(caller, signal);
    return;
  }
  // Eviction can make a cold download start before a stale read lands.
  // That same download now also owes the stale readers one refresh.
  const cold = coldSyncs.get(key);
  if (cold?.generation === generation && !cold.controller.signal.aborted && !cold.access.stopped) {
    cold.access.observeStale(cached);
    cold.access.join(caller, signal);
    return;
  }
  let finish!: (result: RefreshOutcome) => void;
  const finished = new Promise<RefreshOutcome>(resolve => { finish = resolve; });
  const task: QueuedRefresh = { generation, finished, access: new FallbackAccess() };
  if (wholeCatalogKey(key)) {
    task.access.observeStale(cached);
    task.access.join(caller, signal);
  }
  queuedRefreshes.set(key, task);
  const current = beginListRead(key, false);
  const run = async (): Promise<void> => {
    let outcome: RefreshOutcome;
    try {
      // Search can replace a stale snapshot while its refresh is queued.
      if (current().changed || generation !== catalogCacheGeneration()) return;
      if (wholeCatalogKey(key)) {
        outcome = await runWholeLoad(key, generation, refetch, task.access);
        return;
      }
      const result = await loadPartition(key, generation, undefined,
        async () => listResult(await refetch()).data, allowEmpty, cached);
      if (generation !== catalogCacheGeneration()) return;
      if (result.stored) {
        notifyListRefreshed(key, result.stored === 'renewed');
      } else if (!allowEmpty && !result.data.length) {
        log.warn('Catalog refresh was empty; keeping stale data', 'event=xtream.catalog.stale',
          `resource=${resourceFor(key)}`, 'reason=empty', `items=${cached.count ?? 'unloaded'}`);
      } else if (!pendingList(key, generation)) {
        log.warn('Catalog refresh could not be kept; keeping stale data', 'event=xtream.catalog.stale',
          `resource=${resourceFor(key)}`, 'reason=not_stored');
      }
    } catch (err) {
      outcome = { error: err };
      if (generation !== catalogCacheGeneration()) return;
      log.warn(
        'Catalog refresh failed; keeping stale data',
        'event=xtream.catalog.stale',
        `resource=${resourceFor(key)}`,
        'reason=request_failed',
        `items=${cached.count ?? 'unloaded'}`,
        err,
      );
    } finally {
      task.access.close();
      if (queuedRefreshes.get(key) === task) queuedRefreshes.delete(key);
      finish(outcome);
    }
  };
  refreshQueue.push({ task, run });
  pumpRefreshQueue();
}

async function joinRefresh(
  refresh: QueuedRefresh, caller: CatalogCaller, signal?: AbortSignal,
): Promise<WholeResult | undefined> {
  // Only a new permission arriving after fallback stopped can restart it.
  const returning = refresh.access.stopped && caller !== null;
  refresh.access.join(caller, signal);
  // A cache miss now depends on this refresh, even during startup.
  refresh.foreground = true;
  pumpRefreshQueue();
  const outcome = await waitForList(refresh.finished, signal);
  ensureCatalogActive(refresh.generation, signal);
  if (outcome && 'error' in outcome) {
    if (returning && outcome.error instanceof WholeCatalogUnavailable) return undefined;
    throw outcome.error;
  }
  return outcome;
}

// Lists cachedList served that miss categories, which a caller may load apart.
const partialLists = new WeakSet<object>();

function pageRows<T>(result: CatalogListResult<T>): T[] | undefined {
  if (heldRecord(result.data)?.detached || result.data.length !== listCount(result)) return undefined;
  if (result.state?.complete === false) partialLists.add(result.data);
  return result.data;
}

/** A list loadAllVodStreams / loadAllSeries served is missing categories. */
export function isPartialCatalogList(list: object): boolean {
  return partialLists.has(list);
}

// Serve any cached list at once, re-fetching an expired one in the background;
// only a cold cache waits on the network.
async function cachedList<T extends object>(
  key: string,
  signal: AbortSignal | undefined,
  refetch: RefetchList<T>,
  allowEmpty = false,
): Promise<T[]> {
  const generation = catalogCacheGeneration();
  ensureCatalogActive(generation, signal);
  const pending = pendingList(key, generation);
  if (pending) return pending.data as T[];
  const finishRead = beginListRead(key);
  let cached;
  let current: ListRead;
  try {
    cached = await getCachedCatalog<T[]>(key);
  } finally {
    current = finishRead();
  }
  ensureCatalogActive(generation, signal);
  if (current.rows) return current.rows.data as T[];
  // A worker-only refusal cannot replace rows the page already read.
  const keepRows = current.changed === 'refused' && cached?.state;
  if (!keepRows && needsReread(current, cached)) return cachedList(key, signal, refetch, allowEmpty);
  if (cached && (cached.state || !wholeCatalogKey(key))) {
    const expired = wholeCatalogKey(key) ? Date.now() >= wholeExpiresAt(cached) : !fresh(verifiedAt(cached));
    if (!keepRows && expired) {
      // The refresh reads the list again if it needs it, so none waits in the queue.
      const version: CachedCatalogMetadata & { count: number } = {
        timestamp: cached.timestamp, count: cached.data.length,
      };
      if (cached.state) version.state = cached.state;
      // The page can allow partition fallback, but its rows are served below.
      refreshListInBackground(key, version, refetch, allowEmpty, signal, undefined);
    }
    log.debug('hit', key, `(${cached.data.length})`);
    if (cached.state?.complete === false) partialLists.add(cached.data);
    return cached.data;
  }
  if (!wholeCatalogKey(key)) {
    const result = await loadPartition(key, generation, signal,
      async request => listResult(await refetch(request)).data, allowEmpty);
    ensureCatalogActive(generation, signal);
    if (result.data.length || allowEmpty) {
      log.debug('fetched', key, `(${result.data.length})`);
      return result.data;
    }
    log.warn('Catalog returned no items and has no cache', 'event=xtream.catalog.empty', `resource=${resourceFor(key)}`);
    return result.data;
  }
  const refresh = queuedRefreshes.get(key);
  if (refresh?.generation === generation) {
    const completed = await joinRefresh(refresh, 'rows', signal);
    if (completed?.data) return completed.data as T[];
    return cachedList(key, signal, refetch);
  }
  const result = await joinColdSync(key, generation, signal, 'rows', refetch);
  ensureCatalogActive(generation, signal);
  if (result.data) return result.data as T[];
  // A worker-first download handed out a version, not a page list. Read
  // its committed record, or start a page load if it could not be stored.
  return cachedList(key, signal, refetch);
}

// cachedList for a list the worker keeps: the page gets the cached record's
// version, never its items. Null when there is no worker or the list could
// not be cached; the caller then loads the list itself. `gate` lets a failed
// whole request load per category on the page once it resolves; null forbids
// that, and such a caller leaves a stale list's refresh to the others.
async function syncedList<T extends object>(
  key: string,
  signal: AbortSignal | undefined,
  gate: PageLoadGate | null | undefined,
  refetch: RefetchList<T>,
  versionOnly = false,
): Promise<SearchCacheRecord | null> {
  const generation = catalogCacheGeneration();
  ensureCatalogActive(generation, signal);
  const finishRead = beginListRead(key, false);
  let cached;
  let current: ListRead;
  try {
    cached = await wholeCatalogMetadata(key);
  } finally {
    current = finishRead();
  }
  ensureCatalogActive(generation, signal);
  // Refusal does not invalidate the old record. Recheck it and any
  // worker adoption, but never start a second download for these rows.
  if (needsReread(current, cached)) return syncedList(key, signal, gate, refetch, versionOnly || current.changed === 'refused');
  const adopted = adoptedList(key, cached);
  if (adopted) return { store: CATALOG_STORE, key, timestamp: adopted.timestamp };
  if (cached) {
    if (!versionOnly && Date.now() >= wholeExpiresAt(cached)) {
      refreshListInBackground(key, cached, refetch, false, signal, gate);
    }
    return { store: CATALOG_STORE, key, timestamp: cached.timestamp };
  }
  // An eviction can turn a second read into a miss while a refresh is
  // already replacing the record. Let that writer finish before retrying.
  if (versionOnly) return null;
  const refresh = queuedRefreshes.get(key);
  if (refresh?.generation === generation) {
    const completed = await joinRefresh(refresh, gate, signal);
    return syncedList(key, signal, gate, refetch, completed?.outcome === 'refused');
  }
  const result = await joinColdSync(key, generation, signal, gate, refetch);
  ensureCatalogActive(generation, signal);
  return result.record;
}

type PageLoadGate = () => Promise<void>;
// A sync can allow the page fallback without needing the whole list on the page.
type CatalogCaller = 'rows' | PageLoadGate | null | undefined;

interface Permission {
  gate?: PageLoadGate;
  rows: boolean;
  open: boolean;
  failure?: { error: unknown };
  detach(): void;
}

// One set of permissions per whole download, cold or stale. Registering
// a gate is not permission to keep the current fallback running.
class FallbackAccess {
  // A cold download may become a refresh after the whole request started.
  // Keep only the version a late reader saw, never its rows.
  stale?: CachedCatalogMetadata;
  private readonly permissions = new Set<Permission>();
  private attempt: AbortController | null = null;
  private wake?: () => void;
  private requested = false;
  closed = false;
  stopped = false;

  observeStale({ timestamp, state }: CachedCatalogMetadata): void {
    if (!this.stale || timestamp > this.stale.timestamp) this.stale = { timestamp, state };
  }

  join(caller: CatalogCaller, signal?: AbortSignal): void {
    if (caller === null || signal?.aborted || this.closed || this.stopped) return;
    const left = (): void => {
      permission.detach();
      this.permissions.delete(permission);
      if (this.requested && !this.permissions.size) this.stopped = true;
      if (!this.permitted()) this.attempt?.abort();
      this.wake?.();
    };
    const permission: Permission = {
      gate: typeof caller === 'function' ? caller : undefined,
      rows: caller === 'rows',
      open: typeof caller !== 'function',
      detach: () => signal?.removeEventListener('abort', left),
    };
    this.permissions.add(permission);
    signal?.addEventListener('abort', left);
    if (this.requested) this.request(permission);
    this.wake?.();
  }

  needsRows(): boolean {
    for (const permission of this.permissions) if (permission.rows) return true;
    return false;
  }

  private request(permission: Permission): void {
    const gate = permission.gate;
    if (!gate) return;
    permission.gate = undefined;
    void Promise.resolve().then(gate).then(() => {
      permission.open = true;
      this.wake?.();
    }, (error: unknown) => {
      permission.failure = { error };
      this.wake?.();
    });
  }

  permitted(): boolean {
    for (const permission of this.permissions) if (permission.open) return true;
    return false;
  }

  async allow(): Promise<AbortSignal> {
    this.requested = true;
    for (const permission of this.permissions) this.request(permission);
    while (!this.permitted()) {
      if (!this.permissions.size) {
        this.stopped = true;
        throw new WholeCatalogUnavailable();
      }
      for (const permission of this.permissions) if (permission.failure) throw permission.failure.error;
      await new Promise<void>(resolve => { this.wake = resolve; });
      this.wake = undefined;
    }
    this.attempt = new AbortController();
    return this.attempt.signal;
  }

  close(): void {
    this.closed = true;
    for (const permission of this.permissions) permission.detach();
    this.permissions.clear();
    this.wake?.();
  }
}

// One cold download per list and cache generation, whoever asks: it stops
// only once every caller has stopped waiting for it.
interface ColdSync {
  generation: number;
  controller: AbortController;
  callers: number;
  access: FallbackAccess;
  promise: Promise<WholeResult>;
}

const coldSyncs = new Map<string, ColdSync>();

function joinColdSync<T>(
  key: string,
  generation: number,
  signal: AbortSignal | undefined,
  caller: CatalogCaller,
  refetch: RefetchList<T>,
): Promise<WholeResult> {
  let sync = coldSyncs.get(key);
  if (sync?.generation === generation && sync.access.stopped && !sync.access.closed) {
    // Only a stopped fallback needs a restart. An irreversible write
    // stays joinable, including its page rows if storage refuses them.
    const stopped = sync.promise.then(() => undefined, () => undefined);
    return waitForList(stopped, signal).then(() => {
      ensureCatalogActive(generation, signal);
      return joinColdSync(key, generation, signal, caller, refetch);
    });
  }
  // A download every caller left is stopping: a new caller starts another.
  if (!sync || sync.generation !== generation || sync.controller.signal.aborted) {
    const controller = new AbortController();
    const access = new FallbackAccess();
    const started: ColdSync = {
      generation,
      controller,
      callers: 0,
      access,
      promise: Promise.resolve().then(() => runWholeLoad(key, generation, refetch, access, controller.signal)),
    };
    sync = started;
    coldSyncs.set(key, started);
    const done = (): void => {
      access.close();
      if (coldSyncs.get(key) === started) coldSyncs.delete(key);
    };
    started.promise.then(done, done);
  }
  const joined = sync;
  joined.callers++;
  joined.access.join(caller, signal);
  return waitForList(joined.promise, signal, () => {
    if (--joined.callers === 0 && !joined.access.closed && !joined.access.stale) joined.controller.abort();
  });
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

// The opening page already verified the snapshot. Queue just its metadata,
// like cachedList, without retaining the window or reading the other blocks.
export function refreshPagedCategory(
  account: PlaylistEntry, kind: 'vod' | 'series', categoryId: string,
  snapshot: CachedCatalogMetadata & { count: number },
): void {
  if (fresh(verifiedAt(snapshot))) return;
  const { timestamp, state, count } = snapshot;
  const key = `${account.id}|${kind === 'vod' ? 'vod_streams' : 'series'}|${categoryId}`;
  refreshListInBackground<VodItem | SeriesItem>(key, { timestamp, state, count }, signal => kind === 'vod'
    ? clientFor(account).getVodStreams(categoryId, signal)
    : clientFor(account).getSeries(categoryId, signal), true, undefined, undefined);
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

type LoadedPartition<T> = { ok: true; data: T[]; freshSince: number; fromCache?: boolean };
type CatalogPartition<T> =
  | LoadedPartition<T>
  | { ok: false; data: T[]; available: boolean; error: unknown; deferred: boolean };

interface CategoryOptions<T> {
  previous: () => Promise<T[] | undefined>;
  verified?: LoadedPartition<T>;
  defer?: (pending: PendingList) => void;
}

function freshPartition<T>(
  cached: CachedCatalogEntry<T[]> | null, verified?: LoadedPartition<T>,
): LoadedPartition<T> | undefined {
  // Both use the current interval. Prefer the committed body on a tie.
  if (cached) {
    const freshSince = verifiedAt(cached);
    if (!verified || freshSince >= verified.freshSince) {
      return fresh(freshSince) ? { ok: true, data: cached.data, freshSince, fromCache: true } : undefined;
    }
  }
  return verified && fresh(verified.freshSince) ? verified : undefined;
}

interface CatalogLoadContext {
  generation: number;
  signal: AbortSignal | undefined;
  budgetSignal?: AbortSignal;
  attempt?: PartitionAttempt;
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

async function fetchPartition<T extends object>(
  key: string,
  context: CatalogLoadContext,
  refetch: (signal: AbortSignal) => Promise<T[]>,
  categories?: CategoryOptions<T>,
): Promise<CatalogPartition<T>> {
  const { generation, signal } = context;
  const waiting = pendingList(key, generation);
  if (waiting) return { ok: true, data: waiting.data as T[], freshSince: waiting.timestamp };
  const finishRead = beginListRead(key);
  let cached;
  let current: ListRead;
  try {
    cached = await getCachedCatalog<T[]>(key);
  } finally {
    current = finishRead();
  }
  ensureCatalogActive(generation, signal);
  if (current.rows) return { ok: true, data: current.rows.data as T[], freshSince: current.rows.freshSince };
  if (needsReread(current, cached)) return fetchPartition(key, context, refetch, categories);
  const verified = categories?.verified;
  const active = activePartition(key, generation);
  const timedOut = context.timedOut();
  // A newer download can be committing while its old body is still visible.
  if (!active || (timedOut && active.phase !== 'committing')) {
    const available = freshPartition(cached, verified);
    if (available) return available;
  }
  // The list this falls back to, read only once the request cannot serve.
  const staleData = async (): Promise<T[] | undefined> => {
    if (cached) return cached.data;
    if (!categories) return undefined;
    const old = await categories.previous();
    ensureCatalogActive(generation, signal);
    return old;
  };
  const budgetError = (): XtreamRequestError =>
    new XtreamRequestError('timeout', 'Catalog load exceeded its time budget');
  if (timedOut && active?.phase !== 'committing') {
    const stale = await staleData();
    return {
      ok: false, data: stale ?? [], available: stale !== undefined,
      error: budgetError(), deferred: true,
    };
  }
  try {
    const result = await loadPartition(key, generation, signal, refetch, !categories,
      cached ?? undefined, categories?.defer, context);
    ensureCatalogActive(generation, signal);
    if (categories && !result.data.length) {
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
    return { ok: true, data: result.data, freshSince: result.freshSince };
  } catch (error) {
    ensureCatalogActive(generation, signal);
    const deferred = context.timedOut();
    if (isXtreamRequestCancelled(error) && !deferred) throw error;
    const available = freshPartition(cached, verified);
    if (available) return available;
    const stale = await staleData();
    return {
      ok: false, data: stale ?? [], available: stale !== undefined,
      error: deferred ? budgetError() : error, deferred,
    };
  }
}

interface CatalogSource<T> {
  accountId: string;
  resource: 'vod_all' | 'series_all';
  fetchItems: (categoryId: string, signal?: AbortSignal) => Promise<T[]>;
  fetchCategories: (signal?: AbortSignal) => Promise<Array<{ id: string }>>;
  itemId: (item: T) => string;
  load: (ids: string[], signal?: AbortSignal, options?: WholeCatalogOptions) => Promise<T[]>;
  sync: (ids: string[], signal?: AbortSignal, options?: SyncCatalogOptions) => Promise<SyncedCatalog>;
}

async function fetchWholeCatalog<T extends { categoryId: string }>(
  source: CatalogSource<T>,
  signal?: AbortSignal,
  access?: FallbackAccess,
): Promise<CatalogListResult<T>> {
  const { accountId, resource } = source;
  const key = `${accountId}|${resource}`;
  const previous = previousList<T>(key, access);
  const generation = catalogCacheGeneration();
  const categories: CategoryOptions<{ id: string }> = { previous: previousCategories(previous) };
  ensureActive(signal);
  if (typeof Worker !== 'undefined') {
    const whole = await fetchCatalogInOneRequest(source, signal, access, previous, categories);
    if (whole) return whole;
  }
  // Only a caller still waiting when the whole request fails may allow
  // the page to download individual categories.
  let deadline: number | undefined;
  for (;;) {
    ensureCatalogActive(generation, signal);
    const allowed = access ? await access.allow() : signal;
    const end = deadline ??= Date.now() + CONFIG.XTREAM.CATALOG_LOAD_BUDGET_MS;
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(), Math.max(0, end - Date.now()));
    const context: CatalogLoadContext = {
      generation,
      signal: allowed,
      budgetSignal: budget.signal,
      timedOut: () => {
        if (Date.now() >= end) budget.abort();
        return budget.signal.aborted;
      },
    };
    try {
      ensureCatalogActive(generation, allowed);
      const result = await fetchCatalogPartitions(source, context, previous, categories);
      ensureCatalogActive(generation, allowed);
      return result;
    } catch (error) {
      ensureCatalogActive(generation, signal);
      if (!access || !allowed?.aborted) throw error;
      if (access.stopped) throw new WholeCatalogUnavailable();
      // The last open gate left. A pending gate must open before another
      // attempt, which reuses committed partitions and the same deadline.
    } finally {
      clearTimeout(timer);
      budget.abort();
    }
  }
}

// One streamed request instead of one per category: thousands of categories
// otherwise take minutes. A panel that can't serve it falls back to
// per-category loads until the catalog's next refresh.
interface WholeList<T> {
  data: T[] | null;
  count: number;
  unchanged?: boolean;
}

async function fetchCatalogInOneRequest<T extends { categoryId: string }>(
  source: CatalogSource<T>,
  signal: AbortSignal | undefined,
  access: FallbackAccess | undefined,
  previous: PreviousList<T>,
  fallbackCategories: CategoryOptions<{ id: string }>,
): Promise<CatalogListResult<T> | null> {
  const { accountId, resource, fetchCategories } = source;
  const generation = catalogCacheGeneration();
  const fallbackKey = `${accountId}|${resource}_whole`;
  const fallback = await getCachedCatalog<{ code: string; retryAt?: number }>(fallbackKey);
  ensureCatalogActive(generation, signal);
  if (fallback && fresh(fallback.timestamp)
    && !(typeof fallback.data.retryAt === 'number' && Date.now() >= fallback.data.retryAt)) return null;
  let pending: PendingList | undefined;
  const controller = new AbortController();
  const cancel = (): void => {
    controller.abort();
    // A provider can ignore cancellation; its categories must not wait forever.
    void settlePendingList(pending);
  };
  signal?.addEventListener('abort', cancel);
  const context: CatalogLoadContext = {
    generation,
    signal,
    timedOut: () => false,
  };
  // Fetched categories the result carries; any other exit writes them alone.
  let handed = false;
  try {
    // The worker orders the catalog by category, so it needs the ids first.
    const categories = await fetchPartition(
      `${accountId}|${resource === 'vod_all' ? 'vod_categories' : 'series_categories'}`,
      context, fetchCategories, {
        previous: async () => access?.permitted() ? fallbackCategories.previous() : undefined,
        defer: list => { pending = list; },
      },
    );
    ensureCatalogActive(generation, signal);
    if (!categories.ok && !categories.available) return null;
    const categoryIds = Array.from(new Set(categories.data.map(category => category.id)));
    // Choose the transfer mode and comparison version after category discovery.
    const compare = access?.stale?.state?.complete === categories.ok ? access.stale : undefined;
    const options = { keepUnknownCategories: !categories.ok };
    const request = access?.needsRows()
      ? source.load(categoryIds, controller.signal, options)
      : source.sync(categoryIds, controller.signal, {
        ...options,
        ...(compare ? { previous: { key: `${accountId}|${resource}`, timestamp: compare.timestamp } } : {}),
      });
    const whole = await request.then(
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
      if (categories.ok && !categories.fromCache) fallbackCategories.verified = categories;
      return null;
    }
    const list: WholeList<T> = whole.ok ? whole.list : { data: [], count: 0 };
    const result = list.data ?? [];
    const matched = list.unchanged === undefined && access?.needsRows()
      ? matchingVersion(await previous(), result) : list.unchanged ? compare : undefined;
    const now = Date.now();
    handed = true;
    return {
      ...(pending ? { categories: pending } : {}),
      data: result,
      count: list.count,
      matched,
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
  source: CatalogSource<T>,
  context: CatalogLoadContext,
  loadPrevious: PreviousList<T>,
  fallbackCategories: CategoryOptions<{ id: string }>,
): Promise<CatalogListResult<T>> {
  const { accountId, resource, fetchItems, fetchCategories, itemId } = source;
  const { generation, signal } = context;
  // Partition writes can evict the snapshot, so read a known version first.
  const initial = await loadPrevious();
  ensureCatalogActive(generation, signal);
  const categoryResource = resource === 'vod_all' ? 'vod_categories' : 'series_categories';
  const itemResource = resource === 'vod_all' ? 'vod_streams' : 'series';
  const cursorKey = `${accountId}|${resource}_cursor`;
  const [categories, cursor] = await Promise.all([
    fetchPartition(`${accountId}|${categoryResource}`, context, fetchCategories, fallbackCategories),
    getCachedCatalog<{ nextCategory: string }>(cursorKey),
  ]);
  ensureCatalogActive(generation, signal);
  if (!categories.ok && !categories.available) throw categories.error;
  const categoryIds = Array.from(new Set(categories.data.map(category => category.id)));
  const start = Math.max(0, categoryIds.indexOf(cursor?.data.nextCategory ?? ''));
  const partitions = new Map<string, CatalogPartition<T>>();
  let failed = 0;
  let missing = false;
  let next = 0;
  let afterStarted = 0;
  let firstQueued = categoryIds.length;
  const renewals: PendingRenewal[] = [];
  const batchSize = CONFIG.XTREAM.CATALOG_RENEWAL_BATCH_SIZE;
  const load = async (attempt: PartitionAttempt): Promise<void> => {
    const itemContext = { ...context, attempt };
    while (next < categoryIds.length) {
      const offset = next++;
      const categoryId = categoryIds[(start + offset) % categoryIds.length];
      ensureCatalogActive(generation, signal);
      const partition = await fetchPartition(
        `${accountId}|${itemResource}|${categoryId}`, itemContext,
        requestSignal => fetchItems(categoryId, requestSignal),
      );
      // An earlier request can still be queued when a later one joins a browser download.
      if (attempt.load) {
        if (attempt.load.phase === 'queued') firstQueued = Math.min(firstQueued, offset);
        else afterStarted = Math.max(afterStarted, offset + 1);
        attempt.load = undefined;
      }
      if (!partition.ok) {
        failed++;
        if (!partition.available) missing = true;
      }
      partitions.set(categoryId, partition);
      if (renewals.length >= batchSize) {
        await settlePartitionRenewals(renewals.splice(0, batchSize));
      }
    }
  };
  const attempts = Array.from({ length: CONFIG.XTREAM.CATALOG_LOAD_CONCURRENCY },
    (): PartitionAttempt => ({ renewals }));
  try {
    await Promise.all(attempts.map(load));
  } finally {
    // A shared download can finish after the catalog's caller has left.
    for (const attempt of attempts) attempt.renewals = undefined;
    while (renewals.length) await settlePartitionRenewals(renewals.splice(0, batchSize));
  }
  ensureCatalogActive(generation, signal);
  const budgetExhausted = (!categories.ok || failed > 0) && context.timedOut();
  if (budgetExhausted && categoryIds.length) {
    // Protect a version observed during downloads from eviction by the cursor write.
    if (missing && !initial) await loadPrevious();
    ensureCatalogActive(generation, signal);
    // Rotate even if none succeeded, so slow early categories cannot starve the rest.
    const resume = (start + Math.min(firstQueued, afterStarted)) % categoryIds.length;
    await setCachedCatalog(cursorKey, { nextCategory: categoryIds[resume] },
      StorageService.getXtreamCatalogRefreshIntervalMs());
    ensureCatalogActive(generation, signal);
  }
  // Take the final version after the last write. With no version, merge
  // synchronously so a late reader cannot join between the check and merge.
  const snapshot = loadPrevious(missing);
  const previous = snapshot ? await snapshot : initial;
  ensureCatalogActive(generation, signal);
  if (missing && previous) {
    for (const item of previous.data) {
      const part = partitions.get(item.categoryId);
      if (part && !part.ok && !part.available) part.data.push(item);
    }
  }
  const result: T[] = [];
  const seen = new Map<string, number>();
  let freshSince = categories.ok ? categories.freshSince : 0;
  let failure = categories.ok ? null : { error: categories.error };
  let stale = 0;
  let available = 0;
  let deferred = 0;
  // Merge in server order, not completion order, so cached indexes stay stable.
  for (const categoryId of categoryIds) {
    const partition = partitions.get(categoryId)!;
    if (partition.ok) {
      available++;
      freshSince = Math.min(freshSince, partition.freshSince);
    } else {
      if (partition.deferred) deferred++;
      if (!failure) failure = { error: partition.error };
      if (partition.available || partition.data.length) {
        available++;
        stale++;
      }
    }
    for (const item of partition.data) {
      const id = itemId(item);
      // Some panels repeat the primary ID even in a secondary category's response.
      const member = item.categoryId === categoryId ? item
        : item.categoryId ? mergeMembership(item, { categoryId }) : { ...item, categoryId };
      const position = seen.get(id);
      if (position !== undefined) {
        result[position] = mergeMembership(result[position], member);
        continue;
      }
      seen.set(id, result.length);
      result.push(member);
    }
  }
  if (failure) {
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
    matched: matchingVersion(previous, result),
    state: {
      complete: !failure,
      refreshAfter: failure ? Date.now() + CONFIG.XTREAM.CATALOG_RETRY_DELAY_MS
        : freshSince + StorageService.getXtreamCatalogRefreshIntervalMs(),
      ...(!failure ? { freshSince } : {}),
    },
  };
}

function movieRefetch(account: PlaylistEntry): RefetchList<VodItem> {
  return (signal, access) => {
    const client = clientFor(account);
    return fetchWholeCatalog<VodItem>({
      accountId: account.id, resource: 'vod_all',
      fetchItems: client.getVodStreams, fetchCategories: client.getVodCategories, itemId: item => item.streamId,
      load: client.getAllVodStreams, sync: client.syncAllVodStreams,
    }, signal, access);
  };
}

function seriesRefetch(account: PlaylistEntry): RefetchList<SeriesItem> {
  return (signal, access) => {
    const client = clientFor(account);
    return fetchWholeCatalog<SeriesItem>({
      accountId: account.id, resource: 'series_all',
      fetchItems: client.getSeries, fetchCategories: client.getSeriesCategories, itemId: item => item.seriesId,
      load: client.getAllSeries, sync: client.syncAllSeries,
    }, signal, access);
  };
}

export function loadAllVodStreams(account: PlaylistEntry, signal?: AbortSignal): Promise<VodItem[]> {
  return cachedList(`${account.id}|vod_all`, signal, movieRefetch(account));
}

export function loadAllSeries(account: PlaylistEntry, signal?: AbortSignal): Promise<SeriesItem[]> {
  return cachedList(`${account.id}|series_all`, signal, seriesRefetch(account));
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
  return syncedList(`${account.id}|vod_all`, signal, pageLoadGate, movieRefetch(account));
}

/** The cached series catalog's record, synced off the UI thread; null means use loadAllSeries. */
export function syncAllSeries(
  account: PlaylistEntry,
  signal?: AbortSignal,
  pageLoadGate?: (() => Promise<void>) | null,
): Promise<SearchCacheRecord | null> {
  if (typeof Worker === 'undefined') return Promise.resolve(null);
  return syncedList(`${account.id}|series_all`, signal, pageLoadGate, seriesRefetch(account));
}
