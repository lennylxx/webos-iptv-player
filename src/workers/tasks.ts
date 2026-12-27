import type {
  Channel,
  ParsedEpg,
  ParsedPlaylist,
  SeriesItem,
  VodItem,
} from '../types';
import type { CatalogConcealment } from '../utils/catalog-concealment';
import type { LiveProtection } from '../utils/live-protection';
import type { XMLTVParseStats } from '../parsers/xmltv-parser';
import type { XtreamLiveReference } from '../utils/xtream-live-match';
import type { XtreamGroupNameFilter } from '../utils/xtream-category-filter';
import type { XtreamCredentials, XtreamLiveOutput } from '../utils/xtream-url';
import type {
  XtreamClockFailure,
  XtreamLiveStreamsRequest,
  XtreamLiveStreamsResponse,
  XtreamServerClock,
} from '../services/xtream-client';
import type {
  XtreamCatalogStreamChunk,
  XtreamCatalogStreamRequest,
  XtreamCatalogStreamResponse,
} from '../services/xtream-catalog-stream';
import type { HeldWriteResult } from '../services/held-records';
import type { HeldEpgMatchRequest, HeldValueWriteRequest } from './held-values';
import type { TidyChannel, TidySuggestion } from '../services/channel-tidy';
import type { LivePageOptions, LivePage } from '../services/xtream-live-pages';
import type { LiveChannelBlock } from '../services/live-channel-block';

export interface M3UWorkerRequest {
  url: string;
  timeout: number;
  liveToken?: string;
  xtreamLive?: XtreamLiveReference[];
  xtreamBaseUrl?: string;
  xtreamGroupFilter?: XtreamGroupNameFilter;
  /** De-duplicate streams in the worker and stamp each channel with it. */
  playlistId?: string;
  /** Keep the channels in the worker so it can write the playlist cache. */
  holdChannels?: boolean;
  compactChannels?: boolean;
  /** Stamp catch-up on channels of archived `xtreamLive` streams. */
  xtreamCatchup?: XtreamCatchupRequest;
  /** Lets `m3u.load.cancel` stop this load. */
  token?: string;
}

export interface XtreamCatchupRequest {
  accountId: string;
  credentials: XtreamCredentials;
  output: XtreamLiveOutput;
  /** The whole Live catalog's counts, before any category filter, for the log. */
  catalogStreams?: number;
  catalogArchived?: number;
}

export interface XtreamCatchupCounts {
  streams: number;
  archived: number;
  enabled: number;
  unmatched: number;
  /** `late`: the clock missed the stamping but arrived before the load ended. */
  clock: 'ok' | 'late' | 'missing';
  lateClock?: XtreamServerClock;
  /** Why a needed clock is missing; `wait` when it never answered in time. */
  clockFailure?: XtreamClockFailure | 'wait';
}

export interface M3UWorkerResponse {
  data: ParsedPlaylist;
  metrics: {
    transport: 'stream' | 'array_buffer';
    filter: 'none' | 'unavailable' | 'live_catalog';
    inputBytes: number;
    chunks: number;
    channelsKept: number;
    channelsDropped: number;
    /** Set when the worker de-duplicated the playlist by stream. */
    duplicates?: number;
    /** Set when the worker stamped Xtream catch-up on the channels. */
    catchup?: XtreamCatchupCounts;
    elapsedMs: number;
  };
  /** The worker kept every channel it sent, chunks first, for the cache write. */
  held?: { token: string };
  /** The header's catch-up was revoked: the first this many channels sent in
   *  chunks still carry it and are to be cleared with revokeInheritedCatchup. */
  catchupRevokedBefore?: number;
}

export interface M3UBatchProgress {
  inputBytes: number;
  /** The response's decoded size, when its headers reveal it. */
  totalBytes?: number;
  chunks: number;
  channelsEmitted: number;
  channelsDropped: number;
}

export type M3UWorkerChunk =
  | (M3UBatchProgress & { kind: 'channels'; channels: Channel[] })
  | (M3UBatchProgress & { kind: 'channelBlock'; block: LiveChannelBlock })
  | (M3UBatchProgress & { kind: 'progress' })
  | {
      /** The first `before` channels sent took catch-up from the #EXTM3U
       *  header, which a later channel's own attribute revoked. */
      kind: 'catchupRevoked';
      before: number;
    };

