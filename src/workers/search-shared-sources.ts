import type { PreparedNameSearchIndex } from '../utils/channel-search';
import { CONFIG } from '../config';
import { catalogConcealmentTest } from '../utils/catalog-concealment';
import { catalogMemberships } from '../utils/catalog-items';
import { shareCatalogFields } from './catalog-fields';
import { cachedNameDocuments, checkWholeCachedNames } from './search-cache-documents';
import type { CatalogNames } from './search-session-ops';
import {
  cacheEntryMetaId,
  CACHE_META_STORE,
  cacheRecordTimestamp,
  SEARCH_INDEX_STORE,
} from '../services/idb-schema';
import {
  SearchCacheError,
  type CachedRecord,
  type SearchCacheKey,
  type SearchCacheReader,
} from './search-cache-reader';
import {
  buildSourceIndex,
  parseSourceIndex,
  sourceIndexCandidate,
  sourceIndexKey,
  sourceIndexPrefix,
  sourceIndexRecord,
  sourceIndexValue,
  type SourceIndex,
} from './search-source-index';
import type {
  CatalogMembersRequest,
  CatalogMembersResponse,
  SearchCachedNames,
  SearchCacheRecord,
  SearchCatalogRecord,
  SearchIndexCandidate,
  SearchIndexPersistRequest,
  SearchIndexPersistResponse,
  SearchPrewarmRequest,
  SearchPrewarmResponse,
  SearchPrewarmSource,
} from './tasks';

export type ReadSource = (ref: SearchCacheKey) => Promise<CachedRecord | null>;

export interface LoadStats {
  persisted: number;
  built: number;
}

/** A catalog record's names and visible items under one set of rules. */
export interface CatalogView {
  names: CatalogNames;
  items: unknown[];
  // False when some categories failed to load: a title may be missing.
  complete: boolean;
}

// What a shared value was built from, as version tokens rather than the
// objects themselves, so a replaced index or record is not kept alive by it.
export type SharedDep = string | number;

interface SharedEntry {
  deps: readonly SharedDep[];
  request: unknown;
  value: object;
  holders: number;
  // The catalog record a view's items come from, kept while it is held.
  pin?: CachedRecord;
}

const CATALOG_RECORD_STORE = 'catalog-cache';
// Records kept beyond the ones a session ranks or reads: one account's movie
// and series lists.
const CATALOG_RECORD_LIMIT = 2;

const tokens = new WeakMap<object, number>();
let lastToken = 0;

/** A number that stands for `value` without keeping it alive. */
export function versionToken(value: object): number {
  let token = tokens.get(value);
  if (token === undefined) {
    token = ++lastToken;
    tokens.set(value, token);
  }
  return token;
}

// Reads a raw source record and builds its index, one at a time, so at most
// one raw record is alive. A session's request goes first: while one runs,
// a prewarm starts nothing new, and a session's build waits no longer than
// its deadline behind a prewarm build already running.
class BuildLane {
  private busy = false;
  private holds = 0;
  private readonly waiting: Array<{ background: boolean; start: () => void }> = [];
  private readonly turns: Array<() => void> = [];

  // Keeps background work from starting until the returned release.
  hold(): () => void {
    this.holds++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.holds--;
      this.pump();
    };
  }

  // Background work outside the lane, such as metadata probes, waits for
  // the sessions' requests too.
  backgroundTurn(): Promise<void> {
    if (!this.holds) return Promise.resolve();
    return new Promise<void>(resolve => { this.turns.push(resolve); });
  }

  // `deadline` (Date.now() time): a job not started by then leaves the queue
  // and fails with read_timeout.
  run<T>(background: boolean, work: () => Promise<T>, deadline?: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const job = {
        background,
        start: () => {
          if (timer !== null) clearTimeout(timer);
          let running: Promise<T>;
          try {
            running = work();
          } catch (error) {
            running = Promise.reject(error);
          }
          void running.then(resolve, reject).then(() => {
            this.busy = false;
            this.pump();
          });
        },
      };
      this.waiting.push(job);
      this.pump();
      if (deadline === undefined || this.waiting.indexOf(job) < 0) return;
      timer = setTimeout(() => {
        const position = this.waiting.indexOf(job);
        if (position < 0) return;
        this.waiting.splice(position, 1);
        reject(new SearchCacheError('read_timeout'));
      }, Math.max(0, deadline - Date.now()));
    });
  }

  private pump(): void {
    if (!this.holds) {
      for (const turn of this.turns.splice(0)) turn();
    }
    if (this.busy) return;
    let next = -1;
    for (let i = 0; i < this.waiting.length; i++) {
      if (!this.waiting[i].background) {
        next = i;
        break;
      }
    }
    if (next < 0 && this.holds === 0 && this.waiting.length) next = 0;
    if (next < 0) return;
    const job = this.waiting.splice(next, 1)[0];
    this.busy = true;
    job.start();
  }
}

