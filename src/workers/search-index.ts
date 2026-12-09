import type { SearchScript } from '../utils/transliterate';
import {
  expandedQueries,
  hasMultilingualSynonyms,
  transliterates,
  foldSearchText,
  namesHaveScript,
  preparedHaveScript,
  prepareFoldedSearchItem,
  rankExpanded,
  rankPreparedNamesTopK,
  rankPreparedTopK,
  type PreparedNameSearchIndex,
  type PreparedSearchItem,
} from '../utils/channel-search';
import { CONFIG } from '../config';
import type { SeriesItem, VodItem } from '../types';
import {
  cachedChannelDocuments,
  cachedNameDocuments,
  cachedProgrammeRuns,
  checkProgrammeRuns,
  foldDocuments,
  joinProgrammeRuns,
} from './search-cache-documents';
import { matchGuideRuns, type CachedChannelSource } from './search-guide-match';
import { SearchCacheError, type CachedRecord, type SearchCacheReader } from './search-cache-reader';
import type { SourceIndex } from './search-source-index';
import {
  failureReason,
  foldedNames,
  SharedSearchSources,
  versionToken,
  type CatalogView,
  type LoadStats,
  type ReadSource,
} from './search-shared-sources';
import type {
  CatalogMembersRequest,
  CatalogMembersResponse,
  SearchCacheRecord,
  SearchCachedProgrammes,
  SearchCatalogRecord,
  SearchGuideProgrammes,
  SearchDeliveredItems,
  SearchIndexCandidate,
  SearchIndexChunk,
  SearchIndexPersistRequest,
  SearchIndexPersistResponse,
  SearchIndexRequest,
  SearchIndexResponse,
  SearchIndexSource,
  SearchIndexUnresolved,
  SearchOwner,
  SearchProgrammeRuns,
  SearchPrewarmRequest,
  SearchPrewarmResponse,
  SearchQueryRequest,
  SearchQueryResponse,
  SearchRankedIndices,
  SearchReleaseRequest,
} from './tasks';

const CATALOG_RECORD_STORE = 'catalog-cache';

interface CatalogRead {
  source: 'movies' | 'series';
  record: SearchCatalogRecord;
  idField: 'streamId' | 'seriesId';
}

// Channel documents read from the playlist cache, which programmes join.
interface SharedChannels {
  documents: string[][];
  source: CachedChannelSource;
  items: PreparedSearchItem<number>[];
}

interface SharedProgrammes {
  items: PreparedSearchItem<number>[];
  runs: SearchProgrammeRuns | null;
}

// A posted name index takes precedence over the catalog record of its group.
function catalogReads(request: SearchIndexRequest): CatalogRead[] {
  const reads: CatalogRead[] = [];
  if (request.catalogMovies && !request.cachedMovies) {
    reads.push({ source: 'movies', record: request.catalogMovies, idField: 'streamId' });
  }
  if (request.catalogSeries && !request.cachedSeries) {
    reads.push({ source: 'series', record: request.catalogSeries, idField: 'seriesId' });
  }
  return reads;
}

// The page's messages are untrusted input to the worker's shared state.
function validSession(request: { owner?: unknown; sessionId?: unknown } | null | undefined): boolean {
  if (!request || (request.owner !== 'search' && request.owner !== 'companion')) return false;
  const id = request.sessionId;
  return typeof id === 'number' && Number.isInteger(id) && id >= 0;
}

// The search index of every owner in the worker. Each owner's session is
// isolated; what they read from the cache is shared.
export class SearchWorkerIndex {
  private readonly shared: SharedSearchSources;
  private readonly sessions = new Map<SearchOwner, SearchWorkerSession>();

  constructor(cache: SearchCacheReader | null = null) {
    this.shared = new SharedSearchSources(cache);
  }

  index(request: SearchIndexRequest): SearchIndexResponse | Promise<SearchIndexResponse> {
    if (!validSession(request)) return { accepted: false };
    this.shared.forgetOffers(request.reoffer);
    let session = this.sessions.get(request.owner);
    if (!session) {
      if (!request.reset) return { accepted: false };
      session = new SearchWorkerSession(this.shared);
      this.sessions.set(request.owner, session);
    }
    return session.index(request);
  }