export interface XMLTVWorkerRequest {
  url: string;
  timeout: number;
  options: {
    nowMs?: number;
    channelIds?: string[];
    channelNames?: string[];
    retainChannelCatalog?: boolean;
    paged?: boolean;
    maxProgrammes?: number;
    pastWeight?: number;
    catchupIdChannelIds?: string[];
    catchupIdChannelNames?: string[];
  };
  /** Keep the parsed guide so its cache write can run in the worker. */
  holdForCache?: boolean;
  /** Names the load for xmltv.load.cancel. */
  token?: string;
}

export interface XMLTVWorkerResponse {
  data: ParsedEpg;
  stats: XMLTVParseStats;
  /** Only for a complete guide with programmes, the one the page caches. */
  held?: { token: string };
  metrics: {
    transport: 'stream' | 'array_buffer';
    encoding: 'gzip' | 'plain';
    attempts: number;
    inputBytes: number;
    chunks: number;
    elapsedMs: number;
  };
}

export type XMLTVWorkerChunk =
  | { kind: 'guide'; part: 'channels' | 'programmes' | 'catchupIds'; blocks: string[] }
  | {
      kind: 'progress';
      attempt: number;
      encoding: 'gzip' | 'plain';
      inputBytes: number;
      chunks: number;
    };

export type SearchIndexSource = 'channels' | 'programmes' | 'movies' | 'series';

/** Who a worker search session belongs to; each owner has its own session. */
export type SearchOwner = 'search' | 'companion';

export interface SearchCacheRecord {
  store: 'playlist-cache' | 'epg-cache' | 'catalog-cache';
  key: string;
  timestamp: number;
}

/** A few documents as the main thread sees them, to catch a drifted record. */
export interface SearchDocumentSamples {
  indices: number[];
  documents: string[][];
}

/** Channel documents read from the playlist-cache record. */
export interface SearchCachedChannels {
  record: SearchCacheRecord;
  length: number;
  /** Record index of each document, in display order. */
  selection: Uint32Array;
  /** Documents whose display fields differ from the source name and group. */
  overrideIndices: number[];
  overrides: string[][];
  /** [channel, group key] where a channel's group key is not its source group. */
  groupKeys?: Array<[number, string]>;
  samples: SearchDocumentSamples;
}

/**
 * Programme documents read from epg-cache records: each run is one channel's
 * programme list, joined with that channel document's name and group.
 */
export interface SearchCachedProgrammes {
  records: SearchCacheRecord[];
  runChannels: Uint32Array;
  runRecords: Uint32Array;
  runIds: string[];
  runCounts: Uint32Array;
  /** The minutes each run's programmes are shifted by, as the page's guide shows them. */
  runShifts?: Int32Array;
  samples: SearchDocumentSamples;
}

/** A guide source in priority order; `record` is null while it has no loaded guide. */
export interface SearchGuideSource {
  url: string;
  kind: 'manual' | 'm3u' | 'xtream';
  playlistIds: string[];
  record: SearchCacheRecord | null;
  /** The minutes this source's programmes are shifted by. */
  offsetMinutes?: number;
}

/**
 * Programmes the worker matches to the cached channels itself, as the page's
 * EpgService would, so the page walks no channel list for them.
 */
export interface SearchGuideProgrammes {
  sources: SearchGuideSource[];
  /** Saved guide mappings as [channel index, guide channel key]. */
  mappings: Array<[number, string]>;
  /** The page's own matches: channel index, guide channel key ('' for none), programme count. */
  samples: Array<[number, string, number]>;
  /** [channel index, minutes] a channel's own guide shift adds to its source's. */
  shifts?: Array<[number, number]>;
}

/** Each matched channel's programme run, in the worker's programme order. */
export interface SearchProgrammeRuns {
  channels: Uint32Array;
  counts: Uint32Array;
}

/** Name documents read from a catalog-cache record. */
export interface SearchCachedNames {
  record: SearchCacheRecord;
  length: number;
  /** Record index of each document; null keeps every record item in order. */
  selection: Uint32Array | null;
  samples: SearchDocumentSamples;
}