// What every search session in the worker shares: the cache, each source
// record's index, the catalog records, and the values sessions build from
// them, so two sessions with the same inputs hold one copy.
export class SharedSearchSources {
  // The latest catalog record read or written, by key prefix, in LRU order.
  private readonly catalogRecords = new Map<string, CachedRecord>();
  private readonly catalogReadsInFlight = new Map<string, Promise<CachedRecord>>();
  // Adopted lists whose cache write was refused: they serve only their own
  // version, never a durable ref to an older one the page went back to.
  private readonly workerOnly = new WeakSet<CachedRecord>();
  // The latest index of each source record, by key prefix, for this worker's life.
  private readonly sources = new Map<string, SourceIndex>();
  // Index keys already stored or offered for storing, so none is offered twice.
  private readonly offered = new Set<string>();
  // A session's load of a source in flight, so none runs twice at once.
  private readonly loading = new Map<string, Promise<void>>();
  private readonly lane = new BuildLane();
  // Catalog records a session reads or ranks, by how many hold each.
  private readonly pins = new Map<CachedRecord, number>();
  private readonly entries: SharedEntry[] = [];

  constructor(readonly cache: SearchCacheReader | null) {}

  // The value built from `deps` and `request` (by value), which a session
  // holds until it releases it. A new value takes over `pin`; a shared one
  // already has its own.
  take<T extends object>(deps: readonly SharedDep[], request: unknown, build: () => T, pin?: CachedRecord): T {
    for (const entry of this.entries) {
      if (sameValue(entry.deps, deps) && sameValue(entry.request, request)) {
        entry.holders++;
        if (pin) this.unpin(pin);
        return entry.value as T;
      }
    }
    const value = build();
    this.entries.push(pin ? { deps, request, value, holders: 1, pin } : { deps, request, value, holders: 1 });
    return value;
  }

  release(value: object): void {
    let position = -1;
    for (let i = 0; i < this.entries.length; i++) {
      if (this.entries[i].value === value) {
        position = i;
        break;
      }
    }
    if (position < 0) return;
    const entry = this.entries[position];
    if (--entry.holders > 0) return;
    this.entries.splice(position, 1);
    if (entry.pin) this.unpin(entry.pin);
  }

  // A session's whole cached-index request goes before any prewarm work.
  foreground(): () => void {
    return this.lane.hold();
  }

  async prewarm(request: SearchPrewarmRequest): Promise<SearchPrewarmResponse> {
    this.forgetOffers(request.reoffer);
    const persist: SearchIndexCandidate[] = [];
    const skipped: NonNullable<SearchPrewarmResponse['skipped']> = [];
    for (const source of request.sources) {
      await this.lane.backgroundTurn();
      const ref = await this.prewarmProbe(source, persist, skipped);
      if (!ref) continue;
      if (ref.store === CATALOG_RECORD_STORE && ref.timestamp !== undefined) {
        await this.prewarmCatalog({ ...ref, timestamp: ref.timestamp }, persist, skipped);
      } else {
        await this.lane.run(true, () => this.prewarmBuild(ref, persist, skipped));
      }
    }
    return skipped.length ? { persist, skipped } : { persist };
  }

  async persist(request: SearchIndexPersistRequest): Promise<SearchIndexPersistResponse> {
    const written: string[] = [];
    const failed: NonNullable<SearchIndexPersistResponse['failed']> = [];
    for (const entry of request.entries) {
      const index = this.sources.get(entry.prefix);
      if (!this.cache || !index || index.key !== entry.key) continue;
      try {
        await this.cache.write(
          SEARCH_INDEX_STORE,
          { ...sourceIndexRecord(index), ...entry.fields },
          CONFIG.SEARCH.INDEX_WRITE_TIMEOUT_MS,
        );
        written.push(entry.key);
      } catch (error) {
        failed.push({ key: entry.key, reason: failureReason(error) });
      }
    }
    return failed.length ? { written, failed } : { written };
  }