  query(request: SearchQueryRequest): SearchQueryResponse | null | Promise<SearchQueryResponse | null> {
    if (!validSession(request)) return null;
    const session = this.sessions.get(request.owner);
    return session ? session.query(request) : null;
  }

  release(request: SearchReleaseRequest): SearchIndexResponse | Promise<SearchIndexResponse> {
    if (!validSession(request)) return { accepted: false };
    const session = this.sessions.get(request.owner);
    return session ? session.release(request.sessionId) : { accepted: false };
  }

  prewarm(request: SearchPrewarmRequest): Promise<SearchPrewarmResponse> {
    return this.shared.prewarm(request);
  }

  persist(request: SearchIndexPersistRequest): Promise<SearchIndexPersistResponse> {
    return this.shared.persist(request);
  }

  /** The catalog list stored under `ref`, or null when it is gone or unreadable. */
  catalogList(ref: SearchCacheRecord): Promise<unknown[] | null> {
    return this.shared.catalogList(ref);
  }

  catalogMembers(request: CatalogMembersRequest): Promise<CatalogMembersResponse | null> {
    return this.shared.catalogMembers(request);
  }

  /** Keeps a catalog record the worker just wrote, so search need not read it back. */
  retainCatalogRecord(store: string, record: CachedRecord): void {
    this.shared.retainCatalogRecord(store, record);
  }
}

// One owner's index: its sources reference the shared values they came
// from, and its requests run in their own order.
class SearchWorkerSession {
  sessionId: number | null = null;
  private channels: PreparedSearchItem<number>[] = [];
  // Folded channel documents, which cached programme documents are joined with.
  private channelDocuments: string[][] = [];
  // Where the channel documents came from, when the worker read them itself;
  // guide matching needs the fields behind them.
  private channelSource: CachedChannelSource | null = null;
  private programmes: PreparedSearchItem<number>[] = [];
  private movies = emptyNames();
  private series = emptyNames();
  // The record items behind each catalog name when the worker read the
  // catalog itself; null when the page posted the names.
  private movieItems: VodItem[] | null = null;
  private seriesItems: SeriesItem[] | null = null;
  // Which of those items the page has been sent since the epoch began.
  private delivery = newDelivery(0);
  private pending: Promise<void> | null = null;
  // Bumped by each reset and catalog request, so an older read never swaps in.
  private readonly catalogTickets = { movies: 0, series: 0 };
  private staging: Partial<Record<SearchIndexSource, { documents: string[][]; names: string[] }>> = {};
  // The shared value each source ranks, which this session holds.
  private readonly held: Partial<Record<SearchIndexSource, object>> = {};

  constructor(private readonly shared: SharedSearchSources) {}

  // Requests run in arrival order, so a query never sees a half-read cache.
  // A catalog record is read outside that order, so queries keep ranking the
  // other sources meanwhile, and only its swap-in waits for its turn.
  index(request: SearchIndexRequest): SearchIndexResponse | Promise<SearchIndexResponse> {
    const catalogs = catalogReads(request);
    if (!catalogs.length) return this.serialize(() => this.applyIndex(request));
    let tickets: number[] = [];
    const head = this.serialize(() => {
      const response = this.applyIndex(request);
      if (request.sessionId === this.sessionId) {
        tickets = catalogs.map(catalog => ++this.catalogTickets[catalog.source]);
      }
      return response;
    });
    return Promise.resolve(head).then(response => (
      response.accepted ? this.indexCatalogs(request, catalogs, tickets, response) : response
    ));
  }

  query(request: SearchQueryRequest): SearchQueryResponse | null | Promise<SearchQueryResponse | null> {
    return this.serialize(() => this.runQuery(request));
  }

  // Lets go of every shared value, so records only this session ranked can go.
  release(sessionId: number): SearchIndexResponse | Promise<SearchIndexResponse> {
    return this.serialize(() => {
      if (sessionId !== this.sessionId) return { accepted: false };
      this.sessionId = null;
      this.clearAll();
      return { accepted: true };
    });
  }