/**
 * A whole catalog the worker reads, filters, and keeps, so the page holds
 * none of it: query answers carry the ranked items themselves.
 */
/** The categories of the few catalog items that have parental rules. */
export interface CatalogMembersRequest {
  record: SearchCacheRecord;
  idField: 'streamId' | 'seriesId';
  ids: string[];
}

/** Only ruled and multi-category items need per-title membership on the page. */
export interface CatalogMembersResponse {
  complete: boolean;
  members: Array<[string, string[]]>;
  adultCategories: string[];
}

export interface SearchCatalogRecord {
  record: SearchCacheRecord;
  concealment: CatalogConcealment | null;
  /** The parental rules the concealment was taken from, for a session that checks each request against them. */
  epoch?: string;
}

/**
 * One slice of a source posted from the main thread. The worker stages slices
 * in order and swaps the source in once `total` documents have arrived.
 */
export interface SearchPostedGuide {
  channels: Uint32Array;
  schedules: Uint32Array;
  counts: Uint32Array;
}

export interface SearchIndexChunk {
  guide?: SearchPostedGuide;
  source: SearchIndexSource;
  start: number;
  total: number;
  /** Channel or programme field lists. */
  documents?: string[][];
  /** Movie or series names. */
  names?: string[];
  /** The page's post of the channels these chunks belong to. */
  post?: number;
}

export interface SearchIndexRequest {
  owner: SearchOwner;
  sessionId: number;
  reset?: boolean;
  chunk?: SearchIndexChunk;
  cachedChannels?: SearchCachedChannels;
  cachedProgrammes?: SearchCachedProgrammes;
  guideProgrammes?: SearchGuideProgrammes;
  cachedMovies?: SearchCachedNames;
  cachedSeries?: SearchCachedNames;
  catalogMovies?: SearchCatalogRecord;
  catalogSeries?: SearchCatalogRecord;
  // Index keys the page declined to store: they may be offered again.
  reoffer?: string[];
}

export interface SearchIndexUnresolved {
  source: SearchIndexSource;
  reason: string;
}

export interface SearchIndexResponse {
  accepted: boolean;
  /** Cached sources the worker could not read; post them as arrays instead. */
  unresolved?: SearchIndexUnresolved[];
  /** Source indexes the worker built and could store, pending a reservation. */
  persist?: SearchIndexCandidate[];
  /** Source records served from a prepared index vs folded from the record. */
  loaded?: { persisted: number; built: number };
  /** The runs of a `guideProgrammes` request the worker matched. */
  programmeRuns?: SearchProgrammeRuns;
  /** The guide matched, for a session told no runs: they would name guarded channels. */
  programmesMatched?: true;
}

/** A built source index, sized for the page's cache reservation. */
export interface SearchIndexCandidate {
  key: string;
  /** Key prefix shared by every index of the same source record. */
  prefix: string;
  bytes: number;
}

export interface SearchIndexPersistEntry {
  key: string;
  prefix: string;
  /** Cache bookkeeping fields the page reserved for the record. */
  fields: Record<string, unknown>;
}

export interface SearchIndexPersistRequest {
  entries: SearchIndexPersistEntry[];
}

export interface SearchIndexPersistResponse {
  written: string[];
  /** Writes that failed; the worker cannot log to the TV's page console. */
  failed?: Array<{ key: string; reason: string }>;
}

/** A source cache record to index ahead of Search; no timestamp means look it up. */
export interface SearchPrewarmSource {
  store: SearchCacheRecord['store'];
  key: string;
  timestamp?: number;
}

export interface SearchPrewarmRequest {
  sources: SearchPrewarmSource[];
  // Index keys the page declined to store: they may be offered again.
  reoffer?: string[];
}

export interface SearchPrewarmResponse {
  persist: SearchIndexCandidate[];
  skipped?: Array<{ store: SearchCacheRecord['store']; reason: string }>;
}