  // The page declined to store these, as when playback took the worker: the
  // next index or prewarm that reaches them offers them again.
  forgetOffers(keys: string[] | undefined): void {
    if (!Array.isArray(keys)) return;
    for (const key of keys) this.offered.delete(key);
  }

  // A stored index skips reading and folding the source record; a missing or
  // outdated one is rebuilt from the record and offered for storing.
  loadSource(
    ref: SearchCacheRecord,
    read: ReadSource,
    persist: SearchIndexCandidate[],
    loaded: LoadStats,
    deadline?: number,
  ): Promise<SourceIndex> {
    return this.exclusive(sourceIndexPrefix(ref.store, ref.key), async () => {
      const known = this.knownSource(ref, persist);
      if (known) {
        loaded.persisted++;
        return known;
      }
      const stored = parseSourceIndex(ref, await readOptional(read, sourceIndexKey(ref)));
      if (stored) {
        this.retainStoredIndex(stored);
        loaded.persisted++;
        return stored;
      }
      return this.lane.run(false, async () => {
        // A prewarm may have built it meanwhile.
        const prewarmed = this.knownSource(ref, persist);
        if (prewarmed) {
          loaded.persisted++;
          return prewarmed;
        }
        const built = buildSourceIndex(ref, await read(ref));
        this.sources.set(built.prefix, built);
        this.offer(built, persist);
        loaded.built++;
        return built;
      }, deadline);
    });
  }

  retainStoredIndex(index: SourceIndex): void {
    this.offered.add(index.key);
    this.sources.set(index.prefix, index);
  }

  private knownSource(ref: SearchCacheRecord, persist: SearchIndexCandidate[]): SourceIndex | null {
    const known = this.sources.get(sourceIndexPrefix(ref.store, ref.key));
    if (!known || known.sourceTimestamp !== ref.timestamp) return null;
    // Built here but declined by the page: offered once more.
    if (!this.offered.has(known.key)) this.offer(known, persist);
    return known;
  }

  // The names come from the record's search index and the items from the
  // record itself, which is read once and kept while a session ranks it.
  // The caller holds the view until it releases it.
  async catalogView(
    request: SearchCatalogRecord,
    idField: 'streamId' | 'seriesId',
    persist: SearchIndexCandidate[],
    loaded: LoadStats,
  ): Promise<CatalogView> {
    // Pinned from the moment it is read, so no other read evicts it before
    // the view takes it over.
    const record = await this.catalogRecord(request.record, true, true);
    try {
      return await this.pinnedView(record, request, idField, persist, loaded);
    } catch (error) {
      this.unpin(record);
      throw error;
    }
  }

  private async pinnedView(
    record: CachedRecord,
    request: SearchCatalogRecord,
    idField: 'streamId' | 'seriesId',
    persist: SearchIndexCandidate[],
    loaded: LoadStats,
  ): Promise<CatalogView> {
    // The stored record may be newer than the page's reference; its names
    // must come from the same version as its items.
    const ref = { ...request.record, timestamp: cacheRecordTimestamp(record) };
    // A large record can take the whole cache-read budget, so its index gets
    // the catalog's own and does not fail the other sources' reads.
    const read: ReadSource = async (key) => {
      if (key.store === ref.store && key.key === ref.key) return record;
      if (!this.cache) throw new SearchCacheError('unavailable');
      try {
        return await this.cache.read(key, CONFIG.SEARCH.CATALOG_READ_TIMEOUT_MS);
      } catch (error) {
        throw error instanceof SearchCacheError ? error : new SearchCacheError('read_failed');
      }
    };
    const index = await this.loadSource(ref, read, persist, loaded, Date.now() + CONFIG.SEARCH.CATALOG_READ_TIMEOUT_MS);
    const list = record.data as Array<Record<string, unknown>>;
    if (index.length !== list.length) throw new SearchCacheError('record_changed');
    const rules = { idField, concealment: request.concealment };
    const complete = (record.state as { complete?: boolean } | undefined)?.complete !== false;
    return this.take([versionToken(record), index.key], rules, () => filteredView(list, index, rules, complete), record);
  }

  /**
   * The catalog list stored under `ref`, or null when it is gone or unreadable.
   * `exact`: only that version, never a newer one kept here.
   */
  async catalogList(ref: SearchCacheRecord, exact = false): Promise<unknown[] | null> {
    try {
      const record = await this.catalogRecord(ref);
      return exact && cacheRecordTimestamp(record) !== ref.timestamp ? null : record.data as unknown[];
    } catch {
      return null;
    }
  }