  private serialize<T>(work: () => T | Promise<T>): T | Promise<T> {
    if (this.pending) return this.track(this.pending.then(work));
    const result = work();
    return result instanceof Promise ? this.track(result) : result;
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const pending = work.then(() => undefined, () => undefined);
    this.pending = pending;
    void pending.then(() => {
      if (this.pending === pending) this.pending = null;
    });
    return work;
  }

  private clearAll(): void {
    this.catalogTickets.movies++;
    this.catalogTickets.series++;
    this.staging = {};
    this.clear('channels');
    this.clear('programmes');
    this.clear('movies');
    this.clear('series');
  }

  private applyIndex(request: SearchIndexRequest): SearchIndexResponse | Promise<SearchIndexResponse> {
    if (request.reset) {
      this.sessionId = request.sessionId;
      this.clearAll();
    } else if (request.sessionId !== this.sessionId) {
      return { accepted: false };
    }
    // Names that arrive another way supersede a catalog read in flight.
    if (request.cachedMovies) this.catalogTickets.movies++;
    if (request.cachedSeries) this.catalogTickets.series++;

    if (request.chunk && !this.applyChunk(request.chunk)) return { accepted: false };
    if (!request.cachedChannels && !request.cachedProgrammes
        && !request.guideProgrammes
        && !request.cachedMovies && !request.cachedSeries
        && !request.catalogMovies && !request.catalogSeries) {
      return { accepted: true };
    }
    return this.applyCached(request);
  }

  private async applyCached(request: SearchIndexRequest): Promise<SearchIndexResponse> {
    const release = this.shared.foreground();
    try {
      return await this.readCached(request);
    } finally {
      release();
    }
  }