export interface SearchQueryRequest {
  owner: SearchOwner;
  sessionId: number;
  query: string;
  limit: number;
  includeCatalog: boolean;
  // False while the page still builds its program list.
  includeProgrammes?: boolean;
  // AI alternatives of the query, which only fill slots its own matches left.
  alternatives?: string[];
  // Typing paused on the query: also rank its other-script spellings and
  // translated genre words, which cost a keystroke too much.
  settled?: boolean;
  // An AI search keyword: whole words and word starts only, no typos.
  strict?: boolean;
  // Typo matches join while fewer direct ones than this were found.
  fuzzyFill?: number;
  /** The parental rules as the page holds them: a catalog filtered by others answers nothing. */
  rulesEpoch?: string;
  /** Channels these rules protect are left out, with their programmes. */
  guard?: LiveProtection | null;
  /** The catalog items the page kept from earlier answers. */
  delivered?: SearchDeliveredCount;
  /** Ranks the catalog alone: no channel or programme, so no guard applies. */
  catalogOnly?: boolean;
}

/** The AI genres of uncategorized programmes, by folded title key; sent once per version. */
export interface SearchAiGenres {
  version: string;
  /** [title key hash, second title key hash, genre label]. */
  entries?: Array<[number, number, string]>;
}

/** Every channel the page found guarded, for rules a request names by `token`. */
export interface SearchGuardRequest {
  owner: SearchOwner;
  sessionId: number;
  token: string;
  /** The channels post the list was found for; the worker refuses it for any other. */
  channelsPost: number;
  protected: number[];
  /** The channels the list covers: any past them counts as guarded. */
  covered: number;
}

/** The parental rules as they now stand: a request found by other rules answers nothing. */
export interface SearchRulesRequest {
  epoch: string;
}

/** What a session's channels a request may see: parental rules, or none. */
interface SearchGuardedRequest {
  owner: SearchOwner;
  sessionId: number;
  /** The parental rules as the page holds them: under any others the request answers nothing. */
  rulesEpoch?: string;
  /** Channels these rules protect are left out, with their programmes. */
  guard?: LiveProtection | null;
}

/** Programmes airing in the windows, as AI search and the phone remote find them. */
export interface SearchProgrammesRequest extends SearchGuardedRequest {
  windows: Array<[number, number]> | null;
  keywords: string[];
  groups: string[];
  genres: string[];
  /** Only these channels' programmes. */
  channels?: number[];
  /**
   * Programmes starting in each window rather than airing in it, window by
   * window in start order, unranked; as the guide lists what comes next.
   */
  startsIn?: boolean;
  limit: number;
  now: number;
  aiGenres?: SearchAiGenres | null;
}

/** Each programme as its channel's index and its start, in ms, ranked. */
export interface SearchProgrammesResponse {
  channels: number[];
  starts: number[];
  /** How many programmes before each on its channel start at the same time. */
  ordinals: number[];
  /** The session holds no programme times, as when the page posted them. */
  unavailable?: true;
  /** The AI genres' version the worker lacks the entries of; send them. */
  genresMissing?: true;
  /** The guarded channels' list the worker lacks; send it. */
  guardMissing?: true;
}

export interface SearchVocabularyRequest extends SearchGuardedRequest {
  aiGenres?: SearchAiGenres | null;
  /** Channels a viewer has hidden, though shown now: none of their names go to the AI. */
  exclude?: { channels: number[]; groups: string[] };
}

export interface SearchVocabularyResponse {
  /** Channel groups and guide genres, by how many carry each. */
  groups: string[];
  genres: string[];
  /** The language most channel names are written in where their script tells it, else ''. */
  script: string;
  /** The session holds no programme times, so the genres are unknown. */
  genresUnknown?: true;
  unavailable?: true;
  genresMissing?: true;
  guardMissing?: true;
}

export type SearchChannelsOp =
  /** Each query's channels, by name, group, and source name, apart. */
  | { kind: 'rank'; queries: string[]; limit: number; strict?: boolean; byName?: boolean; subset?: number[] }
  /** Channels in the groups, keyword matches first. */
  | { kind: 'groups'; groups: string[]; keywords: string[]; limit: number }
  /** The channel a compacted name names, the searched ones first, else by its base name. */
  | { kind: 'exact'; wanted: string[]; searched: number[] }
  /** The longest channel name with the number in it that the request writes. */
  | { kind: 'spoken'; said: string; written: string }
  /** Whether a channel's name holds a keyword with the number, or the number and is in one. */
  | { kind: 'numbered'; keywords: string[]; written: string };