  async catalogMembers(request: CatalogMembersRequest): Promise<CatalogMembersResponse | null> {
    const record = await this.catalogRecord(request.record).catch(() => null);
    if (!record || !Array.isArray(record.data)) return null;
    const complete = (record.state as { complete?: boolean } | undefined)?.complete !== false;
    return { ...catalogMemberships(record.data, request.idField, request.ids), complete };
  }

  /** Keeps a catalog record the worker just wrote, so search need not read it back. */
  // Writes arrive in order, so the one just written wins even if a clock
  // moved backwards gave it an older timestamp.
  retainCatalogRecord(store: string, record: CachedRecord, workerOnly = false): void {
    if (store !== CATALOG_RECORD_STORE || !Array.isArray(record.data)) return;
    if (workerOnly) this.workerOnly.add(record);
    // The put has already cloned the record, so sharing in place is safe.
    shareCatalogFields(record.data);
    const prefix = sourceIndexPrefix(store, String(record.key));
    this.catalogRecords.delete(prefix);
    this.keepCatalogRecord(prefix, record);
    this.trimCatalogRecords();
  }

  // Runs `work` once the same source's load in flight is done.
  private exclusive<T>(prefix: string, work: () => Promise<T>): Promise<T> {
    const before = this.loading.get(prefix);
    const run = before ? before.then(work) : work();
    const settled = run.then(() => undefined, () => undefined);
    this.loading.set(prefix, settled);
    void settled.then(() => {
      if (this.loading.get(prefix) === settled) this.loading.delete(prefix);
    });
    return run;
  }

  private pin(record: CachedRecord): void {
    this.pins.set(record, (this.pins.get(record) ?? 0) + 1);
  }

  private unpin(record: CachedRecord): void {
    const count = (this.pins.get(record) ?? 0) - 1;
    if (count > 0) this.pins.set(record, count);
    else this.pins.delete(record);
    this.trimCatalogRecords();
  }

  // A prewarm reads without keeping, so the record stays only once a session
  // uses it. Every reader of one version gets the same object, so a version
  // is never alive twice; `pin` pins it before any other is trimmed.
  async catalogRecord(
    ref: SearchCacheRecord,
    keep = true,
    pin = false,
    timeoutMs: number = CONFIG.SEARCH.CATALOG_READ_TIMEOUT_MS,
    // The caller checks the version itself, so an older one is no error.
    olderServes = false,
  ): Promise<CachedRecord> {
    const prefix = sourceIndexPrefix(ref.store, ref.key);
    let record = this.catalogRecords.get(prefix);
    // A newer kept version serves as well; catalogView takes its timestamp.
    if (!record || !this.serves(record, ref.timestamp)) {
      // One read per record at a time; a caller that wants a newer version
      // than the one in flight returned reads again.
      const inFlight = this.catalogReadsInFlight.get(prefix);
      let read = inFlight ? await inFlight.catch(() => null) : null;
      if (!read || cacheRecordTimestamp(read) < ref.timestamp) {
        const started = this.readCatalogRecord(ref, timeoutMs);
        this.catalogReadsInFlight.set(prefix, started);
        const done = (): void => {
          if (this.catalogReadsInFlight.get(prefix) === started) this.catalogReadsInFlight.delete(prefix);
        };
        started.then(done, done);
        read = await started;
      }
      // Only an older version is stored: the newer one asked for was a list
      // this worker kept and has let go of, which the page syncs again.
      const kept = this.catalogRecords.get(prefix);
      if (!olderServes && cacheRecordTimestamp(read) < ref.timestamp
        && !(kept && this.serves(kept, ref.timestamp))) {
        throw new SearchCacheError('record_missing');
      }
      record = this.canonicalRecord(prefix, read, keep);
    } else if (keep) {
      this.keepCatalogRecord(prefix, record);
    }
    if (pin) this.pin(record);
    if (keep) this.trimCatalogRecords();
    return record;
  }

  private serves(kept: CachedRecord, timestamp: number): boolean {
    const keptAt = cacheRecordTimestamp(kept);
    return this.workerOnly.has(kept) ? keptAt === timestamp : keptAt >= timestamp;
  }