  private async readCached(request: SearchIndexRequest): Promise<SearchIndexResponse> {
    const deadline = Date.now() + CONFIG.SEARCH.CACHE_READ_TIMEOUT_MS;
    const cache = this.shared.cache;
    let readFailure: string | null = null;
    // Each record is read on its own and dropped once its text is extracted,
    // so at most one raw record is alive at a time.
    const read: ReadSource = async (ref) => {
      if (readFailure) throw new SearchCacheError(readFailure);
      const remaining = deadline - Date.now();
      try {
        if (!cache) throw new SearchCacheError('unavailable');
        if (remaining <= 0) throw new SearchCacheError('read_timeout');
        // A catalog record shares the read, and the kept copy, of any other reader.
        if (ref.store === CATALOG_RECORD_STORE && typeof (ref as SearchCacheRecord).timestamp === 'number') {
          return await this.shared.catalogRecord(ref as SearchCacheRecord, false, false, remaining);
        }
        return await cache.read(ref, remaining);
      } catch (error) {
        const reason = failureReason(error);
        if (reason === 'record_missing') return null;
        if (reason !== 'store_missing') readFailure = reason;
        throw error;
      }
    };
    const persist: SearchIndexCandidate[] = [];
    const loaded: LoadStats = { persisted: 0, built: 0 };
    const load = (ref: SearchCacheRecord) => this.shared.loadSource(ref, read, persist, loaded, deadline);
    const unresolved: SearchIndexUnresolved[] = [];
    const resolve = async (source: SearchIndexSource, build: () => Promise<void>): Promise<void> => {
      try {
        await build();
      } catch (error) {
        // The page posts this source next; until then queries must not rank
        // previous channels or programmes against its new rows.
        if (source === 'channels' || source === 'programmes') this.clear(source);
        unresolved.push({ source, reason: failureReason(error) });
      }
    };
    const { cachedChannels, cachedProgrammes, guideProgrammes, cachedMovies, cachedSeries } = request;
    let programmeRuns: SearchProgrammeRuns | null = null;
    if (cachedChannels) {
      await resolve('channels', async () => {
        const index = await load(cachedChannels.record);
        const channels = this.shared.take<SharedChannels>([index.key], cachedChannels, () => {
          const documents = cachedChannelDocuments(index, cachedChannels);
          return { documents, source: { index, request: cachedChannels }, items: prepareFolded(documents) };
        });
        this.hold('channels', channels);
        this.channelDocuments = channels.documents;
        this.channelSource = channels.source;
        this.channels = channels.items;
      });
    }
    if (cachedProgrammes) {
      if (unresolved.some(entry => entry.source === 'channels')) {
        this.clear('programmes');
        unresolved.push({ source: 'programmes', reason: 'channels_unresolved' });
      } else {
        await resolve('programmes', async () => {
          checkProgrammeRuns(cachedProgrammes);
          const indexes: SourceIndex[] = [];
          for (const record of cachedProgrammes.records) indexes.push(await load(record));
          this.useProgrammes(this.programmesOf(indexes, [], cachedProgrammes, cachedProgrammes, null));
        });
      }
    }
    if (guideProgrammes) {
      const channelSource = this.channelSource;
      if (unresolved.some(entry => entry.source === 'channels') || !channelSource) {
        this.clear('programmes');
        unresolved.push({ source: 'programmes', reason: 'channels_unresolved' });
      } else {
        await resolve('programmes', async () => {
          const guides: Array<SourceIndex | null> = [];
          for (const source of guideProgrammes.sources) {
            guides.push(source.record ? await load(source.record) : null);
          }
          const matched = matchGuideRuns(channelSource, guideProgrammes, guides);
          const indexes: SourceIndex[] = [];
          for (const record of matched.records) indexes.push(await load(record));
          const matchedFrom = guides.filter((guide): guide is SourceIndex => !!guide);
          const programmes = this.programmesOf(indexes, matchedFrom, guideProgrammes, matched, {
            channels: matched.runChannels,
            counts: matched.runCounts,
          });
          this.useProgrammes(programmes);
          programmeRuns = programmes.runs;
        });
      }
    }
    if (cachedMovies) {
      await resolve('movies', async () => {
        const index = await load(cachedMovies.record);
        const names = this.shared.take([index.key], cachedMovies, () => foldedNames(cachedNameDocuments(index, cachedMovies)));
        this.clear('movies');
        this.hold('movies', names);
        this.movies = names;
      });
    }
    if (cachedSeries) {
      await resolve('series', async () => {
        const index = await load(cachedSeries.record);
        const names = this.shared.take([index.key], cachedSeries, () => foldedNames(cachedNameDocuments(index, cachedSeries)));
        this.clear('series');
        this.hold('series', names);
        this.series = names;
      });
    }
    const response: SearchIndexResponse = { accepted: true, loaded };
    if (unresolved.length) response.unresolved = unresolved;
    if (persist.length) response.persist = persist;
    if (programmeRuns) response.programmeRuns = programmeRuns;
    return response;
  }

  // Programme documents join the channel documents, so they are shared only
  // with a session ranking the same channels.
  private programmesOf(
    indexes: SourceIndex[],
    guides: SourceIndex[],
    request: SearchCachedProgrammes | SearchGuideProgrammes,
    runsRequest: SearchCachedProgrammes,
    runs: SearchProgrammeRuns | null,
  ): SharedProgrammes {
    const channelDocuments = this.channelDocuments;
    const deps = [versionToken(channelDocuments), ...guides.map(guide => guide.key), ...indexes.map(index => index.key)];
    return this.shared.take<SharedProgrammes>(deps, request, () => {
      const extracted: Array<string[][] | undefined> = [];
      for (let record = 0; record < runsRequest.records.length; record++) {
        cachedProgrammeRuns(indexes[record], record, runsRequest, channelDocuments, extracted);
      }
      return { items: prepareFolded(joinProgrammeRuns(extracted, runsRequest)), runs };
    });
  }

  private useProgrammes(programmes: SharedProgrammes): void {
    this.hold('programmes', programmes);
    this.programmes = programmes.items;
  }

  // Taken before the previous value is let go, so a value kept across the
  // swap is never dropped and rebuilt.
  private hold(source: SearchIndexSource, value: object | null): void {
    const previous = this.held[source];
    if (value) this.held[source] = value;
    else delete this.held[source];
    if (previous) this.shared.release(previous);
  }

