import type { SearchScript } from '../utils/transliterate';
import {
  expandedQueries,
  hasMultilingualSynonyms,
  transliterates,
  foldSearchText,
  namesHaveScript,
  packedNamesHaveScript,
  preparedHaveScript,
  prepareSearchDocuments,
  rankExpanded,
  rankPreparedTopK,
  type PreparedNameSearchIndex,
  type PreparedSearchItem,
} from '../utils/channel-search';
import { CONFIG } from '../config';
import type { SeriesItem, VodItem } from '../types';
import {
  cachedChannelDocuments,
  checkProgrammeRuns,
  foldDocuments,
} from './search-cache-documents';
import { GuideProgrammes, NO_PROGRAMMES, PostedProgrammes, type ProgrammeList } from './programme-search-index';
import { matchGuideRuns, type CachedChannelSource } from './search-guide-match';
import { SearchCacheError, type CachedRecord, type SearchCacheReader } from './search-cache-reader';
import { PostedGuideBuilder, type SourceIndex } from './search-source-index';
import {
  aiGenreMap,
  catalogOp,
  categoryTitles,
  channelsOp,
  exactTitles,
  findProgrammes,
  guardMask,
  hiddenMask,
  programmeTable,
  ProgrammeReader,
  vocabulary,
  isPackedNames,
  rankCatalogNames,
  type AiGenreMap,
  type CatalogList,
  type CatalogNames,
  type ChannelFacts,
  type ProgrammeTable,
} from './search-session-ops';
import type { LiveProtection } from '../utils/live-protection';
import {
  cachedCatalogNames,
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
  SearchAiGenres,
  SearchCacheRecord,
  SearchCachedProgrammes,
  SearchCatalogRequest,
  SearchCatalogResponse,
  SearchChannelsRequest,
  SearchGuardRequest,
  SearchChannelsResponse,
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
  SearchProgrammesRequest,
  SearchProgrammesResponse,
  SearchPrewarmRequest,
  SearchPrewarmResponse,
  SearchQueryRequest,
  SearchQueryResponse,
  SearchRankedIndices,
  SearchReleaseRequest,
  SearchRulesRequest,
  SearchVocabularyRequest,
  SearchVocabularyResponse,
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
  list: ProgrammeList;
  runs: SearchProgrammeRuns | null;
  table: ProgrammeTable | null;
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
  // The latest parental rules the page announced.
  private rulesEpoch: string | null = null;

  constructor(cache: SearchCacheReader | null = null) {
    this.shared = new SharedSearchSources(cache);
  }

  index(request: SearchIndexRequest): SearchIndexResponse | Promise<SearchIndexResponse> {
    if (!validSession(request)) return { accepted: false };
    this.shared.forgetOffers(request.reoffer);
    let session = this.sessions.get(request.owner);
    if (!session) {
      if (!request.reset) return { accepted: false };
      session = new SearchWorkerSession(this.shared, request.owner);
      this.sessions.set(request.owner, session);
    }
    return session.index(request);
  }

  query(request: SearchQueryRequest): SearchQueryResponse | null | Promise<SearchQueryResponse | null> {
    if (!validSession(request)) return null;
    const session = this.sessions.get(request.owner);
    return session ? this.underRules(request, () => session.query(request)) : null;
  }

  programmes(request: SearchProgrammesRequest): SearchProgrammesResponse | null | Promise<SearchProgrammesResponse | null> {
    const session = validSession(request) ? this.sessions.get(request.owner) : undefined;
    return session ? this.underRules(request, () => session.programmesFor(request)) : null;
  }

  vocabulary(request: SearchVocabularyRequest): SearchVocabularyResponse | null | Promise<SearchVocabularyResponse | null> {
    const session = validSession(request) ? this.sessions.get(request.owner) : undefined;
    return session ? this.underRules(request, () => session.vocabularyOf(request)) : null;
  }

  setGuard(request: SearchGuardRequest): boolean | Promise<boolean> {
    const session = validSession(request) ? this.sessions.get(request.owner) : undefined;
    return session ? session.setGuard(request) : false;
  }

  channels(request: SearchChannelsRequest): SearchChannelsResponse | null | Promise<SearchChannelsResponse | null> {
    const session = validSession(request) ? this.sessions.get(request.owner) : undefined;
    return session ? this.underRules(request, () => session.channelsOf(request)) : null;
  }

  catalog(request: SearchCatalogRequest): SearchCatalogResponse | null | Promise<SearchCatalogResponse | null> {
    const session = validSession(request) ? this.sessions.get(request.owner) : undefined;
    return session ? this.underRules(request, () => session.catalogOf(request)) : null;
  }

  /** The parental rules changed on the page: a request still queued under older ones answers nothing. */
  rules(request: SearchRulesRequest): void {
    if (request && typeof request.epoch === 'string') this.rulesEpoch = request.epoch;
  }

  // A request found under rules the page has since left answers nothing,
  // checked again once its answer is in, as the rules may change meanwhile.
  private underRules<T>(request: { rulesEpoch?: string }, run: () => T | null | Promise<T | null>): T | null | Promise<T | null> {
    const stale = (): boolean => request.rulesEpoch !== undefined && this.rulesEpoch !== null
      && request.rulesEpoch !== this.rulesEpoch;
    if (stale()) return null;
    const result = run();
    return result instanceof Promise ? result.then(answer => (stale() ? null : answer)) : result;
  }

  /** Keeps a catalog list whose cache write was refused, so a session can rank it as if it were cached. */
  adoptCatalogList(key: string, timestamp: number, data: unknown, state?: { complete: boolean }): boolean {
    if (!Array.isArray(data)) return false;
    // Its completeness travels with it, as in a cached record, so a list
    // missing categories is never taken for a whole one.
    this.shared.retainCatalogRecord(CATALOG_RECORD_STORE, { key, timestamp, data, ...(state ? { state } : {}) }, true);
    return true;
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
  catalogList(ref: SearchCacheRecord, exact = false): Promise<unknown[] | null> {
    return this.shared.catalogList(ref, exact);
  }

  catalogMembers(request: CatalogMembersRequest): Promise<CatalogMembersResponse | null> {
    return this.shared.catalogMembers(request);
  }

  /** Keeps a catalog record the worker just wrote, so search need not read it back. */
  retainCatalogRecord(store: string, record: CachedRecord): void {
    this.shared.retainCatalogRecord(store, record);
  }

  retainStoredIndex(index: SourceIndex): void {
    this.shared.retainStoredIndex(index);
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
  // The channel documents as the page posted them, before folding.
  private postedChannels: string[][] | null = null;
  // The page's post those documents came from.
  private channelsPost: number | null = null;
  private programmes: ProgrammeList = NO_PROGRAMMES;
  // Where each programme came from, when the worker read them itself.
  private programmeTable: ProgrammeTable | null = null;
  private programmeReader: ProgrammeReader | null = null;
  // The protected channels and the channels and programmes left visible, for the rules last asked with.
  private guard: {
    rules: LiveProtection;
    channels: PreparedSearchItem<number>[];
    mask: Uint8Array;
    visible: PreparedSearchItem<number>[];
    programmes: ProgrammeList;
  } | null = null;
  // Every channel the page found guarded, for the channels it posted.
  private guardList: { token: string; protected: number[]; covered: number } | null = null;
  private aiGenres: { version: string; map: AiGenreMap } | null = null;
  private movies: CatalogNames = emptyNames();
  private series: CatalogNames = emptyNames();
  // The record items behind each catalog name when the worker read the
  // catalog itself; null when the page posted the names.
  private movieItems: VodItem[] | null = null;
  private seriesItems: SeriesItem[] | null = null;
  // Whether each catalog the worker read held every category.
  private readonly catalogComplete = { movies: true, series: true };
  // Which of those items the page has been sent since the epoch began.
  private delivery = newDelivery(0);
  private pending: Promise<void> | null = null;
  // Bumped by each reset and catalog request, so an older read never swaps in.
  private readonly catalogTickets = { movies: 0, series: 0 };
  private staging: Partial<Record<SearchIndexSource, { documents: string[][]; names: string[]; guide?: PostedGuideBuilder }>> = {};
  // The shared value each source ranks, which this session holds.
  private readonly held: Partial<Record<SearchIndexSource, object>> = {};

  // The parental rules each catalog view was filtered by, when the page said.
  private readonly catalogEpochs: { movies?: string; series?: string } = {};

  constructor(private readonly shared: SharedSearchSources, private readonly owner: SearchOwner) {}

  // A catalog filtered by other rules than the request's answers nothing.
  private staleCatalog(kind: 'movies' | 'series', epoch: string | undefined): boolean {
    return epoch !== undefined && this.catalogEpochs[kind] !== epoch;
  }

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
      this.aiGenres = null;
      this.programmeReader = null;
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
    let readingGuide = false;
    const cache = this.shared.cache;
    let readFailure: string | null = null;
    // Each record is read on its own and dropped once its text is extracted,
    // so at most one raw record is alive at a time.
    const read: ReadSource = async (ref) => {
      if (readFailure) throw new SearchCacheError(readFailure);
      const remaining = readingGuide ? CONFIG.SEARCH.CACHE_READ_TIMEOUT_MS : deadline - Date.now();
      try {
        if (!cache) throw new SearchCacheError('unavailable');
        if (remaining <= 0) throw new SearchCacheError('read_timeout');
        // A catalog record shares the read, and the kept copy, of any other reader.
        if (ref.store === CATALOG_RECORD_STORE && typeof (ref as SearchCacheRecord).timestamp === 'number') {
          return await this.shared.catalogRecord(ref as SearchCacheRecord, false, false, remaining, true);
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
    const load = async (ref: SearchCacheRecord) => {
      readingGuide = ref.store === 'epg-cache';
      const expires = readingGuide ? Date.now() + CONFIG.SEARCH.CACHE_READ_TIMEOUT_MS : deadline;
      try {
        return await this.shared.loadSource(ref, read, persist, loaded, expires);
      } finally {
        readingGuide = false;
      }
    };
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
        this.postedChannels = null;
        this.channelsPost = null;
        this.channels = channels.items;
        this.guard = null;
        this.guardList = null;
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
        const names = this.shared.take([index.key], cachedMovies, () => cachedCatalogNames(index, cachedMovies));
        this.clear('movies');
        this.hold('movies', names);
        this.movies = names;
      });
    }
    if (cachedSeries) {
      await resolve('series', async () => {
        const index = await load(cachedSeries.record);
        const names = this.shared.take([index.key], cachedSeries, () => cachedCatalogNames(index, cachedSeries));
        this.clear('series');
        this.hold('series', names);
        this.series = names;
      });
    }
    const response: SearchIndexResponse = { accepted: true, loaded };
    if (unresolved.length) response.unresolved = unresolved;
    if (persist.length) response.persist = persist;
    // The phone remote's runs would name guarded channels and their programme counts.
    if (programmeRuns && this.owner === 'companion') response.programmesMatched = true;
    else if (programmeRuns) response.programmeRuns = programmeRuns;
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
    return this.shared.take<SharedProgrammes>(deps, request, () => ({
      list: GuideProgrammes.from(indexes, runsRequest, channelDocuments, this.channels),
      runs,
      table: programmeTable(indexes, runsRequest),
    }));
  }

  private useProgrammes(programmes: SharedProgrammes): void {
    this.hold('programmes', programmes);
    this.setProgrammes(programmes.list, programmes.table);
  }

  private setProgrammes(programmes: ProgrammeList, table: ProgrammeTable | null): void {
    this.programmes = programmes;
    this.programmeTable = table;
    this.programmeReader = null;
    this.guard = null;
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
          this.catalogComplete.movies = catalog.complete;
          this.catalogEpochs.movies = record.epoch;
        } else {
          this.clear('series');
          this.hold('series', catalog);
          this.series = catalog.names;
          this.seriesItems = catalog.items as SeriesItem[];
          this.catalogComplete.series = catalog.complete;
          this.catalogEpochs.series = record.epoch;
        }
      });
    }
    const response: SearchIndexResponse = { accepted: true, loaded };
    if (unresolved.length) response.unresolved = unresolved;
    if (persist.length) response.persist = persist;
    return response;
  }

  setGuard(request: SearchGuardRequest): boolean | Promise<boolean> {
    return this.serialize(() => {
      // A list found for other channels than these, as one sent again
      // behind a newer post, would guard the wrong ones.
      if (request.sessionId !== this.sessionId || this.channelsPost === null
        || request.channelsPost !== this.channelsPost) return false;
      // Channels past those the page checked count as guarded.
      const covered = typeof request.covered === 'number' && request.covered >= 0 ? request.covered : 0;
      this.guardList = { token: request.token, protected: request.protected, covered };
      this.guard = null;
      return true;
    });
  }

  programmesFor(request: SearchProgrammesRequest): SearchProgrammesResponse | null | Promise<SearchProgrammesResponse | null> {
    return this.serialize(() => {
      if (request.sessionId !== this.sessionId) return null;
      if (this.genresMissing(request.aiGenres)) return { channels: [], starts: [], ordinals: [], genresMissing: true };
      if (this.guardMissing(request.guard)) return { channels: [], starts: [], ordinals: [], unavailable: true, guardMissing: true };
      const reader = this.reader();
      if (!reader || !this.programmeTable || this.guardUnknown(request.guard)) {
        return { channels: [], starts: [], ordinals: [], unavailable: true };
      }
      const guarded = this.guarded(request.guard);
      const found = findProgrammes(
        request,
        this.facts(),
        { list: this.programmes, table: this.programmeTable },
        reader,
        guarded ? guarded.mask : null,
      );
      const response: SearchProgrammesResponse = { channels: [], starts: [], ordinals: [] };
      const table = this.programmeTable;
      for (const programme of found) {
        response.channels.push(table.runChannels[runAt(table, programme)]);
        response.starts.push(reader.start(programme));
        response.ordinals.push(reader.ordinal(programme));
      }
      return response;
    });
  }

  vocabularyOf(request: SearchVocabularyRequest): SearchVocabularyResponse | null | Promise<SearchVocabularyResponse | null> {
    return this.serialize(() => {
      if (request.sessionId !== this.sessionId) return null;
      if (this.genresMissing(request.aiGenres)) return { groups: [], genres: [], script: '', genresMissing: true };
      if (this.guardMissing(request.guard)) {
        return { groups: [], genres: [], script: '', unavailable: true, guardMissing: true };
      }
      if (this.guardUnknown(request.guard)) return { groups: [], genres: [], script: '', unavailable: true };
      const facts = this.facts();
      const hidden = request.exclude ? hiddenMask(facts, request.exclude) : null;
      if (request.exclude && !hidden) return { groups: [], genres: [], script: '', unavailable: true };
      const guarded = this.guarded(request.guard);
      const reader = this.reader();
      const answer: SearchVocabularyResponse = vocabulary(
        facts,
        this.programmeTable,
        reader,
        guarded ? guarded.mask : null,
        hidden,
      );
      // Without programme times the guide's genres are unknown here; the channels' names still are.
      if (!this.programmeTable) answer.genresUnknown = true;
      return answer;
    });
  }

  channelsOf(request: SearchChannelsRequest): SearchChannelsResponse | null | Promise<SearchChannelsResponse | null> {
    return this.serialize(() => {
      if (request.sessionId !== this.sessionId) return null;
      if (this.guardMissing(request.guard)) return { unavailable: true, guardMissing: true };
      if (this.guardUnknown(request.guard)) return { unavailable: true };
      const guarded = this.guarded(request.guard);
      return channelsOp(
        request.op,
        this.facts(),
        guarded ? guarded.visible : this.channels,
        guarded ? guarded.mask : null,
      );
    });
  }

  catalogOf(request: SearchCatalogRequest): SearchCatalogResponse | null | Promise<SearchCatalogResponse | null> {
    return this.serialize(async () => {
      if (request.sessionId !== this.sessionId) return null;
      const lists: Array<CatalogList | null> = [
        request.movies && this.movieItems && !this.staleCatalog('movies', request.rulesEpoch)
          ? { items: this.movieItems as unknown as CatalogList['items'], names: this.movies, idField: 'streamId' }
          : null,
        request.series && this.seriesItems && !this.staleCatalog('series', request.rulesEpoch)
          ? { items: this.seriesItems as unknown as CatalogList['items'], names: this.series, idField: 'seriesId' }
          : null,
      ];
      const response: SearchCatalogResponse = {
        movies: [],
        series: [],
        counts: { movies: lists[0]?.items.length ?? 0, series: lists[1]?.items.length ?? 0 },
      };
      if ((request.movies && !lists[0]) || (request.series && !lists[1])) {
        response.unavailable = true;
        response.missing = { movies: request.movies && !lists[0], series: request.series && !lists[1] };
      }
      const incomplete = {
        movies: !!lists[0] && !this.catalogComplete.movies,
        series: !!lists[1] && !this.catalogComplete.series,
      };
      if (incomplete.movies || incomplete.series) response.incomplete = incomplete;
      if (request.op.kind === 'exact') {
        const [movies, series] = await exactTitles(lists, request.op.names);
        response.movies = [movies as unknown as VodItem[]];
        response.series = [series as unknown as SeriesItem[]];
        return response;
      }
      if (request.op.kind === 'categories') {
        const op = request.op;
        const [movies, series] = lists.map((list, at) => (list ? categoryTitles(op, list, at ? 'series' : 'movies') : null));
        if (movies) response.movies = [movies.titles as unknown as VodItem[]];
        if (series) response.series = [series.titles as unknown as SeriesItem[]];
        response.matched = { movies: movies?.matched ?? 0, series: series?.matched ?? 0 };
        return response;
      }
      if (lists[0]) response.movies = await catalogOp(request.op, lists[0], 'movies') as unknown as VodItem[][];
      if (lists[1]) response.series = await catalogOp(request.op, lists[1], 'series') as unknown as SeriesItem[][];
      return response;
    });
  }

  // A version whose entries the worker lacks must be sent again; one with
  // entries replaces the table.
  private genresMissing(genres: SearchAiGenres | null | undefined): boolean {
    if (!genres) {
      if (genres === null && this.aiGenres) {
        this.aiGenres = null;
        this.programmeReader = null;
      }
      return false;
    }
    if (genres.entries) {
      this.aiGenres = { version: genres.version, map: aiGenreMap(genres.entries) };
      this.programmeReader = null;
      return false;
    }
    return !this.aiGenres || this.aiGenres.version !== genres.version;
  }

  private reader(): ProgrammeReader | null {
    const table = this.programmeTable;
    if (!table) return null;
    if (!this.programmeReader) {
      this.programmeReader = new ProgrammeReader(table, this.aiGenres?.map ?? null);
    }
    return this.programmeReader;
  }

  private facts(): ChannelFacts {
    const posted = this.postedChannels;
    const source = this.channelSource;
    const overrides = new Map<number, string[]>();
    if (source) {
      const { overrideIndices, overrides: documents } = source.request;
      for (let i = 0; i < overrideIndices.length; i++) overrides.set(overrideIndices[i], documents[i]);
    }
    return {
      count: this.channelDocuments.length,
      documents: this.channelDocuments,
      raw: channel => (posted ? posted[channel] ?? null : overrides.get(channel) ?? null),
      source,
    };
  }

  // Rules the worker can't apply: it reads each channel's playlist and group
  // only from the playlist cache, not from channels the page posted.
  private guardUnknown(rules: LiveProtection | null | undefined): boolean {
    if (!rules) return false;
    return rules.exhaustive ? this.guardMissing(rules) : !this.channelSource;
  }

  // Rules naming a guarded channels' list the page has not sent for these channels.
  private guardMissing(rules: LiveProtection | null | undefined): boolean {
    return !!rules?.exhaustive && this.guardList?.token !== rules.exhaustive;
  }

  // The channels and programmes the rules leave visible; null without rules.
  private guarded(rules: LiveProtection | null | undefined): SearchWorkerSession['guard'] {
    if (!rules) return null;
    const held = this.guard;
    if (held && held.channels === this.channels && sameRules(held.rules, rules)) return held;
    const list = rules.exhaustive ? this.guardList : null;
    const mask = guardMask(this.facts(), list ? { ...rules, protected: list.protected, covered: list.covered } : rules)!;
    const visible = this.channels.filter(item => !mask[item.item]);
    this.guard = { rules, channels: this.channels, mask, visible, programmes: this.programmes.visible(mask) };
    return this.guard;
  }

  // Channels and programmes are empty from their first slice until their
  // last, as the page already ranks against its new rows. The catalog keeps
  // its previous names until the swap, which the page tracks per source.
  private applyChunk(chunk: SearchIndexChunk): boolean {
    const { source } = chunk;
    if (chunk.start === 0) {
      if (source === 'channels' || source === 'programmes') this.clear(source);
      else this.catalogTickets[source]++;
      this.staging[source] = {
        documents: [], names: [],
        guide: chunk.guide && new PostedGuideBuilder(chunk.guide, chunk.total),
      };
    }
    const staged = this.staging[source];
    const incoming = chunk.documents ?? chunk.names ?? [];
    const count = staged?.guide?.count ?? (staged ? staged.documents.length + staged.names.length : -1);
    if (!staged || count !== chunk.start || count + incoming.length > chunk.total) {
      delete this.staging[source];
      return false;
    }
    if (staged.guide) staged.guide.append(chunk.documents ?? []);
    else if (chunk.documents) for (const fields of chunk.documents) staged.documents.push(fields);
    if (chunk.names) for (const name of chunk.names) staged.names.push(name);
    if (count + incoming.length < chunk.total) return true;
    delete this.staging[source];
    if (staged.guide) {
      const { index, runs } = staged.guide.finish();
      this.setProgrammes(GuideProgrammes.from([index], runs, this.channelDocuments, this.channels), null);
    } else if (source === 'channels') this.setChannels(staged.documents, true, chunk.post);
    else if (source === 'programmes') this.setProgrammes(new PostedProgrammes(prepareFolded(foldDocuments(staged.documents))), null);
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
    else if (source === 'programmes') this.setProgrammes(NO_PROGRAMMES, null);
    else if (source === 'movies') {
      this.movies = emptyNames();
      if (this.movieItems) this.delivery = newDelivery(this.delivery.epoch + 1);
      this.movieItems = null;
      delete this.catalogEpochs.movies;
    } else {
      this.series = emptyNames();
      if (this.seriesItems) this.delivery = newDelivery(this.delivery.epoch + 1);
      this.seriesItems = null;
      delete this.catalogEpochs.series;
    }
  }

  private setChannels(documents: string[][], posted = false, post?: number): void {
    this.hold('channels', null);
    this.channelSource = null;
    this.postedChannels = posted ? documents : null;
    this.channelsPost = posted ? post ?? null : null;
    this.channelDocuments = foldDocuments(documents);
    this.channels = prepareFolded(this.channelDocuments);
    this.guard = null;
    this.guardList = null;
  }

  private runQuery(request: SearchQueryRequest): SearchQueryResponse | null {
    if (request.sessionId !== this.sessionId) return null;
    const titles = !!request.catalogOnly;
    if (!titles && this.guardMissing(request.guard)) {
      return { channels: emptyResult(), programmes: emptyResult(), movies: emptyResult(), series: emptyResult(), guardMissing: true };
    }
    if (!titles && this.guardUnknown(request.guard)) return null;
    const guarded = titles ? null : this.guarded(request.guard);
    const channels = guarded ? guarded.visible : this.channels;
    const programmes = guarded ? guarded.programmes : this.programmes;
    const expanded = new Set<string>();
    const names = (index: CatalogNames): SearchRankedIndices =>
      rankedNames(index, request, expanded);
    const response: SearchQueryResponse = {
      channels: titles ? emptyResult() : rankedChannels(channels, request, expanded),
      programmes: titles || request.includeProgrammes === false
        ? emptyResult() : rankedProgrammes(programmes, request, expanded),
      movies: request.includeCatalog && !this.staleCatalog('movies', request.rulesEpoch)
        ? names(this.movies) : emptyResult(),
      series: request.includeCatalog && !this.staleCatalog('series', request.rulesEpoch)
        ? names(this.series) : emptyResult(),
    };
    // What other spellings would add comes from every channel and programme,
    // guarded ones too: the phone remote is told none of it.
    if (this.owner !== 'companion') {
      if (expanded.size) response.expanded = setValues(expanded);
      if (!request.settled && this.settlingAdds(request)) response.moreWhenSettled = true;
    }
    if (this.movieItems || this.seriesItems) response.items = this.deliver(request, response);
    return response;
  }

  // Whether the settled ranking would try more: a genre word's translations,
  // or a spelling in a script some searched list uses.
  private settlingAdds(request: SearchQueryRequest): boolean {
    if (hasMultilingualSynonyms(request.query)) return true;
    const lists: Array<(script: SearchScript) => boolean> = [
      script => preparedHaveScript(this.channels, script),
      script => this.programmes.hasScript(script),
    ];
    if (request.includeCatalog) {
      lists.push(script => catalogHasScript(this.movies, script), script => catalogHasScript(this.series, script));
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

function runAt(table: ProgrammeTable, programme: number): number {
  let low = 0;
  let high = table.runFirst.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (table.runFirst[middle] <= programme) low = middle;
    else high = middle - 1;
  }
  return low;
}

function sameRules(left: LiveProtection, right: LiveProtection): boolean {
  // A list of every guarded channel names none by rule, and is known by its token.
  if (left.exhaustive || right.exhaustive) return left.exhaustive === right.exhaustive;
  const same = (a: Array<string | number>, b: Array<string | number>): boolean =>
    a.length === b.length && a.every((value, index) => value === b[index]);
  return same(left.allowed, right.allowed) && same(left.protected, right.protected)
    && same(left.lockedGroups, right.lockedGroups) && same(left.approvedPlaylists, right.approvedPlaylists);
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
  return prepareSearchDocuments(documents, 'folded');
}

function rankedProgrammes(
  programmes: ProgrammeList,
  request: SearchQueryRequest,
  expanded: Set<string>,
): SearchRankedIndices {
  const queries = expandedQueries(
    request.query,
    request.alternatives,
    request.settled ? script => programmes.hasScript(script) : null,
  );
  return {
    indices: rankExpanded(queries, request.limit, query => programmes.rank(query, {
      limit: request.limit,
      fuzzyFill: request.fuzzyFill ?? CONFIG.SEARCH.FUZZY_FILL,
      multilingual: !!request.settled,
      strict: !!request.strict,
      byScript: request.settled || query !== queries[0],
    }), expanded),
  };
}

function rankedChannels(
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
      query => rankPreparedTopK(
        index, query, request.limit, request.fuzzyFill ?? CONFIG.SEARCH.FUZZY_FILL, request.settled, request.strict,
        request.settled || query !== queries[0],
      ).items,
      expanded,
    ),
  };
}

function rankedNames(
  index: CatalogNames,
  request: SearchQueryRequest,
  expanded: Set<string>,
): SearchRankedIndices {
  const queries = expandedQueries(
    request.query,
    request.alternatives,
    request.settled ? script => catalogHasScript(index, script) : null,
  );
  return {
    indices: rankExpanded(
      queries,
      request.limit,
      query => rankCatalogNames(
        index, query, request.limit, request.strict, request.settled || query !== queries[0],
      ).items,
      expanded,
    ),
  };
}

function catalogHasScript(index: CatalogNames, script: SearchScript): boolean {
  return isPackedNames(index) ? packedNamesHaveScript(index, script) : namesHaveScript(index, script);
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