  // The kept object of the same or a newer version stands for `read`.
  private canonicalRecord(prefix: string, read: CachedRecord, keep: boolean): CachedRecord {
    const kept = this.catalogRecords.get(prefix);
    if (kept && this.serves(kept, cacheRecordTimestamp(read))) {
      if (keep) this.keepCatalogRecord(prefix, kept);
      return kept;
    }
    if (keep) {
      // The page went back to a durable version, so the adopted one goes.
      if (kept && this.workerOnly.has(kept)) this.catalogRecords.delete(prefix);
      this.keepCatalogRecord(prefix, read);
    }
    return read;
  }

  private async readCatalogRecord(ref: SearchCacheRecord, timeoutMs: number): Promise<CachedRecord> {
    if (!this.cache) throw new SearchCacheError('unavailable');
    let raw: CachedRecord | null;
    try {
      raw = await this.cache.read(ref, timeoutMs);
    } catch (error) {
      throw error instanceof SearchCacheError ? error : new SearchCacheError('read_failed');
    }
    if (!raw) throw new SearchCacheError('record_missing');
    if (!Array.isArray(raw.data)) throw new SearchCacheError('record_invalid');
    shareCatalogFields(raw.data);
    return raw;
  }

  // A slow read of an older version never replaces a newer one kept meanwhile.
  private keepCatalogRecord(prefix: string, record: CachedRecord): void {
    const kept = this.catalogRecords.get(prefix);
    if (kept && cacheRecordTimestamp(kept) > cacheRecordTimestamp(record)) return;
    this.catalogRecords.delete(prefix);
    this.catalogRecords.set(prefix, record);
  }

  // A record a session reads or ranks stays, past the limit if need be; the
  // least recently used of the others go.
  private trimCatalogRecords(): void {
    let excess = this.catalogRecords.size - CATALOG_RECORD_LIMIT;
    if (excess <= 0) return;
    const evictable: string[] = [];
    this.catalogRecords.forEach((record, prefix) => {
      if (!this.pins.has(record)) evictable.push(prefix);
    });
    for (const prefix of evictable) {
      if (excess-- <= 0) break;
      this.catalogRecords.delete(prefix);
    }
  }

  private offer(index: SourceIndex, persist: SearchIndexCandidate[]): void {
    if (this.offered.has(index.key)) return;
    this.offered.add(index.key);
    persist.push(sourceIndexCandidate(index));
  }

  // Looks for a stored or known index outside the lane, so a stalled probe
  // holds up no session's build. What still needs building comes back,
  // with its timestamp when known.
  private async prewarmProbe(
    source: SearchPrewarmSource,
    persist: SearchIndexCandidate[],
    skipped: NonNullable<SearchPrewarmResponse['skipped']>,
  ): Promise<SearchPrewarmSource | undefined> {
    const cache = this.cache;
    if (!cache) return;
    const timeout = CONFIG.SEARCH.PREWARM_READ_TIMEOUT_MS;
    const prefix = sourceIndexPrefix(source.store, source.key);
    try {
      let timestamp = source.timestamp;
      if (timestamp === undefined) {
        const meta = await cache.read({
          store: CACHE_META_STORE,
          key: cacheEntryMetaId(source.store, source.key),
        }, timeout);
        if (meta && typeof meta.timestamp === 'number') timestamp = meta.timestamp;
      }
      if (timestamp !== undefined) {
        const ref: SearchCacheRecord = { store: source.store, key: source.key, timestamp };
        const key = sourceIndexKey(ref);
        if (this.offered.has(key) && this.sources.get(prefix)?.key === key) return;
        if (await cache.count({ store: SEARCH_INDEX_STORE, key }, timeout) > 0) {
          this.offered.add(key);
          return;
        }
        const known = this.sources.get(prefix);
        if (known?.key === key) {
          this.offer(known, persist);
          return;
        }
      }
      return timestamp === undefined ? { store: source.store, key: source.key } : { ...source, timestamp };
    } catch (error) {
      skipped.push({ store: source.store, reason: failureReason(error) });
    }
    return undefined;
  }