  private async indexCatalogs(
    request: SearchIndexRequest,
    catalogs: CatalogRead[],
    tickets: number[],
    head: SearchIndexResponse,
  ): Promise<SearchIndexResponse> {
    const persist = head.persist ? head.persist.slice() : [];
    const loaded = head.loaded ? { ...head.loaded } : { persisted: 0, built: 0 };
    const unresolved = head.unresolved ? head.unresolved.slice() : [];
    for (let i = 0; i < catalogs.length; i++) {
      const { source, record, idField } = catalogs[i];
      // Released or superseded meanwhile: the read would only be dropped.
      if (this.sessionId !== request.sessionId || this.catalogTickets[source] !== tickets[i]) continue;
      let catalog: CatalogView | null = null;
      let reason = '';
      try {
        catalog = await this.shared.catalogView(record, idField, persist, loaded);
      } catch (error) {
        reason = failureReason(error);
      }
      await this.serialize(() => {
        if (this.sessionId !== request.sessionId || this.catalogTickets[source] !== tickets[i]) {
          if (catalog) this.shared.release(catalog);
          return;
        }
        if (!catalog) {
          unresolved.push({ source, reason });
        } else if (source === 'movies') {
          this.clear('movies');
          this.hold('movies', catalog);
          this.movies = catalog.names;
          this.movieItems = catalog.items as VodItem[];
        } else {
          this.clear('series');
          this.hold('series', catalog);
          this.series = catalog.names;
          this.seriesItems = catalog.items as SeriesItem[];
        }
      });
    }
    const response: SearchIndexResponse = { accepted: true, loaded };
    if (unresolved.length) response.unresolved = unresolved;
    if (persist.length) response.persist = persist;
    return response;
  }

  // Channels and programmes are empty from their first slice until their
  // last, as the page already ranks against its new rows. The catalog keeps
  // its previous names until the swap, which the page tracks per source.
  private applyChunk(chunk: SearchIndexChunk): boolean {
    const { source } = chunk;
    if (chunk.start === 0) {
      if (source === 'channels' || source === 'programmes') this.clear(source);
      else this.catalogTickets[source]++;
      this.staging[source] = { documents: [], names: [] };
    }
    const staged = this.staging[source];
    const incoming = chunk.documents ?? chunk.names ?? [];
    const count = staged ? staged.documents.length + staged.names.length : -1;
    if (!staged || count !== chunk.start || count + incoming.length > chunk.total) {
      delete this.staging[source];
      return false;
    }
    if (chunk.documents) for (const fields of chunk.documents) staged.documents.push(fields);
    if (chunk.names) for (const name of chunk.names) staged.names.push(name);
    if (count + incoming.length < chunk.total) return true;
    delete this.staging[source];
    if (source === 'channels') this.setChannels(staged.documents);
    else if (source === 'programmes') this.programmes = prepareFolded(foldDocuments(staged.documents));
    else if (source === 'movies') {
      this.clear('movies');
      this.movies = foldedNames(staged.names.map(foldSearchText));
    } else {
      this.clear('series');
      this.series = foldedNames(staged.names.map(foldSearchText));
    }
    return true;
  }

  private clear(source: SearchIndexSource): void {
    this.hold(source, null);
    if (source === 'channels') this.setChannels([]);
    else if (source === 'programmes') this.programmes = [];
    else if (source === 'movies') {
      this.movies = emptyNames();
      if (this.movieItems) this.delivery = newDelivery(this.delivery.epoch + 1);
      this.movieItems = null;
    } else {
      this.series = emptyNames();
      if (this.seriesItems) this.delivery = newDelivery(this.delivery.epoch + 1);
      this.seriesItems = null;
    }
  }

  private setChannels(documents: string[][]): void {
    this.hold('channels', null);
    this.channelSource = null;
    this.channelDocuments = foldDocuments(documents);
    this.channels = prepareFolded(this.channelDocuments);
  }