export interface SearchChannelsRequest extends SearchGuardedRequest {
  op: SearchChannelsOp;
}

export interface SearchChannelsResponse {
  lists?: number[][];
  channel?: number;
  found?: boolean;
  unavailable?: true;
  guardMissing?: true;
}

export type SearchCatalogOp =
  /** Each query's best names, apart. */
  | { kind: 'rank'; queries: string[]; limit: number; strict: boolean }
  /** The best rated, newest first. */
  | { kind: 'top'; limit: number }
  /** Titles named exactly (compacted), else as named without a provider's tags. */
  | { kind: 'exact'; names: string[] }
  | { kind: 'id'; id: string }
  /** The titles in these categories, keyword matches first. */
  | {
    kind: 'categories';
    movies: string[];
    series: string[];
    keywords: string[];
    limit: number;
    // list: in the catalog's order, as Search lists a catalog it holds;
    // category: category by category, as loaded one at a time.
    order: 'list' | 'category';
  };

export interface SearchCatalogRequest {
  owner: SearchOwner;
  sessionId: number;
  /** The parental rules as the page holds them: a catalog filtered by others answers nothing. */
  rulesEpoch?: string;
  movies: boolean;
  series: boolean;
  op: SearchCatalogOp;
}

export interface SearchCatalogResponse {
  /** One list per query of a `rank`, else one list. */
  movies: VodItem[][];
  series: SeriesItem[][];
  /** Titles in each list the session holds as records. */
  counts: { movies: number; series: number };
  /** A wanted list the session holds only as names, or not at all. */
  unavailable?: true;
  missing?: { movies: boolean; series: boolean };
  /** A wanted list some of whose categories failed to load: it may lack a title. */
  incomplete?: { movies: boolean; series: boolean };
  /** For `categories`, how many titles lead each list by matching a keyword. */
  matched?: { movies: number; series: number };
}

/** Drops an owner's session, so the records only it ranked can go. */
export interface SearchReleaseRequest {
  owner: SearchOwner;
  sessionId: number;
}

export interface SearchDeliveredCount {
  epoch: number;
  movies: number;
  series: number;
}

export interface SearchRankedIndices {
  indices: number[];
}

/**
 * Catalog record items the page lacks for this answer's indices. A new epoch
 * means the page drops every item it kept before merging these.
 */
export interface SearchDeliveredItems {
  epoch: number;
  movies: Array<[number, VodItem]>;
  series: Array<[number, SeriesItem]>;
}

export interface SearchQueryResponse {
  channels: SearchRankedIndices;
  programmes: SearchRankedIndices;
  movies: SearchRankedIndices;
  series: SearchRankedIndices;
  items?: SearchDeliveredItems;
  // The other queries (transliteration, alternatives) that added a result.
  expanded?: string[];
  // An unsettled query whose settled ranking would try more.
  moreWhenSettled?: boolean;
  // The guarded channels' list the worker lacks: nothing was ranked.
  guardMissing?: true;
}

export interface ListSearchIndexRequest {
  owner: string;
  sessionId: number;
  mode: 'fields' | 'names';
  documents: string[][];
}

export interface ListSearchQueryRequest {
  owner: string;
  sessionId: number;
  query: string;
}

export interface ScopedSearchReleaseRequest {
  owner: string;
  sessionId: number;
}

export interface MappingSearchDocument {
  id: string;
  channelId: string;
  name: string;
  fields: string[];
  sourceIndex: number;
}

export interface MappingSearchIndexRequest {
  owner: string;
  sessionId: number;
  documents: MappingSearchDocument[];
}

export interface MappingSearchQueryRequest {
  owner: string;
  sessionId: number;
  query: string;
  selectedId: string;
  // With nothing but the selected entry containing the query, answer with up
  // to this many entries whose names are most alike it.
  similarLimit?: number;
}

export interface MappingRankedIndices extends SearchRankedIndices {
  // The indices are names alike the query, not ones containing it.
  similar?: boolean;
}

export interface MappingSimilarRequest {
  owner: string;
  sessionId: number;
  name: string;
  limit: number;
}