  private async prewarmBuild(
    source: SearchPrewarmSource,
    persist: SearchIndexCandidate[],
    skipped: NonNullable<SearchPrewarmResponse['skipped']>,
  ): Promise<void> {
    const cache = this.cache;
    if (!cache) return;
    // A session may have built it while this waited for the lane.
    if (source.timestamp !== undefined && this.prewarmedMeanwhile({ ...source, timestamp: source.timestamp }, persist)) return;
    try {
      const raw = await cache.read(source, CONFIG.SEARCH.PREWARM_READ_TIMEOUT_MS);
      if (!raw) {
        skipped.push({ store: source.store, reason: 'missing' });
        return;
      }
      const built = buildSourceIndex({
        store: source.store,
        key: source.key,
        timestamp: source.timestamp ?? cacheRecordTimestamp(raw),
      }, raw);
      this.sources.set(built.prefix, built);
      this.offer(built, persist);
    } catch (error) {
      skipped.push({ store: source.store, reason: failureReason(error) });
    }
  }

  private prewarmedMeanwhile(ref: SearchCacheRecord, persist: SearchIndexCandidate[]): boolean {
    const key = sourceIndexKey(ref);
    const known = this.sources.get(sourceIndexPrefix(ref.store, ref.key));
    if (known?.key !== key) return false;
    this.offer(known, persist);
    return true;
  }

  // The record is read inside the lane, so no raw record waits outside it;
  // a session reading it meanwhile shares the read.
  private async prewarmCatalog(
    ref: SearchCacheRecord,
    persist: SearchIndexCandidate[],
    skipped: NonNullable<SearchPrewarmResponse['skipped']>,
  ): Promise<void> {
    await this.lane.run(true, async () => {
      if (this.prewarmedMeanwhile(ref, persist)) return;
      let raw: CachedRecord;
      try {
        raw = await this.catalogRecord(ref, false);
      } catch (error) {
        const missing = error instanceof SearchCacheError && error.reason === 'record_missing';
        skipped.push({ store: ref.store, reason: missing ? 'missing' : failureReason(error) });
        return;
      }
      const read = { ...ref, timestamp: cacheRecordTimestamp(raw) };
      if (this.prewarmedMeanwhile(read, persist)) return;
      const built = buildSourceIndex(read, raw);
      this.sources.set(built.prefix, built);
      this.offer(built, persist);
    });
  }
}

function filteredView(
  list: Array<Record<string, unknown>>,
  index: SourceIndex,
  rules: { idField: 'streamId' | 'seriesId'; concealment: SearchCatalogRecord['concealment'] },
  complete: boolean,
): CatalogView {
  if (!rules.concealment) return { names: packedNames(index), items: list, complete };
  const concealed = catalogConcealmentTest(rules.concealment);
  const names: string[] = [];
  const items: unknown[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (concealed(String(item[rules.idField]), String(item.categoryId ?? ''),
      Array.isArray(item.categoryIds) ? item.categoryIds : undefined)) continue;
    names.push(sourceIndexValue(index, i, 0));
    items.push(item);
  }
  return { names: foldedNames(names), items, complete };
}

export function foldedNames(values: string[]): PreparedNameSearchIndex<number> {
  const items: number[] = new Array(values.length);
  for (let i = 0; i < values.length; i++) items[i] = i;
  return { items, values };
}

// A catalog index holds one field per item, so its text and ends are the names as they are.
function packedNames(index: SourceIndex): CatalogNames {
  if (index.fields !== 1) {
    const names: string[] = new Array(index.length);
    for (let i = 0; i < index.length; i++) names[i] = sourceIndexValue(index, i, 0);
    return foldedNames(names);
  }
  return { text: index.text, ends: index.ends };
}

/** The page's cached names: packed when they are the whole record in order. */
export function cachedCatalogNames(
  index: SourceIndex,
  request: SearchCachedNames,
): CatalogNames {
  if (request.selection || index.fields !== 1) return foldedNames(cachedNameDocuments(index, request));
  checkWholeCachedNames(index, request);
  return packedNames(index);
}

export function failureReason(error: unknown): string {
  return error instanceof SearchCacheError ? error.reason : 'read_failed';
}

async function readOptional(read: ReadSource, key: string): Promise<CachedRecord | null> {
  try {
    return await read({ store: SEARCH_INDEX_STORE, key });
  } catch (error) {
    if (failureReason(error) === 'store_missing') return null;
    throw error;
  }
}

// Structural equality of plain request data: arrays, typed arrays, and objects.
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (ArrayBuffer.isView(left) || ArrayBuffer.isView(right)) {
    const a = left as unknown as ArrayLike<unknown>;
    const b = right as unknown as ArrayLike<unknown>;
    if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) {
    const b = right as unknown[];
    if (left.length !== b.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (!sameValue(left[i], b[i])) return false;
    }
    return true;
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !sameValue(a[key], b[key])) return false;
  }
  return true;
}