  private runQuery(request: SearchQueryRequest): SearchQueryResponse | null {
    if (request.sessionId !== this.sessionId) return null;
    const expanded = new Set<string>();
    const fields = (index: PreparedSearchItem<number>[]): SearchRankedIndices =>
      rankedFields(index, request, expanded);
    const names = (index: PreparedNameSearchIndex<number>): SearchRankedIndices =>
      rankedNames(index, request, expanded);
    const response: SearchQueryResponse = {
      channels: fields(this.channels),
      programmes: request.includeProgrammes === false ? emptyResult() : fields(this.programmes),
      movies: request.includeCatalog ? names(this.movies) : emptyResult(),
      series: request.includeCatalog ? names(this.series) : emptyResult(),
    };
    if (expanded.size) response.expanded = setValues(expanded);
    if (!request.settled && this.settlingAdds(request)) response.moreWhenSettled = true;
    if (this.movieItems || this.seriesItems) response.items = this.deliver(request, response);
    return response;
  }

  // Whether the settled ranking would try more: a genre word's translations,
  // or a spelling in a script some searched list uses.
  private settlingAdds(request: SearchQueryRequest): boolean {
    if (hasMultilingualSynonyms(request.query)) return true;
    const lists: Array<(script: SearchScript) => boolean> = [
      script => preparedHaveScript(this.channels, script),
      script => preparedHaveScript(this.programmes, script),
    ];
    if (request.includeCatalog) {
      lists.push(script => namesHaveScript(this.movies, script), script => namesHaveScript(this.series, script));
    }
    return lists.some(hasTarget => transliterates(request.query, hasTarget));
  }

  // Sends each ranked record item once per epoch. The page counts what it
  // kept; a count that differs means an answer went missing, so a new epoch
  // starts and the page drops its items.
  private deliver(request: SearchQueryRequest, response: SearchQueryResponse): SearchDeliveredItems {
    const known = request.delivered;
    let delivery = this.delivery;
    if (!known || known.epoch !== delivery.epoch
        || known.movies !== delivery.movies.size || known.series !== delivery.series.size) {
      delivery = newDelivery(delivery.epoch + 1);
      this.delivery = delivery;
    }
    return {
      epoch: delivery.epoch,
      movies: this.movieItems ? newItems(response.movies.indices, this.movieItems, delivery.movies) : [],
      series: this.seriesItems ? newItems(response.series.indices, this.seriesItems, delivery.series) : [],
    };
  }
}

function newDelivery(epoch: number): { epoch: number; movies: Set<number>; series: Set<number> } {
  return { epoch, movies: new Set(), series: new Set() };
}

function newItems<T>(indices: number[], items: T[], sent: Set<number>): Array<[number, T]> {
  const fresh: Array<[number, T]> = [];
  for (const index of indices) {
    if (sent.has(index) || index >= items.length) continue;
    sent.add(index);
    fresh.push([index, items[index]]);
  }
  return fresh;
}

function prepareFolded(documents: string[][]): PreparedSearchItem<number>[] {
  return documents.map((fields, index) => prepareFoldedSearchItem(index, fields));
}

function rankedFields(
  index: PreparedSearchItem<number>[],
  request: SearchQueryRequest,
  expanded: Set<string>,
): SearchRankedIndices {
  const queries = expandedQueries(
    request.query,
    request.alternatives,
    request.settled ? script => preparedHaveScript(index, script) : null,
  );
  return {
    indices: rankExpanded(
      queries,
      request.limit,
      query => rankPreparedTopK(index, query, request.limit, CONFIG.SEARCH.FUZZY_FILL, request.settled, request.strict).items,
      expanded,
    ),
  };
}

function rankedNames(
  index: PreparedNameSearchIndex<number>,
  request: SearchQueryRequest,
  expanded: Set<string>,
): SearchRankedIndices {
  const queries = expandedQueries(
    request.query,
    request.alternatives,
    request.settled ? script => namesHaveScript(index, script) : null,
  );
  return {
    indices: rankExpanded(
      queries,
      request.limit,
      query => rankPreparedNamesTopK(index, query, request.limit, request.strict).items,
      expanded,
    ),
  };
}

function setValues(values: Set<string>): string[] {
  const list: string[] = [];
  values.forEach(value => list.push(value));
  return list;
}

function emptyNames(): PreparedNameSearchIndex<number> {
  return { items: [], values: [] };
}

function emptyResult(): SearchRankedIndices {
  return { indices: [] };
}