export interface MappingSimilarResponse {
  indices: number[];
  // The best entry has the same name, tags and spelling aside.
  sameName: boolean;
}

export interface AppWorkerTasks {
  'channel.tidy': {
    request: { channels: TidyChannel[] };
    response: TidySuggestion[];
  };
  'm3u.load': {
    request: M3UWorkerRequest;
    response: M3UWorkerResponse;
    chunk: M3UWorkerChunk;
  };
  'm3u.load.cancel': {
    request: { token: string };
    response: void;
  };
  'xmltv.load': {
    request: XMLTVWorkerRequest;
    response: XMLTVWorkerResponse;
    chunk: XMLTVWorkerChunk;
  };
  'xmltv.load.cancel': {
    request: { token: string };
    response: void;
  };
  'xtream.live-streams': {
    request: XtreamLiveStreamsRequest;
    response: XtreamLiveStreamsResponse;
  };
  'xtream.live-streams.page': {
    request: { token: string; options?: LivePageOptions };
    response: LivePage | null;
  };
  'xtream.live-streams.cancel': {
    request: { token: string };
    response: void;
  };
  'xtream.catalog-stream': {
    request: XtreamCatalogStreamRequest;
    response: XtreamCatalogStreamResponse;
    chunk: XtreamCatalogStreamChunk;
  };
  'xtream.catalog-stream.cancel': {
    request: { token: string };
    response: void;
  };
  'cache.write-held': {
    request: HeldValueWriteRequest;
    response: HeldWriteResult;
  };
  'cache.match-epg': {
    request: HeldEpgMatchRequest;
    response: Record<string, unknown> | null | undefined;
  };
  'cache.measure-held': {
    request: { token: string };
    response: number | null;
  };
  'cache.release-held': {
    request: { token: string };
    response: void;
  };
  'search.index': {
    request: SearchIndexRequest;
    response: SearchIndexResponse;
  };
  'catalog.members': {
    request: CatalogMembersRequest;
    response: CatalogMembersResponse | null;
  };
  'search.query': {
    request: SearchQueryRequest;
    response: SearchQueryResponse | null;
  };
  'search.programmes': {
    request: SearchProgrammesRequest;
    response: SearchProgrammesResponse | null;
  };
  'search.vocabulary': {
    request: SearchVocabularyRequest;
    response: SearchVocabularyResponse | null;
  };
  'search.guard': {
    request: SearchGuardRequest;
    response: boolean;
  };
  'search.rules': {
    request: SearchRulesRequest;
    response: void;
  };
  'search.channels': {
    request: SearchChannelsRequest;
    response: SearchChannelsResponse | null;
  };
  'search.catalog': {
    request: SearchCatalogRequest;
    response: SearchCatalogResponse | null;
  };
  'cache.adopt-held': {
    // state: the list's completeness, which the record the worker keeps carries as a cached one does.
    request: { token: string; key: string; timestamp: number; state?: { complete: boolean; refreshAfter: number; freshSince?: number } };
    response: boolean;
  };
  'search.release': {
    request: SearchReleaseRequest;
    response: SearchIndexResponse;
  };
  'search.prewarm': {
    request: SearchPrewarmRequest;
    response: SearchPrewarmResponse;
  };
  'search.persist': {
    request: SearchIndexPersistRequest;
    response: SearchIndexPersistResponse;
  };
  'list-search.index': {
    request: ListSearchIndexRequest;
    response: SearchIndexResponse;
  };
  'list-search.query': {
    request: ListSearchQueryRequest;
    response: SearchRankedIndices | null;
  };
  'list-search.release': {
    request: ScopedSearchReleaseRequest;
    response: SearchIndexResponse;
  };
  'mapping-search.index': {
    request: MappingSearchIndexRequest;
    response: SearchIndexResponse;
  };
  'mapping-search.query': {
    request: MappingSearchQueryRequest;
    response: MappingRankedIndices | null;
  };
  'mapping-search.similar': {
    request: MappingSimilarRequest;
    response: MappingSimilarResponse | null;
  };
  'mapping-search.release': {
    request: ScopedSearchReleaseRequest;
    response: SearchIndexResponse;
  };
}
