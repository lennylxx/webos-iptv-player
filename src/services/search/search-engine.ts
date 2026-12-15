import type { Channel, PlaylistEntry, Programme, SeriesItem, VodItem } from '../../types';
import { PlaylistService } from '../playlist-service';
import { EpgService } from '../epg-service';
import { discardBrokenCatalog } from '../idb-cache';
import { ChannelCustomizationService } from '../channel-customization';
import { StorageService } from '../storage-service';
import { persistSearchIndexes, takeDeclinedIndexes } from '../search-index-store';
import { getSearchCatalogExpiresAt, onCatalogListRefreshed, WholeCatalogUnavailable } from '../xtream-catalog';
import { sameCatalogConcealment } from '../../utils/catalog-concealment';
import {
  expandedQueries,
  hasMultilingualSynonyms,
  transliterates,
  namesHaveScript,
  prepareNameSearchItems,
  prepareSearchItems,
  preparedHaveScript,
  rankExpanded,
  rankPreparedNamesTopK,
  rankPreparedTopK,
  type PreparedNameSearchIndex,
  type PreparedSearchItem,
} from '../../utils/channel-search';
import { CONFIG } from '../../config';
import { createLogger } from '../../utils/logger';
import { getLocale } from '../../i18n';
import { onFrameOrTimeout, runInFrameSlices } from '../../utils/frame-slices';
import {
  appWorkerGeneration,
  retainAppWorker,
  runAppWorkerTask,
} from '../../workers/app-worker-client';
import {
  isSeriesConcealed,
  isVodConcealed,
  liveParentalRequest,
  ParentalControlService,
} from '../parental-control';
import type {
  SearchIndexCandidate,
  SearchCachedNames,
  SearchCacheRecord,
  SearchAiGenres,
  SearchCatalogOp,
  SearchCatalogRecord,
  SearchCatalogResponse,
  SearchChannelsOp,
  SearchChannelsResponse,
  SearchIndexChunk,
  SearchIndexRequest,
  SearchIndexSource,
  SearchOwner,
  SearchProgrammeRuns,
  SearchProgrammesRequest,
  SearchQueryRequest,
  SearchQueryResponse,
} from '../../workers/tasks';
import {
  cachedChannelsRequest,
  cachedNamesRequest,
  channelDocument,
  ProgrammeRuns,
  sampleDocuments,
  selectCatalogItems,
} from './search-cache-source';
import type { AskFilter, AskType } from '../ask-search/ask-query';
import { askWindows } from '../ask-search/time-window';
import {
  askChannels,
  collectPrograms,
  interleave,
  namesByCount,
  narrowsPrograms,
  programDocument,
  programKey,
  rankNames,
  matchPrograms,
  rankPrograms,
  wantsType,
} from '../ask-search/execute';
import {
  askMovies,
  askSeries,
  type AskCatalogCategories,
} from '../ask-search/catalog-source';
import { aiGenreTable, ProgramGenres, programGenreName } from '../program-genres';
import type { LiveProtection } from '../../utils/live-protection';
import { askCategoryIds } from '../ask-search/catalog-source';
import {
  CatalogUnavailable,
  SearchCatalogSources,
  type CatalogLoadResult,
  type CatalogSourceLoad,
  type CatalogSources,
} from './search-catalog-sources';

const log = createLogger('Search');
// How often an AI search's filter runs again when the lists change under it.
const ASK_LIST_ATTEMPTS = 3;

export interface ProgramResult {
  channel: Channel;
  channelIndex: number;
  programme: Programme;
  // Which of the channel's programmes starting at the same time, where several do.
  ordinal?: number;
}

export interface ResultLists {
  channels: Channel[];
  programs: ProgramResult[];
  movies: VodItem[];
  series: SeriesItem[];
}

export interface SearchExpansionReader {
  alternativesFor(query: string): string[] | undefined;
  settledOn(query: string): boolean;
}

// The view a session reports to; it decides what to query and show again.
export interface SearchSessionHost {
  readonly expansion: SearchExpansionReader;
  // Sources landed: `settled` once every one is indexed, else more follow.
  indexChanged(wasPartial: boolean, settled: boolean): void;
  // This session's catalog was indexed, or failed to be.
  catalogSettled(): void;
  // A refreshed catalog was indexed, or failed to be, for an open session.
  catalogRefreshed(): Promise<void>;
  // A new program index replaced the one the shown results came from.
  programmesRefreshed(): Promise<void>;
  // A channel load finished; `reindexed` when the worker took the new list.
  channelsRefreshed(reindexed: boolean): void;
  // The index must start over for the same account and query.
  reopen(): Promise<void>;
  // The session let its index go; results pointing into it must too.
  released(): void;
}

interface WorkerPrograms {
  channels: Channel[];
  // The guide the worker's programmes came from; results wait for a newer one.
  guideRevision: number;
  runChannels: Uint32Array;
  counts: Uint32Array;
  // The program index of each run's first programme.
  starts: Uint32Array;
  total: number;
}

function workerPrograms(channels: Channel[], guideRevision: number, runs: SearchProgrammeRuns): WorkerPrograms {
  const starts = new Uint32Array(runs.counts.length);
  let total = 0;
  for (let run = 0; run < runs.counts.length; run++) {
    starts[run] = total;
    total += runs.counts[run];
  }
  return { channels, guideRevision, runChannels: runs.channels, counts: runs.counts, starts, total };
}

// The guide this page holds must list the run's programmes as the worker's
// cache did; a run whose count changed shows none of its programmes.
function workerProgramAt(runs: WorkerPrograms, index: number): ProgramResult | null {
  if (index < 0 || index >= runs.total || !runs.starts.length) return null;
  let low = 0;
  let high = runs.starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (runs.starts[middle] <= index) low = middle;
    else high = middle - 1;
  }
  const channelIndex = runs.runChannels[low];
  const channel = runs.channels[channelIndex];
  const id = channel ? EpgService.findChannelId(channel) : null;
  const programmes = id ? EpgService.getProgrammes(id) : null;
  if (!programmes || programmes.length !== runs.counts[low]) return null;
  return { channel, channelIndex, programme: programmes[index - runs.starts[low]] };
}

// Saved guide mappings by channel index; mappings stay few, so this walks them.
function channelMappings(): Array<[number, string]> {
  const mappings: Array<[number, string]> = [];
  for (const [key, guideKey] of ChannelCustomizationService.epgMappings()) {
    for (const index of PlaylistService.indicesOfKey(key)) mappings.push([index, guideKey]);
  }
  return mappings;
}

/**
 * The parental rules as they stand: a catalog the phone remote's session
 * filtered by other rules answers nothing.
 */
export function rulesEpoch(): string {
  return [
    ParentalControlService.enabled ? 1 : 0,
    ParentalControlService.rulesRevision,
    ParentalControlService.approvedSources.join(','),
  ].join('|');
}

// The guide as the page shows it past its revision: mappings and shifts,
// which a cached program index's times and channels follow.
export function guideView(): string {
  return JSON.stringify([
    EpgService.mappingRevision,
    ChannelCustomizationService.epgMappings(),
    ChannelCustomizationService.epgOffsets(),
  ]);
}

// Channels' own guide shifts by channel index; they stay few, like mappings.
function channelShifts(): Array<[number, number]> {
  const shifts: Array<[number, number]> = [];
  for (const [key, minutes] of ChannelCustomizationService.epgOffsets()) {
    for (const index of PlaylistService.indicesOfKey(key)) shifts.push([index, minutes]);
  }
  return shifts;
}

const MATCH_SAMPLES = 16;

function sampleIndices(count: number): number[] {
  const indices: number[] = [];
  if (count <= 0) return indices;
  const step = count <= MATCH_SAMPLES ? 1 : (count - 1) / (MATCH_SAMPLES - 1);
  for (let i = 0; i < Math.min(count, MATCH_SAMPLES); i++) indices.push(Math.round(i * step));
  return indices;
}

export interface SearchSessionOptions {
  // Search ranks on the page and loads catalogs there when the worker can't;
  // the phone remote's session answers from the worker or not at all.
  pageFallback: boolean;
  // conceal: hide mode's rules filter the catalog, as Search shows it;
  // protect: every rule does, so nothing guarded leaves the worker.
  parental: 'conceal' | 'protect';
}

const SEARCH_OPTIONS: SearchSessionOptions = { pageFallback: true, parental: 'conceal' };

// The AI genres the worker reads uncategorized programmes by, built once per version.
let aiGenres: { version: string; table: Array<[number, number, string]> | null } | null = null;

function currentAiGenres(): { version: string; table: Array<[number, number, string]> | null } {
  const version = `${String(ProgramGenres.revision)}|${getLocale()}|${ProgramGenres.active ? 1 : 0}`;
  if (!aiGenres || aiGenres.version !== version) aiGenres = { version, table: aiGenreTable() };
  return aiGenres;
}

// Each catalog list of a session that indexes them apart.
interface CatalogKinds {
  movies: 'pending' | 'ready' | 'lost';
  series: 'pending' | 'ready' | 'lost';
}

// Sources still on their way to the worker in this session.
export interface PendingIndex {
  channels: boolean;
  programmes: boolean;
  catalog: boolean;
}

interface SourcePost {
  id: number;
  // Settles once this post stops sending chunks.
  sent: Promise<void>;
  result: Promise<boolean>;
}

interface LocalIndexes {
  programs: PreparedSearchItem<ProgramResult>[];
  movies: PreparedNameSearchIndex<VodItem>;
  series: PreparedNameSearchIndex<SeriesItem>;
}

function nextFrame(): Promise<void> {
  return new Promise(resolve => requestAnimationFrame(() => resolve()));
}

// The next frame, or a short wait when none comes, as behind a playing video.
function nextFrameOrTimeout(): Promise<void> {
  return new Promise(resolve => onFrameOrTimeout(resolve, FRAME_WAIT_MS));
}

interface PageGuideList {
  offsetMs: number;
  programmes: Programme[];
}

// A catalog the worker holds as a record: an empty list stands in for it, so
// identity checks still see a change, and answers carry the ranked items.
const recordLists = new WeakSet<unknown[]>();

interface GuardBuild {
  channels: Channel[];
  // The channels it checks: a list still loading grows in place.
  count: number;
  epoch: string;
  token: string;
  // The guarded channels' indices; null when the build stopped.
  done: Promise<number[] | null>;
}

let guardTokens = 0;
// Channels checked against the rules per slice of a guard build.
const GUARD_SLICE = 256;
// The longest the phone remote's work waits for a frame the TV may not draw.
const FRAME_WAIT_MS = 50;

// A guard for the worker's channels, and whether it still holds for the
// rules, session, worker, and channel post it was made for.
interface HeldGuard {
  guard: LiveProtection | null;
  holds: () => boolean;
}

function recordList<T>(): T[] {
  const list: T[] = [];
  recordLists.add(list);
  return list;
}

// The items sent whole with an answer, in its ranked order.
function deliveredAt(pairs: Array<[number, unknown]> | undefined, indices: number[]): unknown[] {
  const byIndex = new Map(pairs ?? []);
  const items: unknown[] = [];
  for (const index of indices) if (byIndex.has(index)) items.push(byIndex.get(index));
  return items;
}

function isRecordList(list: unknown[]): boolean {
  return recordLists.has(list);
}

function sameCatalogRecord(left: SearchCatalogRecord | null, right: SearchCatalogRecord): boolean {
  return !!left && left.record.store === right.record.store && left.record.key === right.record.key
    && left.record.timestamp === right.record.timestamp
    && sameCatalogConcealment(left.concealment, right.concealment);
}

// Record items the worker sent this epoch, by catalog index.
interface DeliveredItems {
  epoch: number;
  movies: Map<number, VodItem>;
  series: Map<number, SeriesItem>;
}

function deliveredItems(epoch: number): DeliveredItems {
  return { epoch, movies: new Map(), series: new Map() };
}

type RecordFallback = Array<{ name: string }> | 'synced' | 'replaced' | null;

function sameCacheRef(left: SearchCacheRecord, right: SearchCacheRecord): boolean {
  return left.store === right.store && left.key === right.key && left.timestamp === right.timestamp;
}

function sameCatalogSource(left: SearchCachedNames | null, right: SearchCachedNames | null): boolean {
  if (!left || !right || left.record.key !== right.record.key
    || left.record.timestamp !== right.record.timestamp || left.length !== right.length) return false;
  if (!left.selection || !right.selection) return left.selection === right.selection;
  if (left.selection.length !== right.selection.length) return false;
  for (let i = 0; i < left.selection.length; i++) {
    if (left.selection[i] !== right.selection[i]) return false;
  }
  return true;
}

// One search's index over Channels / Programs / Movies / Series: the
// channels, guide, and an account's whole catalogs indexed in the app worker
// (or ranked on this thread when it fails), and the queries against them.
export class SearchSession {
  private openAccount: PlaylistEntry | null = null;
  private isActive = false;
  private allVod: VodItem[] = [];
  private allSeries: SeriesItem[] = [];
  private programIndex: ProgramResult[] = [];
  // The guide lists the page's program index holds, by the unshifted list
  // each was copied from, so AI search reuses them; weak, so a refreshed
  // guide's old lists can go.
  private pageGuideLists: WeakMap<readonly Programme[], PageGuideList> | null = null;
  private programRuns = new ProgrammeRuns();
  // Programmes the worker matched to the channels itself; the page then holds
  // no program index and builds a result only when it is shown.
  private workerPrograms: WorkerPrograms | null = null;
  // The worker read this session's channels from the playlist cache, so it
  // can match them to the guide.
  private workerChannelsCached = false;
  // The page program index build in flight, which callers for the same lists join.
  private programBuild: {
    generation: number;
    channels: Channel[];
    guideRevision: number;
    done: Promise<boolean>;
  } | null = null;
  // The channel list and guide whose worker-matched programmes disagreed
  // with the guide shown; the page matches them itself while both last.
  private pageProgrammesFor: { channels: Channel[]; guideRevision: number } | null = null;
  // The catalog-cache selections behind allVod / allSeries, when available.
  private vodCache: SearchCachedNames | null = null;
  private seriesCache: SearchCachedNames | null = null;
  // The catalog records the worker holds for allVod / allSeries in record mode.
  private vodRecord: SearchCatalogRecord | null = null;
  private seriesRecord: SearchCatalogRecord | null = null;
  // allVod / allSeries lists loaded on the page that miss categories.
  private partialHeld = new WeakSet<object>();
  private delivered = deliveredItems(-1);
  // The worker generation that sent the delivered items.
  private deliveredWorker: number | null = null;
  // The channel list whose documents the worker holds in this session.
  private workerChannels: Channel[] | null = null;
  private indexedChannels: Channel[] | null = null;
  private indexedGuideRevision: number | null = null;
  // The guide view (mappings and shifts) the program index was built for.
  private indexedGuideKey: string | null = null;
  private loadedFor: string | null = null;
  private catalogExpiresAt = 0;
  // The load that stands in for a catalog record the worker could not read.
  private recordFallback: AbortController | null = null;
  // The session that already synced each record again after a failed read.
  private readonly resynced = { movies: -1, series: -1 };
  // A second caller in the same session shares the first one's fallback.
  private readonly fallbacks: {
    movies?: { sessionId: number; result: Promise<RecordFallback> };
    series?: { sessionId: number; result: Promise<RecordFallback> };
  } = {};
  private loadingCatalog = false;
  private catalogKinds: CatalogKinds | null = null;
  // Refreshes of each list that landed while a load indexed the copy they
  // replaced, which are indexed after it.
  private readonly catalogRefreshes = { movies: 0, series: 0 };
  // The session whose catalog refresh waits for its other sources to settle.
  private refreshOnSettle: number | null = null;
  // The guarded channels the page found for posted channels, by list and rules.
  // Every channel the rules guard among the channels this page posted, which
  // the worker is sent once, and each request names by its token.
  private guardBuild: GuardBuild | null = null;
  private guardSent: { key: string; done: Promise<boolean> } | null = null;
  // The rules last announced to each worker, by generation and epoch.
  private rulesSent = '';
  // Settles once this session's channels and programs are indexed.
  private catalogGate: Promise<unknown> = Promise.resolve();
  // A catalog load a reopen shares waits for the newest session's gate.
  private readonly awaitCatalogGate = async (): Promise<void> => {
    let gate: Promise<unknown>;
    do {
      gate = this.catalogGate;
      await gate;
    } while (gate !== this.catalogGate);
  };
  private completion: number | null = null;
  // A playlist load is running; refreshChannels() ends it once the load is done.
  private channelLoad = false;
  private pendingSources: PendingIndex | null = null;
  // The worker's channels are empty until a channels-only repost lands.
  private channelRepost: { sessionId: number; posted: boolean; done: Promise<void> } | null = null;
  private programIndexGeneration = 0;
  private workerSession = 0;
  // Counts the index changes reported to the host.
  private indexChanges = 0;
  private workerIndexReady = false;
  // A post failed, so the worker may hold a partial index; the next query rebuilds it.
  private workerIndexLost = false;
  // Sources that settled without an index: answers leave them out until the rebuild.
  private lostSources: Partial<Record<keyof PendingIndex, true>> | null = null;
  // One rebuild of a lost index per session; queries meanwhile wait for it.
  private recovery: { sessionId: number; done: Promise<boolean> } | null = null;
  // A rebuild of the session's lost index failed: until `at`, its queries rank
  // on the main thread rather than post the whole index to that worker again.
  // `logged`: the failure was logged, and is not again until a rebuild succeeds.
  private recoveryRetry: {
    sessionId: number;
    at: number;
    generation: number | null;
    logged: boolean;
  } | null = null;
  // The catalog lists the worker ranks, which can trail allVod/allSeries
  // while a refresh is posted; worker indices map onto these.
  private indexedVod: VodItem[] = [];
  private indexedSeries: SeriesItem[] = [];
  // How this session's index reached the worker, for its diagnostic event.
  private indexStats = { startedAt: 0, hintAt: 0, persisted: 0, built: 0, posted: 0 };
  // The latest chunked post of each source; a source posts one sequence at a time.
  private sourcePosts: Partial<Record<SearchIndexSource, SourcePost>> = {};
  private sourcePostId = 0;
  private workerIndexedChannels: Channel[] | null = null;
  // The post the worker's channels came from, when the page posted them.
  private workerChannelsPost: number | null = null;
  // Whether the posted channels were the whole list: a running load grows it
  // in place, so the same array may hold more by now.
  private workerChannelsComplete = false;
  private workerIndexedChannelsComplete = false;
  private workerIndexedGuideRevision: number | null = null;
  private workerIndexedGuideKey: string | null = null;
  private workerIndexedAccountId: string | null = null;
  private workerIndexedGeneration: number | null = null;
  private workerResetGeneration: number | null = null;
  private workerIndexedVod: VodItem[] | null = null;
  private workerIndexedSeries: SeriesItem[] | null = null;
  private releaseWorker: (() => void) | null = null;
  // What the index served when leaving let go of the page's catalog, so a
  // resume can keep its results while the index loads again.
  private droppedIndex: {
    channels: Channel[] | null;
    guideRevision: number | null;
    guideKey: string | null;
    accountId: string | null;
  } | null = null;
  // The session the worker indexed for this engine, until it is released.
  private workerHeld: { sessionId: number; generation: number | null } | null = null;
  private askNameCache: { key: string; list: Channel[]; channels: Channel[]; genres: string[] } | null = null;
  private readonly unsubscribe: () => void;
  private readonly unsubscribeRules: () => void;
  private disposed = false;

  // The AI genres version the worker session holds, by session and worker.
  private sentGenres = '';

  constructor(
    private readonly host: SearchSessionHost,
    private readonly owner: SearchOwner,
    private readonly options: SearchSessionOptions = SEARCH_OPTIONS,
  ) {
    this.unsubscribe = onCatalogListRefreshed((key, changed) => this.onCatalogRefreshed(key, changed));
    this.unsubscribeRules = options.parental === 'protect'
      ? ParentalControlService.subscribe(() => this.announceRules())
      : () => undefined;
  }

  // A request already sent under the rules just left answers nothing: the
  // worker hears of new rules before any reply it still owes.
  private announceRules(): void {
    const generation = appWorkerGeneration();
    if (generation === null) return;
    const epoch = rulesEpoch();
    const sent = `${String(generation)}|${epoch}`;
    if (this.rulesSent === sent) return;
    this.rulesSent = sent;
    void runAppWorkerTask('search.rules', { epoch }).catch(() => undefined);
  }

  // The session is done for good: it stops its catalog load and refreshes.
  dispose(): void {
    this.disposed = true;
    // Continuations of the last session find it gone.
    this.workerSession++;
    this.deactivate();
    this.abortCatalogLoad();
    this.unsubscribe();
    this.unsubscribeRules();
    this.releaseWorkerSession();
  }

  get session(): number {
    return this.workerSession;
  }

  get account(): PlaylistEntry | null {
    return this.openAccount;
  }

  get active(): boolean {
    return this.isActive;
  }

  get catalogLoading(): boolean {
    return this.loadingCatalog;
  }

  // Until every source is indexed, queries wait and the results show a hint.
  get pendingIndex(): Readonly<PendingIndex> | null {
    return this.pendingSources;
  }

  // The generation of the full query that replaces partial results, while in flight.
  get completingPartial(): number | null {
    return this.completion;
  }

  beginCompletion(generation: number): void {
    this.completion = generation;
  }

  endCompletion(generation: number): void {
    if (this.completion === generation) this.completion = null;
  }

  // The latest query's results are the fullest; no older partial one is pending.
  clearCompletion(): void {
    this.completion = null;
  }

  // Opens on `account`; true when the worker's index serves it as it is.
  prepare(account: PlaylistEntry | null): boolean {
    if (this.disposed) return false;
    this.isActive = true;
    this.droppedIndex = null;
    // Another task may have started a new, empty worker since the index was built.
    const generation = appWorkerGeneration();
    if (generation === null || generation !== this.workerIndexedGeneration) {
      this.invalidateWorkerIndex();
    }
    const reuseWorkerIndex = this.canReuseWorkerIndex(account);
    if (!this.releaseWorker) this.releaseWorker = retainAppWorker();
    if (SearchCatalogSources.loadingOther(this, account?.id)) this.abortCatalogLoad();
    SearchCatalogSources.abortOtherAccounts(this, account?.id);
    // A list of this account already in stays for this open to join the
    // download that still lands the other.
    if (this.loadedFor !== account?.id && !(account && SearchCatalogSources.loading(this, account.id))) {
      this.allVod = [];
      this.allSeries = [];
      this.vodCache = null;
      this.seriesCache = null;
      this.vodRecord = null;
      this.seriesRecord = null;
      this.loadedFor = null;
      this.catalogExpiresAt = 0;
    }
    this.openAccount = account;
    if (!reuseWorkerIndex) this.pendingSources = { channels: true, programmes: true, catalog: !!account };
    return reuseWorkerIndex;
  }

  reuse(): void {
    this.logIndexReady('reused');
    const account = this.account;
    if (account && Date.now() >= this.catalogExpiresAt) this.refreshCatalogIndex(account);
  }

  // Indexes every source again in a new worker session; `query` is shown meanwhile.
  async start(query: string): Promise<void> {
    if (this.disposed) return;
    const account = this.account;
    const sessionId = ++this.workerSession;
    if (this.workerPrograms) {
      // They belong to the previous worker session; the page has no index yet.
      this.workerPrograms = null;
      this.indexedChannels = null;
      this.indexedGuideRevision = null;
    }
    this.invalidateWorkerIndex();
    this.workerIndexLost = false;
    this.lostSources = null;
    this.completion = null;
    this.recoveryRetry = null;
    const now = Date.now();
    this.indexStats = { startedAt: now, hintAt: query.trim() ? now : 0, persisted: 0, built: 0, posted: 0 };
    this.workerChannels = null;
    this.workerChannelsPost = null;
    this.guardBuild = null;
    this.guardSent = null;
    const workerReset = new Promise<boolean>((resolve, reject) => {
      this.onFrame(() => {
        if (!this.active || sessionId !== this.workerSession) {
          resolve(false);
          return;
        }
        // Indexes declined while the worker was not ours are offered again.
        const reoffer = takeDeclinedIndexes();
        const reset: SearchIndexRequest = { owner: this.owner, sessionId, reset: true };
        if (reoffer) reset.reoffer = reoffer;
        this.indexWorker(reset).then(resolve, reject);
      });
    });
    const primary = this.indexChannelsAndProgrammes(sessionId, workerReset).catch((error: unknown) => {
      if (sessionId !== this.workerSession) return;
      // Queries rebuild a lost index themselves; don't leave the hint up.
      log.error('Search index build failed', 'event=search.worker.index.failed', error);
      this.indexLost(sessionId, 'error', 'channels', 'programmes');
    });
    this.catalogKinds = null;
    if (account && !this.options.pageFallback) {
      this.catalogGate = primary;
      this.startCatalogByKind(sessionId, account, workerReset);
    } else if (account) {
      this.loadingCatalog = true;
      this.catalogGate = primary;
      // A list the page loads and posts holds the UI thread for seconds, so
      // channels and programs get indexed, and answer, first. The worker
      // loads and reads a catalog record off this thread meanwhile.
      const ahead = typeof Worker === 'undefined' ? primary : Promise.resolve();
      const seen = { ...this.catalogRefreshes };
      const catalogIndexed = ahead.then(() => {
        // A load starting once Search closed would land lists nothing drops.
        if (sessionId !== this.workerSession || !this.active) return false;
        // A session closed while it loads still caches the catalog, but posts
        // nothing: that would start a worker nothing holds.
        return this.loadCatalog(account).then(async (sources) => {
          if (!await workerReset || sessionId !== this.workerSession || !this.active) return false;
          if (!isRecordList(this.allVod) || !isRecordList(this.allSeries)) await primary;
          if (sessionId !== this.workerSession || !this.active) return false;
          return this.indexCatalog(sessionId, sources.movies, sources.series);
        });
      });
      const settled = (indexed: boolean): void => {
        if (sessionId !== this.workerSession) return;
        this.loadingCatalog = false;
        if (indexed) this.indexSettled(sessionId, 'catalog');
        else this.indexLost(sessionId, this.active ? 'rejected' : 'closed', 'catalog');
        if (this.active) this.host.catalogSettled();
        this.refreshedMeanwhile(account, seen);
      };
      catalogIndexed.then(settled, () => {
        if (sessionId !== this.workerSession) return;
        this.loadingCatalog = false;
        this.indexLost(sessionId, 'error', 'catalog');
        if (this.active) this.host.catalogSettled();
      });
    }
    await primary;
  }

  async refreshPrograms(): Promise<void> {
    this.programIndexGeneration++;
    this.indexedChannels = null;
    this.indexedGuideRevision = null;
    if (!this.active) {
      // A rebuild or repost still running after the close finishes on its own
      // lists; an initial build stops at the close and never settles.
      const building = this.recovery || this.channelRepost;
      // After the page's catalog was let go, what the index served stands for it.
      const held = this.droppedIndex ?? {
        guideRevision: this.workerIndexedGuideRevision,
        channels: this.workerIndexedChannels,
      };
      if (!building && (held.guideRevision !== EpgService.guideRevision
        || held.channels !== PlaylistService.channels)) this.releasePrograms();
      return;
    }
    const sessionId = this.workerSession;
    // A settle this build caused runs the query itself; otherwise the
    // results shown may come from the index this build replaced. A build a
    // newer one replaced leaves the query to that one (#5).
    let requeried = false;
    try {
      const indexed = await this.buildProgramIndex(true, sessionId);
      const settling = this.indexChanges;
      this.programIndexDone(sessionId, indexed);
      requeried = indexed === null || this.indexChanges !== settling;
      // A reopen may reuse the worker's index for the guide it now holds.
      if (indexed && this.workerIndexReady && !this.workerIndexLost && sessionId === this.workerSession
        && this.indexedChannels === this.workerIndexedChannels) {
        this.workerIndexedGuideRevision = this.indexedGuideRevision;
        this.workerIndexedGuideKey = this.indexedGuideKey;
      }
    } catch (error) {
      log.error('Search program index failed', 'event=search.worker.index.failed', 'scope=programmes', error);
      this.indexLost(sessionId, 'error', 'programmes');
    }
    if (!requeried && this.active && sessionId === this.workerSession && !this.pendingSources) {
      await this.host.programmesRefreshed();
    }
  }

  beginChannelLoad(): void {
    this.channelLoad = true;
  }

  // Indexes the channels a load finished while Search was open.
  async refreshChannels(): Promise<void> {
    this.channelLoad = false;
    if (!this.active) return;
    if (this.canReuseWorkerIndex(this.account)) {
      // The load left the list as it was; only the loading hint goes.
      this.host.channelsRefreshed(false);
      return;
    }
    // A channel build in flight or a lost index starts over; a catalog or
    // guide still indexing carries on and settles the index itself.
    if (this.pendingSources?.channels || this.workerIndexLost
      || (!this.pendingSources && !this.workerIndexReady)) {
      await this.host.reopen();
      return;
    }
    const sessionId = this.workerSession;
    const repost = { sessionId, posted: false, done: this.repostChannels(sessionId) };
    this.channelRepost = repost;
    try {
      await repost.done;
    } finally {
      if (this.channelRepost === repost) this.channelRepost = null;
    }
    if (!this.active || sessionId !== this.workerSession) return;
    this.host.channelsRefreshed(true);
  }

  invalidateCatalog(): void {
    this.releaseWorkerSession();
    this.abortCatalogLoad();
    this.pendingSources = null;
    this.catalogKinds = null;
    this.completion = null;
    this.workerSession++;
    this.recoveryRetry = null;
    this.allVod = [];
    this.allSeries = [];
    this.vodCache = null;
    this.seriesCache = null;
    this.vodRecord = null;
    this.seriesRecord = null;
    this.delivered = deliveredItems(-1);
    this.loadedFor = null;
    this.droppedIndex = null;
    this.invalidateWorkerIndex();
  }

  // An open that failed lets go of all it began, so the next one starts afresh.
  abandon(): void {
    this.releaseWorkerSession();
    this.workerSession++;
    this.pendingSources = null;
    this.completion = null;
    this.loadingCatalog = false;
    this.catalogKinds = null;
    this.invalidateWorkerIndex();
    // Nothing the next open finds again keeps the lists it indexed alive.
    this.workerChannels = null;
    this.workerChannelsPost = null;
    this.indexedChannels = null;
    this.indexedGuideRevision = null;
    this.indexedGuideKey = null;
    this.workerPrograms = null;
    this.programIndex = [];
    this.pageGuideLists = null;
    this.programRuns = new ProgrammeRuns();
    this.pageProgrammesFor = null;
    this.guardBuild = null;
    this.guardSent = null;
    this.deactivate();
  }

  deactivate(): void {
    this.isActive = false;
    // The catalog download stops with the session, so the worker it runs on
    // can idle out; the next open downloads it again.
    this.abortCatalogLoad();
    this.programIndexGeneration++;
    this.recoveryRetry = null;
    this.releaseWorker?.();
    this.releaseWorker = null;
    this.delivered = deliveredItems(-1);
    this.dropPageCatalog();
  }

  // A catalog loaded on this thread can take hundreds of MiB, so it goes
  // with the session: the worker's index points into it, so that goes too,
  // and the next open loads both again. Catalogs the worker holds as
  // records stay for a fast reopen.
  private dropPageCatalog(): void {
    const pageHeld = (list: unknown[] | null): boolean => !!list && list.length > 0 && !isRecordList(list);
    // What the worker was last marked holding can trail a list a refresh replaced.
    if (![this.allVod, this.allSeries, this.indexedVod, this.indexedSeries,
      this.workerIndexedVod, this.workerIndexedSeries].some(pageHeld)) return;
    this.droppedIndex = this.canReuseWorkerIndex(this.openAccount) ? {
      channels: this.workerIndexedChannels,
      guideRevision: this.workerIndexedGuideRevision,
      guideKey: this.workerIndexedGuideKey,
      accountId: this.workerIndexedAccountId,
    } : null;
    this.releaseWorkerSession();
    // Continuations of the session find it gone and adopt no list.
    this.workerSession++;
    this.pendingSources = null;
    this.completion = null;
    this.catalogKinds = null;
    this.invalidateWorkerIndex();
    this.allVod = [];
    this.allSeries = [];
    this.indexedVod = [];
    this.indexedSeries = [];
    this.vodCache = null;
    this.seriesCache = null;
    this.vodRecord = null;
    this.seriesRecord = null;
    delete this.fallbacks.movies;
    delete this.fallbacks.series;
    this.loadedFor = null;
    this.catalogExpiresAt = 0;
  }

  // The channels-only repost a query of this session waits for, if any.
  pendingRepost(): Promise<void> | null {
    const repost = this.channelRepost;
    return repost && repost.sessionId === this.workerSession && !repost.posted ? repost.done : null;
  }

  get repostingChannels(): boolean {
    return this.channelRepost?.sessionId === this.workerSession;
  }

  // A query waits for the index, behind the hint.
  hintShown(): void {
    if (!this.indexStats.hintAt) this.indexStats.hintAt = Date.now();
  }

  get workerLost(): boolean {
    return this.workerIndexLost;
  }

  // The worker's answer to `query`; the caller keeps its delivered items.
  queryWorker(sessionId: number, query: string): { pending: Promise<SearchQueryResponse | null>; worker: number | null } {
    const pending = runAppWorkerTask('search.query', this.queryRequest({
      owner: this.owner,
      sessionId,
      query,
      limit: CONFIG.SEARCH.RESULTS,
      includeCatalog: !!this.account && !this.pendingSources?.catalog && !this.lostSources?.catalog,
      includeProgrammes: !this.repostingChannels
        && !this.pendingSources?.programmes && !this.lostSources?.programmes,
    }));
    return { pending, worker: appWorkerGeneration() };
  }

  // The lists an answer's indices map onto changed since it was asked.
  listsMoved(lists: unknown[]): boolean {
    return !sameLists(lists, this.indexedLists());
  }

  workerResults(response: SearchQueryResponse): ResultLists {
    return this.resultsOf(response, this.indexedVod, this.indexedSeries);
  }

  localResults(response: SearchQueryResponse): ResultLists {
    return this.resultsOf(response, this.allVod, this.allSeries);
  }

  // Catalogs the worker holds as records, which only it can rank.
  catalogRecords(): { movies: boolean; series: boolean } {
    return { movies: isRecordList(this.allVod), series: isRecordList(this.allSeries) };
  }

  // Programs or the catalog still land after the channels.
  partialIndex(): boolean {
    const pending = this.pendingSources;
    if (!pending || pending.channels || !(pending.programmes || pending.catalog)) return false;
    return !this.workerIndexLost || (!!this.lostSources && !this.lostSources.channels);
  }

  private async indexChannelsAndProgrammes(
    sessionId: number,
    workerReset: Promise<boolean>,
  ): Promise<void> {
    const reset = await workerReset;
    if (!reset || !this.active || sessionId !== this.workerSession) return;
    const channels = PlaylistService.channels;
    const complete = PlaylistService.complete;
    let posted = false;
    let post: number | null = null;
    const postChannels = (): Promise<boolean> => {
      posted = true;
      const result = this.postSource(
        sessionId,
        'channels',
        channels.length,
        index => channelDocument(channels[index]),
      );
      post = this.sourcePosts.channels?.id ?? null;
      return result;
    };
    const cachedChannels = cachedChannelsRequest(channels, PlaylistService.getChannelCacheSource());
    this.workerChannelsCached = false;
    const channelsIndexed = cachedChannels
      ? await this.indexWorkerFromCache({ owner: this.owner, sessionId, cachedChannels }, postChannels)
      : await postChannels();
    if (!channelsIndexed) {
      this.indexLost(sessionId, this.active ? 'rejected' : 'closed', 'channels', 'programmes');
      return;
    }
    if (!this.active || sessionId !== this.workerSession) return;
    this.workerChannels = channels;
    this.workerChannelsPost = posted ? post : null;
    this.workerChannelsComplete = complete;
    this.workerChannelsCached = !posted;
    this.indexSettled(sessionId, 'channels');
    this.programIndexDone(sessionId, await this.buildProgramIndex(false, sessionId));
  }

  // Closed over a guide or playlist since replaced, Search cannot reuse its
  // index on reopen, so it lets the old programmes and channels go.
  private releasePrograms(): void {
    this.droppedIndex = null;
    this.releaseWorkerSession();
    // The build the close abandoned left its sources pending; a late settle
    // of the old session must not land on the next one.
    this.pendingSources = null;
    this.completion = null;
    this.workerSession++;
    this.invalidateWorkerIndex();
    this.programIndex = [];
    this.pageGuideLists = null;
    this.programRuns = new ProgrammeRuns();
    this.workerPrograms = null;
    this.pageProgrammesFor = null;
    this.workerChannels = null;
    this.workerChannelsPost = null;
    this.host.released();
  }

  private async repostChannels(sessionId: number): Promise<void> {
    const channels = PlaylistService.channels;
    const complete = PlaylistService.complete;
    this.invalidateWorkerIndex();
    this.workerChannelsCached = false;
    const result = this.postSource(
      sessionId,
      'channels',
      channels.length,
      index => channelDocument(channels[index]),
    );
    const own = this.sourcePosts.channels;
    const posted = await result;
    if (sessionId !== this.workerSession) return;
    if (!posted) {
      this.workerIndexLost = true;
      return;
    }
    this.workerChannels = channels;
    this.workerChannelsPost = own?.id ?? null;
    this.workerChannelsComplete = complete;
    const repost = this.channelRepost;
    if (this.active && this.options.pageFallback && EpgService.loaded
      && repost?.sessionId === sessionId && own === this.sourcePosts.channels) {
      // The new channels and catalog can answer before the guide maps onto this list.
      repost.posted = true;
      this.host.channelsRefreshed(true);
    }
    // Program results point at channel indexes, so they follow the new list.
    let programs = await this.buildProgramIndex(true, sessionId);
    // A guide that landed meanwhile restarted the build; the repost still
    // owns marking the index ready, so it builds again.
    while (programs === null && this.active && sessionId === this.workerSession) {
      programs = await this.buildProgramIndex(true, sessionId);
    }
    if (sessionId !== this.workerSession || programs === null) return;
    if (this.pendingSources) {
      this.programIndexDone(sessionId, programs);
      return;
    }
    if (!programs) {
      this.workerIndexLost = true;
      return;
    }
    this.markWorkerIndexReady(this.account);
  }

  private abortRecordFallback(): void {
    this.recordFallback?.abort();
    this.recordFallback = null;
  }

  // Load the whole catalogs once per account (cached in IndexedDB). A reopen
  // shares the load in flight; only an account switch or a concealment change
  // aborts it, so a stale load can't clobber the current account's catalog.
  private loadCatalog(account: PlaylistEntry): Promise<CatalogSources> {
    if (this.loadedFor === account.id && Date.now() < this.catalogExpiresAt) {
      return Promise.resolve({ movies: true, series: true });
    }
    return SearchCatalogSources.load(this, account, (signal, land) => this.fetchCatalog(account, signal, land));
  }

  // `landed`: each list as soon as it is in, for a session that indexes
  // the two apart.
  private async fetchCatalog(
    account: PlaylistEntry,
    signal: AbortSignal,
    landed?: (kind: 'movies' | 'series', ok: boolean) => void,
  ): Promise<CatalogSources> {
    const [vodLoad, seriesLoad] = SearchCatalogSources.downloadEach(
      account, signal, this.awaitCatalogGate, this.options.pageFallback,
    );
    const stale = (): boolean => signal.aborted || this.account?.id !== account.id
      || !SearchCatalogSources.current(this, signal);
    const concealing = ParentalControlService.concealing;
    const vodApplied = vodLoad.then((vod) => {
      if (stale()) return vod;
      this.applyVod(account, vod, concealing);
      landed?.('movies', vod.ok);
      return vod;
    });
    const seriesApplied = seriesLoad.then((series) => {
      if (stale()) return series;
      this.applySeries(account, series, concealing);
      landed?.('series', series.ok);
      return series;
    });
    const [vod, series] = await Promise.all([vodApplied, seriesApplied]);
    if (stale()) return { movies: false, series: false };
    if (vod.ok && series.ok) {
      const expiresAt = await getSearchCatalogExpiresAt(account.id) ?? 0;
      if (stale()) return { movies: false, series: false };
      this.loadedFor = account.id;
      this.catalogExpiresAt = expiresAt;
      log.debug(
        'catalog loaded',
        vod.data.data?.length ?? 'record',
        'movies,',
        series.data.data?.length ?? 'record',
        'series',
      );
    }
    return { movies: vod.ok, series: series.ok };
  }

  private applyVod(
    account: PlaylistEntry,
    vod: CatalogLoadResult<CatalogSourceLoad<VodItem>>,
    concealing: boolean,
  ): void {
    if (vod.ok && vod.data.record) {
      const record = this.catalogRecord(vod.data.record, 'vod', account.id);
      if (!sameCatalogRecord(this.vodRecord, record)) this.allVod = recordList();
      this.vodRecord = record;
      this.vodCache = null;
    } else if (vod.ok && vod.data.data) {
      const visible = selectCatalogItems(vod.data.data, concealing, isVodConcealed);
      const cache = cachedNamesRequest(vod.data.data, visible.items, visible.selection);
      if (!sameCatalogSource(this.vodCache, cache)) this.allVod = visible.items;
      if (SearchCatalogSources.partial(vod.data.data)) this.partialHeld.add(this.allVod);
      this.vodRecord = null;
      this.vodCache = cache;
    } else if (!vod.ok) {
      this.catalogFailed('movies', vod.error);
    }
  }

  private applySeries(
    account: PlaylistEntry,
    series: CatalogLoadResult<CatalogSourceLoad<SeriesItem>>,
    concealing: boolean,
  ): void {
    if (series.ok && series.data.record) {
      const record = this.catalogRecord(series.data.record, 'series', account.id);
      if (!sameCatalogRecord(this.seriesRecord, record)) this.allSeries = recordList();
      this.seriesRecord = record;
      this.seriesCache = null;
    } else if (series.ok && series.data.data) {
      const visible = selectCatalogItems(series.data.data, concealing, isSeriesConcealed);
      const cache = cachedNamesRequest(series.data.data, visible.items, visible.selection);
      if (!sameCatalogSource(this.seriesCache, cache)) this.allSeries = visible.items;
      if (SearchCatalogSources.partial(series.data.data)) this.partialHeld.add(this.allSeries);
      this.seriesRecord = null;
      this.seriesCache = cache;
    } else if (!series.ok) {
      this.catalogFailed('series', series.error);
    }
  }

  // The phone remote's session indexes each list as it lands, so a movie
  // list that fails, or lands late, holds up no series answer.
  private startCatalogByKind(sessionId: number, account: PlaylistEntry, workerReset: Promise<boolean>): void {
    this.loadingCatalog = true;
    const kinds: CatalogKinds = { movies: 'pending', series: 'pending' };
    this.catalogKinds = kinds;
    const seen = { ...this.catalogRefreshes };
    // A download already under way for the account tells of a list it landed at once.
    const landed: Record<'movies' | 'series', Promise<boolean>> =
      this.loadedFor === account.id && Date.now() < this.catalogExpiresAt
        ? { movies: Promise.resolve(true), series: Promise.resolve(true) }
        : SearchCatalogSources.loadEach(this, account, (signal, land) => this.fetchCatalog(account, signal, land));
    const settle = (kind: 'movies' | 'series', indexed: boolean): void => {
      if (sessionId !== this.workerSession || this.catalogKinds !== kinds) return;
      kinds[kind] = indexed ? 'ready' : 'lost';
      if (kinds.movies !== 'pending' && kinds.series !== 'pending') {
        this.loadingCatalog = false;
        // A list lost leaves the session to retry, while the other answers.
        if (kinds.movies === 'ready' && kinds.series === 'ready') this.indexSettled(sessionId, 'catalog');
        else this.indexLost(sessionId, this.active ? 'rejected' : 'closed', 'catalog');
      }
      if (this.active) this.host.catalogSettled();
      if (kinds.movies !== 'pending' && kinds.series !== 'pending') this.refreshedMeanwhile(account, seen);
    };
    for (const kind of ['movies', 'series'] as const) {
      landed[kind].then(async (ok) => {
        if (!ok || !await workerReset || sessionId !== this.workerSession || !this.active) return false;
        return this.indexCatalog(sessionId, kind === 'movies', kind === 'series');
      }).then(indexed => settle(kind, indexed), () => settle(kind, false));
    }
  }

  /** Whether the session's own catalog list of `kind` answers; null when it indexes its lists together. */
  catalogKindReady(kind: 'movies' | 'series'): boolean | null {
    return this.catalogKinds ? this.catalogKinds[kind] === 'ready' : null;
  }

  /** Whether the list of `kind` is still landing in a session that indexes its lists apart. */
  catalogKindPending(kind: 'movies' | 'series'): boolean {
    return this.catalogKinds?.[kind] === 'pending';
  }

  // The phone remote's session ties each catalog to the rules it was filtered by.
  private catalogRecord(record: SearchCacheRecord, kind: 'vod' | 'series', accountId: string): SearchCatalogRecord {
    const catalog: SearchCatalogRecord = { record, concealment: this.catalogRules(kind, accountId) };
    if (this.options.parental === 'protect') catalog.epoch = rulesEpoch();
    return catalog;
  }

  // The rules a request of the phone remote's session holds the worker to.
  private requestEpoch(): { rulesEpoch: string } | Record<string, never> {
    if (this.options.parental !== 'protect') return {};
    // The worker hears of the rules before any request made under them.
    this.announceRules();
    return { rulesEpoch: rulesEpoch() };
  }

  // A catalog list a query may rank: for a session indexing its lists apart,
  // each once it is in, whatever became of the channels.
  private catalogServes(kind: 'movies' | 'series'): boolean {
    const ready = this.catalogKindReady(kind);
    if (ready === null) return this.workerServes('catalog');
    return ready && this.active && this.heldByWorker() && this.workerHeld!.sessionId === this.workerSession;
  }

  private catalogRules(kind: 'vod' | 'series', accountId: string): SearchCatalogRecord['concealment'] {
    return this.options.parental === 'protect'
      ? ParentalControlService.catalogProtection(kind, accountId)
      : ParentalControlService.catalogConcealment(kind, accountId);
  }

  private catalogFailed(resource: 'movies' | 'series', error: unknown): void {
    if (!this.options.pageFallback) {
      const reason = error instanceof CatalogUnavailable ? error.reason
        : error instanceof WholeCatalogUnavailable ? 'whole_request_failed' : 'error';
      this.unavailable(resource, reason, error);
      return;
    }
    log.error(
      `${resource === 'movies' ? 'Movie' : 'Series'} search catalog load failed`,
      'event=xtream.search.load.failed',
      `resource=${resource}`,
      error,
    );
  }

  // A source the session holds no index of and, without a page fallback, never will.
  private unavailable(source: string, reason: string, error?: unknown): void {
    log.warn(
      'Search source unavailable in the worker',
      `event=${this.owner}.search.unavailable`,
      `source=${source}`,
      `reason=${reason}`,
      ...(error && !(error instanceof CatalogUnavailable) && !(error instanceof WholeCatalogUnavailable) ? [error] : []),
    );
  }

  private abortCatalogLoad(running = false): void {
    this.abortRecordFallback();
    SearchCatalogSources.abort(this, running);
    this.loadingCatalog = false;
  }

  // A stale catalog was served at once and has now been re-fetched: index the
  // new copy for an open Search, or leave it for the next open.
  private onCatalogRefreshed(key: string, changed = true): void {
    const account = this.account;
    if (!account) return;
    const kind = key === `${account.id}|vod_all` ? 'movies' : key === `${account.id}|series_all` ? 'series' : null;
    if (!kind) return;
    if (this.loadedFor !== account.id) {
      // A load still indexes the copy this replaced: it is indexed after it.
      if (changed) this.catalogRefreshes[kind]++;
      // Results kept from a catalog let go may show titles gone from this one.
      if (changed) this.droppedIndex = null;
      return;
    }
    if (!changed) {
      void getSearchCatalogExpiresAt(account.id).then(expiresAt => {
        if (this.account?.id === account.id && this.loadedFor === account.id) {
          this.catalogExpiresAt = expiresAt ?? 0;
        }
      }).catch((error: unknown) => {
        log.error('Search catalog refresh failed', 'event=search.worker.index.failed', 'scope=catalog', error);
      });
      return;
    }
    this.loadedFor = null;
    this.catalogExpiresAt = 0;
    this.abortCatalogLoad(true);
    if (!this.active) return;
    if (this.pendingSources) {
      // The copy it replaced is still being indexed, or other sources still
      // land: the settle indexes this one, in the same session.
      if (this.pendingSources.catalog) this.catalogRefreshes[kind]++;
      else this.refreshOnSettle = this.workerSession;
      return;
    }
    this.refreshCatalogIndex(account);
  }

  // A list refreshed while a load indexed the copy it replaced is indexed now,
  // or at the next open when the session still settles other sources.
  private refreshedMeanwhile(account: PlaylistEntry, seen: { movies: number; series: number }): void {
    const refreshes = this.catalogRefreshes;
    if (refreshes.movies === seen.movies && refreshes.series === seen.series) return;
    if (this.account?.id !== account.id) return;
    this.loadedFor = null;
    this.catalogExpiresAt = 0;
    // The load may still be finishing: its lists are the ones replaced.
    this.abortCatalogLoad(true);
    if (!this.active || this.workerIndexLost) return;
    if (!this.pendingSources) this.refreshCatalogIndex(account);
    // Programmes still land: the settle that ends them indexes the refresh.
    else this.refreshOnSettle = this.workerSession;
  }

  private refreshCatalogIndex(account: PlaylistEntry): void {
    const sessionId = this.workerSession;
    const seen = { ...this.catalogRefreshes };
    const refreshed = async (indexed: boolean, reason = 'rejected'): Promise<void> => {
      if (!this.active || sessionId !== this.workerSession || this.account?.id !== account.id) return;
      if (!indexed) this.indexLost(sessionId, reason, 'catalog');
      else if (this.workerIndexReady) this.markWorkerIndexReady(account);
      await this.host.catalogRefreshed();
    };
    void this.loadCatalog(account).then(async (sources) => {
      if (!this.active || sessionId !== this.workerSession || this.account?.id !== account.id) return;
      if (this.workerIndexLost) {
        // The rebuild re-reads the lists; a post of this copy could land after its own.
        await this.host.catalogRefreshed();
        return;
      }
      const movies = sources.movies && this.indexedVod !== this.allVod;
      const series = sources.series && this.indexedSeries !== this.allSeries;
      if (movies || series) await refreshed(await this.indexCatalog(sessionId, movies, series));
      if (this.active && sessionId === this.workerSession) this.refreshedMeanwhile(account, seen);
    }).catch(async (error: unknown) => {
      log.error('Search catalog refresh failed', 'event=search.worker.index.failed', 'scope=catalog', error);
      await refreshed(false, 'error');
    });
  }

  // null: a newer program index build took over and settles instead.
  private programIndexDone(sessionId: number, indexed: boolean | null): void {
    if (indexed) this.indexSettled(sessionId, 'programmes');
    else if (indexed === false) this.indexLost(sessionId, 'rejected', 'programmes');
  }

  // The sources are settled but the worker may hold a partial index: the
  // first query after the last pending source rebuilds it whole.
  private indexLost(sessionId: number, reason: string, ...sources: Array<keyof PendingIndex>): void {
    if (sessionId !== this.workerSession) return;
    // Leaving Search before a source landed is no failure: it is only noted.
    const report = reason === 'closed' ? log.info : log.warn;
    for (const source of sources) {
      report(
        'Search index incomplete; the next query rebuilds it',
        'event=search.index.lost',
        `session=${String(sessionId)}`,
        `source=${source}`,
        `reason=${reason}`,
      );
    }
    this.workerIndexLost = true;
    if (this.pendingSources) {
      this.lostSources = { ...this.lostSources };
      for (const source of sources) this.lostSources[source] = true;
    }
    this.indexSettled(sessionId, ...sources);
  }

  private logIndexReady(mode: string): void {
    const stats = this.indexStats;
    const now = Date.now();
    const fields = mode === 'reused'
      ? []
      : [
        `persisted=${String(stats.persisted)}`,
        `built=${String(stats.built)}`,
        `posted=${String(stats.posted)}`,
        `elapsedMs=${String(now - stats.startedAt)}`,
        `hintMs=${String(stats.hintAt ? now - stats.hintAt : 0)}`,
      ];
    log.info(
      'Search index ready',
      'event=search.index.ready',
      `session=${String(this.workerSession)}`,
      `mode=${mode}`,
      `channels=${String(PlaylistService.channels.length)}`,
      `programmes=${String(this.programCount())}`,
      `items=${String(this.allVod.length + this.allSeries.length)}`,
      ...fields,
      `catalog=${this.vodRecord || this.seriesRecord ? 'record' : 'list'}`,
    );
  }

  private indexMode(): string {
    const stats = this.indexStats;
    if (this.workerIndexLost) return 'lost';
    if (stats.posted) return 'fallback';
    if (stats.built) return 'cache';
    return 'persisted';
  }

  private indexSettled(sessionId: number, ...sources: Array<keyof PendingIndex>): void {
    const pending = this.pendingSources;
    if (!pending || sessionId !== this.workerSession) return;
    const wasPartial = this.partialIndex();
    for (const source of sources) pending[source] = false;
    if (pending.channels) return;
    if (pending.programmes || pending.catalog) {
      // Channels answer at once; programs and the catalog join as they land.
      if (this.active) {
        this.indexChanges++;
        this.host.indexChanged(wasPartial, false);
      }
      return;
    }
    this.pendingSources = null;
    this.logIndexReady(this.indexMode());
    if (!this.workerIndexLost) this.markWorkerIndexReady(this.account);
    if (!this.active) return;
    this.indexChanges++;
    this.host.indexChanged(wasPartial, true);
    const account = this.account;
    if (this.refreshOnSettle === sessionId && account && !this.workerIndexLost) {
      this.refreshOnSettle = null;
      this.refreshCatalogIndex(account);
    }
  }

  // The playlist is still loading, or its full list is being indexed and
  // searched again: channel results may still change.
  channelsArriving(): boolean {
    return this.channelLoad
      || this.repostingChannels
      || this.completion !== null;
  }

  private async buildProgramIndex(force: boolean, sessionId: number): Promise<boolean | null> {
    const matched = await this.matchProgrammesInWorker(sessionId);
    if (matched !== 'fallback') return matched;
    if (!this.options.pageFallback) {
      this.unavailable('programmes', this.workerChannelsCached ? 'unmatched' : 'channels_uncached');
      return false;
    }
    if (!force
        && !this.workerPrograms
        && this.indexedChannels === PlaylistService.channels
        && this.indexedGuideRevision === EpgService.guideRevision) {
      return this.indexProgrammes(sessionId);
    }
    if (!await this.collectProgramIndex()) return null;
    return this.indexProgrammes(sessionId);
  }

  // The worker matches the cached channels to the guide and indexes their
  // programmes, so the page walks no channel. 'fallback': the page builds
  // the program index itself.
  private async matchProgrammesInWorker(sessionId: number): Promise<boolean | null | 'fallback'> {
    const channels = PlaylistService.channels;
    let verdict = this.pageProgrammesFor;
    if (verdict && (verdict.channels !== channels || verdict.guideRevision !== EpgService.guideRevision)) {
      // Its channel list or guide is gone; don't keep the old list alive.
      this.pageProgrammesFor = verdict = null;
    }
    if (verdict || !this.workerChannelsCached || this.workerChannels !== channels || sessionId !== this.workerSession) {
      return 'fallback';
    }
    const sources = EpgService.searchGuideSources();
    if (!sources) return 'fallback';
    const generation = ++this.programIndexGeneration;
    const guideRevision = EpgService.guideRevision;
    const guideKey = guideView();
    const samples = sampleIndices(channels.length).map((index): [number, string, number] => {
      const [key, count] = EpgService.searchMatchSample(channels[index]);
      return [index, key, count];
    });
    if (!this.active) return null;
    let response;
    try {
      response = await runAppWorkerTask('search.index', {
        owner: this.owner,
        sessionId,
        guideProgrammes: { sources, mappings: channelMappings(), samples, shifts: channelShifts() },
      });
    } catch {
      return 'fallback';
    }
    this.persist(sessionId, response.persist);
    if (!this.active || generation !== this.programIndexGeneration) return null;
    if (!response.accepted || sessionId !== this.workerSession) return false;
    if (response.loaded) {
      this.indexStats.persisted += response.loaded.persisted;
      this.indexStats.built += response.loaded.built;
    }
    const runs = response.programmeRuns;
    if (!runs && response.programmesMatched) {
      // Matched in the worker, which answers this session's programme
      // queries itself and names none of its runs.
      this.workerPrograms = null;
      this.programIndex = [];
      this.pageGuideLists = null;
      this.programRuns = new ProgrammeRuns();
      this.indexedChannels = channels;
      this.indexedGuideRevision = guideRevision;
      this.indexedGuideKey = guideKey;
      return true;
    }
    if (!runs) {
      const reason = response.unresolved?.find(entry => entry.source === 'programmes')?.reason ?? 'no_runs';
      log.info(
        'Search guide matching unavailable in the worker; matching on the page',
        'event=search.worker.cache.fallback',
        `session=${String(sessionId)}`,
        'source=programmes',
        `reason=${reason}`,
      );
      return 'fallback';
    }
    this.workerPrograms = workerPrograms(channels, guideRevision, runs);
    this.programIndex = [];
    this.pageGuideLists = null;
    this.programRuns = new ProgrammeRuns();
    this.indexedChannels = channels;
    this.indexedGuideRevision = guideRevision;
    this.indexedGuideKey = guideKey;
    return true;
  }

  // Builds the page's own program index; false when a newer build took over.
  // A caller asking for the same lists joins the build still running, so two
  // retrying callers never keep replacing each other's build.
  private collectProgramIndex(): Promise<boolean> {
    const channels = PlaylistService.channels;
    const guideRevision = EpgService.guideRevision;
    const running = this.programBuild;
    if (running && running.generation === this.programIndexGeneration
      && running.channels === channels && running.guideRevision === guideRevision) {
      return running.done;
    }
    const generation = ++this.programIndexGeneration;
    const build = { generation, channels, guideRevision, done: this.buildPageProgramIndex(generation) };
    this.programBuild = build;
    const finished = (): void => {
      if (this.programBuild === build) this.programBuild = null;
    };
    build.done.then(finished, finished);
    return build.done;
  }

  private async buildPageProgramIndex(generation: number): Promise<boolean> {
    const channels = PlaylistService.channels;
    const guideRevision = EpgService.guideRevision;
    const guideKey = guideView();
    const programs: ProgramResult[] = [];
    const runs = new ProgrammeRuns();
    let channelIndex = 0;
    let channelPrograms: Programme[] = [];
    let programmeIndex = 0;
    // Playlist channels sharing a guide channel share one shifted copy of it.
    const byGuideId = new Map<string, Programme[]>();
    const byList = new WeakMap<readonly Programme[], PageGuideList>();
    const shouldContinue = (): boolean =>
      this.active && generation === this.programIndexGeneration;
    // Before the first guide is published there is nothing to match, even on a large playlist.
    const collected = !EpgService.loaded || await runInFrameSlices(() => {
      if (programmeIndex < channelPrograms.length) {
        programs.push({
          channel: channels[channelIndex - 1],
          channelIndex: channelIndex - 1,
          programme: channelPrograms[programmeIndex++],
        });
        return false;
      }
      if (channelIndex >= channels.length) return true;
      const channel = channels[channelIndex++];
      const epgId = EpgService.findChannelId(channel);
      channelPrograms = [];
      if (epgId) {
        let listed = byGuideId.get(epgId);
        if (!listed) {
          const raw = EpgService.getUnshiftedProgrammes(epgId);
          byGuideId.set(epgId, listed = EpgService.scanProgrammes(epgId) ?? []);
          if (raw) byList.set(raw.programmes, { offsetMs: raw.offsetMs, programmes: listed });
        }
        channelPrograms = listed;
      }
      programmeIndex = 0;
      if (epgId && channelPrograms.length) {
        runs.add(
          channelIndex - 1,
          EpgService.programmeCacheOrigin(epgId),
          channelPrograms.length,
          EpgService.programmeShiftMinutes(epgId),
        );
      }
      return false;
    }, this.options.pageFallback ? { shouldContinue } : { shouldContinue, maxWaitMs: FRAME_WAIT_MS });
    if (!collected) return false;

    this.programIndex = programs;
    this.pageGuideLists = byList;
    this.programRuns = runs;
    this.workerPrograms = null;
    this.indexedChannels = channels;
    this.indexedGuideRevision = guideRevision;
    this.indexedGuideKey = guideKey;
    return true;
  }

  // A guide channel's programmes as the page's program index holds them,
  // while the guide still lists the same programmes for it at the same offset.
  private pageGuideList(guideId: string): Programme[] | null {
    const raw = this.pageGuideLists ? EpgService.getUnshiftedProgrammes(guideId) : null;
    const held = raw ? this.pageGuideLists?.get(raw.programmes) : undefined;
    return held && held.offsetMs === raw?.offsetMs ? held.programmes : null;
  }

  // The page ranks or posts programmes itself only on a fallback path.
  // False when Search closed or a newer build took over meanwhile.
  async ensureProgramIndex(): Promise<boolean> {
    const current = !this.workerPrograms
      && this.indexedChannels === PlaylistService.channels
      && this.indexedGuideRevision === EpgService.guideRevision;
    return current || this.collectProgramIndex();
  }

  private programCount(): number {
    return this.workerPrograms ? this.workerPrograms.total : this.programIndex.length;
  }

  private programsAt(indices: number[]): ProgramResult[] {
    const runs = this.workerPrograms;
    if (!runs) return itemsAt(this.programIndex, indices);
    // A newer guide is being matched; its refresh reruns the query.
    if (runs.guideRevision !== EpgService.guideRevision) return [];
    const results: ProgramResult[] = [];
    for (const index of indices) {
      const result = workerProgramAt(runs, index);
      if (result) results.push(result);
    }
    const missed = indices.length - results.length;
    if (missed && !this.options.pageFallback) {
      // The next open matches the guide again in the worker.
      this.invalidateWorkerIndex();
      return results;
    }
    const verdict = this.pageProgrammesFor;
    if (missed && !(verdict && verdict.channels === runs.channels && verdict.guideRevision === runs.guideRevision)) {
      // The worker read a guide that differs from the one shown; the page
      // matches these programmes itself, and a reopen must not reuse them (#1).
      this.pageProgrammesFor = { channels: runs.channels, guideRevision: runs.guideRevision };
      // A reopen must not reuse these programmes; this session keeps its index.
      this.workerIndexedGuideRevision = null;
      log.warn(
        'Search programme results did not match the guide; rebuilding them on the page',
        'event=search.programmes.stale',
        `session=${String(this.workerSession)}`,
        `missed=${String(missed)}`,
      );
      void this.refreshPrograms();
    }
    return results;
  }

  private indexProgrammes(sessionId: number): Promise<boolean> {
    const programs = this.programIndex;
    const postProgrammes = (): Promise<boolean> => this.postSource(
      sessionId,
      'programmes',
      programs.length,
      index => programDocument(programs[index]),
    );
    // Cached programme documents join the worker's channel documents, so
    // they must come from the very channel list the program index walked.
    const cachedProgrammes = this.workerChannels === this.indexedChannels
      && sessionId === this.workerSession
      ? this.programRuns.request(
        sampleDocuments(programs.length, index => programDocument(programs[index])),
      )
      : null;
    return cachedProgrammes
      ? this.indexWorkerFromCache({ owner: this.owner, sessionId, cachedProgrammes }, postProgrammes)
      : postProgrammes();
  }

  private async indexCatalog(sessionId: number, movies: boolean, series: boolean): Promise<boolean> {
    const vod = this.allVod;
    const allSeries = this.allSeries;
    // A newer refresh may have replaced a list; its own index adopts that one.
    const adopt = (sources: SearchIndexSource[]): void => {
      if (sessionId !== this.workerSession) return;
      if (sources.indexOf('movies') >= 0 && vod === this.allVod) this.indexedVod = vod;
      if (sources.indexOf('series') >= 0 && allSeries === this.allSeries) this.indexedSeries = allSeries;
    };
    const post = async (sources: SearchIndexSource[]): Promise<boolean> => {
      for (const source of sources) {
        let items: Array<{ name: string }> = source === 'movies' ? vod : allSeries;
        // A newer refresh replaced this list and posts its own; an older post
        // landing after it would leave the worker on the older list.
        if (items !== (source === 'movies' ? this.allVod : this.allSeries)) continue;
        if (isRecordList(items)) {
          const group = source === 'movies' ? 'movies' : 'series';
          const list = await this.leaveRecordMode(sessionId, group);
          if (list === 'replaced') continue;
          if (list === 'synced') {
            const record = group === 'movies' ? this.vodRecord : this.seriesRecord;
            if (!record) return false;
            const retry: SearchIndexRequest = group === 'movies'
              ? { owner: this.owner, sessionId, catalogMovies: record }
              : { owner: this.owner, sessionId, catalogSeries: record };
            if (!await this.indexWorkerFromCache(retry, post, adopt)) return false;
            continue;
          }
          if (!list) return false;
          items = list;
        }
        const names = items;
        const result = this.postSource(sessionId, source, names.length, index => names[index].name);
        const own = this.sourcePosts[source];
        if (!await result) return false;
        // A newer post replaced this one and shares its outcome, not its list.
        if (this.sourcePosts[source] === own && sessionId === this.workerSession) {
          if (source === 'movies') this.indexedVod = names as VodItem[];
          else this.indexedSeries = names as SeriesItem[];
        }
      }
      return true;
    };
    const request: SearchIndexRequest = { owner: this.owner, sessionId };
    const posted: SearchIndexSource[] = [];
    if (movies && this.vodRecord) request.catalogMovies = this.vodRecord;
    else if (movies && this.vodCache) request.cachedMovies = this.vodCache;
    else if (movies) posted.push('movies');
    if (series && this.seriesRecord) request.catalogSeries = this.seriesRecord;
    else if (series && this.seriesCache) request.cachedSeries = this.seriesCache;
    else if (series) posted.push('series');
    if (!request.cachedMovies && !request.cachedSeries
      && !request.catalogMovies && !request.catalogSeries) return post(posted);
    const cached = await this.indexWorkerFromCache(request, post, adopt);
    return cached && post(posted);
  }

  // The worker could not read the catalog record. Syncing it again once lets
  // the worker read or fetch it; failing that, the list loads here and its
  // names are posted. 'replaced': a newer load took over the source.
  private leaveRecordMode(sessionId: number, source: 'movies' | 'series'): Promise<RecordFallback> {
    const running = this.fallbacks[source];
    if (running && running.sessionId === sessionId) return running.result;
    const result = this.fallBack(sessionId, source);
    const entry = { sessionId, result };
    this.fallbacks[source] = entry;
    const done = (): void => { if (this.fallbacks[source] === entry) delete this.fallbacks[source]; };
    result.then(done, done);
    return result;
  }

  private async fallBack(sessionId: number, source: 'movies' | 'series'): Promise<RecordFallback> {
    const account = this.account;
    if (!account || !this.active) return null;
    const standIn = source === 'movies' ? this.allVod : this.allSeries;
    const current = (): boolean => sessionId === this.workerSession
      && (source === 'movies' ? this.allVod : this.allSeries) === standIn;
    const concealing = ParentalControlService.concealing;
    if (!this.recordFallback) this.recordFallback = new AbortController();
    const signal = this.recordFallback.signal;
    try {
      if (this.resynced[source] !== sessionId) {
        this.resynced[source] = sessionId;
        // A list the worker kept without a cache write may be gone from it:
        // the sync downloads it again rather than offer the same reference.
        SearchCatalogSources.forgetHeld(source, account);
        const record = await SearchCatalogSources.sync(
          source, account, signal, this.options.pageFallback ? this.awaitCatalogGate : null,
        );
        if (!current()) return 'replaced';
        const failed = source === 'movies' ? this.vodRecord : this.seriesRecord;
        // The same reference would only fail the same way again.
        if (record && !(failed && sameCacheRef(failed.record, record))) {
          const kind = source === 'movies' ? 'vod' : 'series';
          const catalog = this.catalogRecord(record, kind, account.id);
          if (source === 'movies') this.vodRecord = catalog;
          else this.seriesRecord = catalog;
          return 'synced';
        }
      }
      if (!this.options.pageFallback) {
        this.unavailable(source, 'record_unreadable');
        return null;
      }
      // A list landing on this thread waits for the channels and programs.
      await this.awaitCatalogGate();
      if (!current()) return 'replaced';
      if (source === 'movies') {
        const data = await SearchCatalogSources.loadMovies(account, signal);
        if (!current()) return 'replaced';
        // A list served once Search closed is not kept on this thread.
        if (signal.aborted && !this.active) return null;
        this.allVod = selectCatalogItems(data, concealing, isVodConcealed).items;
        if (SearchCatalogSources.partial(data)) this.partialHeld.add(this.allVod);
        this.vodRecord = null;
        return this.allVod;
      }
      const data = await SearchCatalogSources.loadSeries(account, signal);
      if (!current()) return 'replaced';
      if (signal.aborted && !this.active) return null;
      this.allSeries = selectCatalogItems(data, concealing, isSeriesConcealed).items;
      if (SearchCatalogSources.partial(data)) this.partialHeld.add(this.allSeries);
      this.seriesRecord = null;
      return this.allSeries;
    } catch (error) {
      if (signal.aborted) return null;
      log.error('Search catalog load failed', 'event=xtream.search.load.failed', `resource=${source}`, error);
      return null;
    }
  }

  // Stores the indexes the worker built for this session while it stays open:
  // a late reply, as during playback, keeps no worker to store them.
  private persist(sessionId: number, candidates: SearchIndexCandidate[] | undefined): void {
    const wanted = (): boolean => this.active && sessionId === this.workerSession;
    void persistSearchIndexes(candidates, wanted);
  }

  private async indexWorker(request: SearchIndexRequest): Promise<boolean> {
    // A closed session posts nothing more: that would keep or start a worker
    // nothing holds.
    if (!this.active) return false;
    const pending = runAppWorkerTask('search.index', request);
    // Record the worker that took the reset, not whichever one runs when the index is marked ready.
    const generation = appWorkerGeneration();
    // Held from the send: a session left before the reply still gets released.
    if (request.reset) this.workerHeld = { sessionId: request.sessionId, generation };
    const response = await pending;
    const accepted = response.accepted && request.sessionId === this.workerSession;
    if (accepted && request.reset) {
      this.workerResetGeneration = generation;
      this.indexedVod = [];
      this.indexedSeries = [];
    }
    return accepted;
  }

  // The worker reads the documents from IndexedDB; whatever it could not
  // read or verify is posted as plain arrays instead.
  private async indexWorkerFromCache(
    request: SearchIndexRequest,
    post: (sources: SearchIndexSource[]) => Promise<boolean>,
    loaded?: (sources: SearchIndexSource[]) => void,
  ): Promise<boolean> {
    if (!this.active) return false;
    const response = await runAppWorkerTask('search.index', request);
    this.persist(request.sessionId, response.persist);
    if (!response.accepted || request.sessionId !== this.workerSession) return false;
    if (loaded) {
      const unresolved = (response.unresolved ?? []).map(entry => entry.source);
      const sources: SearchIndexSource[] = [];
      if ((request.cachedMovies || request.catalogMovies) && unresolved.indexOf('movies') < 0) sources.push('movies');
      if ((request.cachedSeries || request.catalogSeries) && unresolved.indexOf('series') < 0) sources.push('series');
      loaded(sources);
    }
    if (response.loaded) {
      this.indexStats.persisted += response.loaded.persisted;
      this.indexStats.built += response.loaded.built;
    }
    const unresolved = response.unresolved;
    if (!unresolved?.length) return true;
    for (const entry of unresolved) {
      if (entry.reason === 'record_missing' || entry.reason === 'record_invalid') {
        const catalog = entry.source === 'movies' ? request.catalogMovies : request.catalogSeries;
        if (catalog && (entry.source === 'movies' || entry.source === 'series')) {
          // Cleanup queues behind cache writes; the documents need not wait for it.
          const { key, timestamp } = catalog.record;
          void discardBrokenCatalog(key, timestamp).catch((error: unknown) => {
            log.warn(
              'Broken catalog cleanup failed',
              'event=search.worker.cache.discard.failed',
              `source=${entry.source}`,
              error,
            );
          });
        }
      }
      log.info(
        'Search index cache unavailable; posting documents',
        'event=search.worker.cache.fallback',
        `session=${String(request.sessionId)}`,
        `source=${entry.source}`,
        `reason=${entry.reason}`,
      );
    }
    return post(unresolved.map(entry => entry.source));
  }

  // The worker stages one sequence per source, so posts of a source take
  // turns; one replaced by a newer post ends early and shares its outcome.
  private postSource(
    sessionId: number,
    source: SearchIndexSource,
    total: number,
    documentAt: (index: number) => string[] | string,
  ): Promise<boolean> {
    const previous = this.sourcePosts[source];
    if (total && this.pendingSources && sessionId === this.workerSession) this.indexStats.posted++;
    let sent = (): void => undefined;
    const post: SourcePost = {
      id: ++this.sourcePostId,
      sent: new Promise<void>(resolve => { sent = resolve; }),
      result: Promise.resolve(false),
    };
    this.sourcePosts[source] = post;
    post.result = (async (): Promise<boolean> => {
      let posts: Promise<boolean>[] | null;
      try {
        if (previous) await previous.sent;
        posts = await this.postChunks(post.id, sessionId, source, total, documentAt);
      } finally {
        sent();
      }
      if (!posts) return this.sourcePosts[source]!.result;
      const accepted = await Promise.all(posts);
      return accepted.length > 0 && accepted.every(Boolean) && sessionId === this.workerSession;
    })();
    return post.result;
  }

  // Post a source in slices, one per frame, so no single message clones
  // enough text to stall an animation. null: a newer post replaced this one.
  private async postChunks(
    id: number,
    sessionId: number,
    source: SearchIndexSource,
    total: number,
    documentAt: (index: number) => string[] | string,
  ): Promise<Promise<boolean>[] | null> {
    const size = CONFIG.SEARCH.INDEX_CHUNK_SIZE;
    const posts: Promise<boolean>[] = [];
    let start = 0;
    do {
      if (start > 0) await (this.options.pageFallback ? nextFrame() : nextFrameOrTimeout());
      if (this.sourcePosts[source]?.id !== id) {
        void Promise.all(posts).catch(() => undefined);
        return null;
      }
      if (sessionId !== this.workerSession) break;
      if (!this.active) {
        // The source stays unposted: its post fails rather than call it whole.
        posts.push(Promise.resolve(false));
        break;
      }
      const end = Math.min(total, start + size);
      const chunk: SearchIndexChunk = source === 'channels' ? { source, start, total, post: id } : { source, start, total };
      if (source === 'movies' || source === 'series') {
        const names: string[] = [];
        for (let index = start; index < end; index++) names.push(documentAt(index) as string);
        chunk.names = names;
      } else {
        const documents: string[][] = [];
        for (let index = start; index < end; index++) documents.push(documentAt(index) as string[]);
        chunk.documents = documents;
      }
      posts.push(this.indexWorker({ owner: this.owner, sessionId, chunk }));
      start = end;
    } while (start < total);
    return posts;
  }

  // The phone remote's session works while the TV may draw no frames, as
  // behind a playing video, so it waits for one only briefly.
  private onFrame(run: () => void): void {
    if (this.options.pageFallback) requestAnimationFrame(run);
    else onFrameOrTimeout(run, FRAME_WAIT_MS);
  }

  // The page's lists prepared for ranking; one set serves several queries.
  private localIndexes(): LocalIndexes {
    return {
      programs: prepareSearchItems(this.programIndex, programDocument),
      movies: prepareNameSearchItems(this.allVod),
      series: prepareNameSearchItems(this.allSeries),
    };
  }

  queryLocally(
    query: string,
    indexes: LocalIndexes = this.localIndexes(),
    strict = false,
  ): SearchQueryResponse {
    const { RESULTS, FUZZY_FILL } = CONFIG.SEARCH;
    const alternatives = this.host.expansion.alternativesFor(query);
    const settled = this.host.expansion.settledOn(query);
    const expanded = new Set<string>();
    const channelQueries = expandedQueries(
      query, alternatives, settled ? script => PlaylistService.localSearchHasScript(script) : null,
    );
    const channels = rankExpanded(
      channelQueries,
      RESULTS,
      q => PlaylistService.searchLocalRanked(
        q, RESULTS, undefined, FUZZY_FILL, settled, strict, settled || q !== channelQueries[0],
      ).items,
      expanded,
    );
    const programs = indexes.programs;
    const programmeQueries = expandedQueries(
      query, alternatives, settled ? script => preparedHaveScript(programs, script) : null,
    );
    const programmes = rankExpanded(
      programmeQueries,
      RESULTS,
      q => rankPreparedTopK(
        programs, q, RESULTS, FUZZY_FILL, settled, strict, settled || q !== programmeQueries[0],
      ).items,
      expanded,
    );
    const names = <T extends { name: string }>(index: PreparedNameSearchIndex<T>): T[] => {
      if (!this.account) return [];
      const nameQueries = expandedQueries(
        query, alternatives, settled ? script => namesHaveScript(index, script) : null,
      );
      return rankExpanded(
        nameQueries,
        RESULTS,
        q => rankPreparedNamesTopK(index, q, RESULTS, strict, settled || q !== nameQueries[0]).items,
        expanded,
      );
    };
    const response: SearchQueryResponse = {
      channels: { indices: channels.map(channel => PlaylistService.indexOf(channel)) },
      programmes: { indices: indicesOf(this.programIndex, programmes) },
      movies: { indices: indicesOf(this.allVod, names(indexes.movies)) },
      series: { indices: indicesOf(this.allSeries, names(indexes.series)) },
    };
    if (expanded.size) {
      response.expanded = [];
      expanded.forEach(term => response.expanded?.push(term));
    }
    if (!settled && (hasMultilingualSynonyms(query)
        || transliterates(query, script => PlaylistService.localSearchHasScript(script))
        || transliterates(query, script => preparedHaveScript(programs, script)))) {
      response.moreWhenSettled = true;
    }
    return response;
  }

  private queryRequest(request: SearchQueryRequest): SearchQueryRequest {
    // Every worker numbers its epochs from the start, so another worker's
    // epoch could match the kept one by chance.
    if (appWorkerGeneration() !== this.deliveredWorker) this.delivered = deliveredItems(-1);
    const alternatives = this.host.expansion.alternativesFor(request.query);
    if (alternatives) request.alternatives = alternatives;
    if (this.host.expansion.settledOn(request.query)) request.settled = true;
    const kept = this.delivered;
    const cap = CONFIG.SEARCH.DELIVERED_KEEP;
    // -1 past the cap: the worker starts a new epoch, so the page drops the
    // items that earlier queries left behind.
    request.delivered = {
      epoch: kept.epoch,
      movies: kept.movies.size > cap ? -1 : kept.movies.size,
      series: kept.series.size > cap ? -1 : kept.series.size,
    };
    return request;
  }

  // Every answer's record items are kept, even one a newer query superseded:
  // the worker counts them as sent.
  keepDelivered(response: SearchQueryResponse | null, worker: number | null): void {
    const items = response?.items;
    if (!items) return;
    this.deliveredWorker = worker;
    if (items.epoch !== this.delivered.epoch) this.delivered = deliveredItems(items.epoch);
    const kept = this.delivered;
    for (const [index, item] of items.movies) kept.movies.set(index, item);
    for (const [index, item] of items.series) kept.series.set(index, item);
  }

  indexedLists(): unknown[] {
    return [PlaylistService.channels, this.workerPrograms ?? this.programIndex, this.indexedVod, this.indexedSeries];
  }

  async recoverWorkerQuery(
    sessionId: number,
    query: string,
    reason: string,
  ): Promise<SearchQueryResponse | null> {
    const startedAt = Date.now();
    try {
      let recovery = this.recovery;
      const owner = !recovery || recovery.sessionId !== sessionId;
      if (!recovery || owner) {
        const rebuilt = this.rebuildWorkerIndex(sessionId);
        const current = { sessionId, done: rebuilt };
        const clear = (): void => {
          if (this.recovery === current) this.recovery = null;
        };
        // Recorded before any query waiting on the rebuild resumes.
        const failed = (): void => this.recoveryFailed(sessionId);
        rebuilt.then(done => { if (!done) failed(); }, failed);
        current.done.then(clear, clear);
        this.recovery = current;
        recovery = current;
      }
      if (!await recovery.done || !this.active) return null;
      const pending = runAppWorkerTask('search.query', this.queryRequest({
        owner: this.owner,
        sessionId,
        query,
        limit: CONFIG.SEARCH.RESULTS,
        includeCatalog: !!this.account,
      }));
      const worker = appWorkerGeneration();
      const response = await pending;
      this.keepDelivered(response, worker);
      if (response && owner) {
        log.info(
          'Search worker recovery completed',
          'event=search.worker.recovery.completed',
          'scope=unified',
          `session=${String(sessionId)}`,
          `reason=${reason}`,
          `elapsedMs=${String(Date.now() - startedAt)}`,
        );
      }
      return response;
    } catch (error) {
      const retry = this.recoveryRetry;
      if (retry?.sessionId === sessionId) {
        if (retry.logged) return null;
        retry.logged = true;
      }
      log.error(
        'Search worker recovery failed',
        'event=search.worker.recovery.failed',
        'scope=unified',
        `session=${String(sessionId)}`,
        `reason=${reason}`,
        error,
      );
      return null;
    }
  }

  recoveryRetryPending(sessionId: number): boolean {
    const retry = this.recoveryRetry;
    // A new worker replaced the one the rebuild failed on, so it may succeed now.
    return !!retry
      && retry.sessionId === sessionId
      && retry.generation === appWorkerGeneration()
      && performance.now() < retry.at;
  }

  private recoveryFailed(sessionId: number): void {
    if (sessionId !== this.workerSession) return;
    const retry = this.recoveryRetry;
    this.recoveryRetry = {
      sessionId,
      at: performance.now() + CONFIG.SEARCH.INDEX_RETRY_DELAY_MS,
      generation: appWorkerGeneration(),
      logged: retry?.sessionId === sessionId && retry.logged,
    };
    // The rebuild settles the programmes it superseded only when it
    // succeeds; the lost index answers from the page instead.
    if (this.pendingSources?.programmes) this.indexSettled(sessionId, 'programmes');
  }

  private async rebuildWorkerIndex(sessionId: number): Promise<boolean> {
    // Its reset would wipe the newer session's index.
    if (sessionId !== this.workerSession) return false;
    // Partial until every source below is in: no refresh may mark it ready
    // or a reopen reuse it, and queries wait for this rebuild.
    this.invalidateWorkerIndex();
    this.workerIndexLost = true;
    this.lostSources = null;
    this.workerChannelsCached = false;
    if (!await this.indexWorker({ owner: this.owner, sessionId, reset: true })) return false;
    // Any list may be replaced meanwhile, and a newer post of a source may
    // carry an older list: post until the worker holds the current lists,
    // each from this rebuild's own post.
    // A guide refresh may restart the build; only a close or a new session ends it.
    let built = await this.ensureProgramIndex();
    while (!built && this.active && sessionId === this.workerSession) built = await this.ensureProgramIndex();
    if (!built || sessionId !== this.workerSession) return false;
    const posted: Partial<Record<SearchIndexSource, { list: unknown[]; post?: SourcePost }>> = {};
    let channels: Channel[];
    let channelsComplete = false;
    let changed: boolean;
    do {
      changed = false;
      const current = PlaylistService.channels;
      const programs = this.programIndex;
      const movies = this.allVod;
      const series = this.allSeries;
      channels = current;
      channelsComplete = PlaylistService.complete;
      const sources: Array<[SearchIndexSource, unknown[], (index: number) => string[] | string]> = [
        ['channels', current, index => channelDocument(current[index])],
        ['programmes', programs, index => programDocument(programs[index])],
        ['movies', movies, index => movies[index].name],
        ['series', series, index => series[index].name],
      ];
      for (const [source, list, documentAt] of sources) {
        const last = posted[source];
        if (last && last.list === list && last.post === this.sourcePosts[source]) continue;
        changed = true;
        if (isRecordList(list)) {
          // The worker reads the record again, or a fallback posts the loaded
          // list; either way the list it adopted is what it now holds.
          if (!await this.indexCatalog(sessionId, source === 'movies', source === 'series')
            || sessionId !== this.workerSession) return false;
          posted[source] = {
            list: source === 'movies' ? this.indexedVod : this.indexedSeries,
            post: this.sourcePosts[source],
          };
          continue;
        }
        const result = this.postSource(sessionId, source, list.length, documentAt);
        const post = this.sourcePosts[source];
        if (!await result || sessionId !== this.workerSession) return false;
        posted[source] = { list, post };
        if (this.sourcePosts[source] !== post) continue;
        if (source === 'movies') this.indexedVod = movies;
        if (source === 'series') this.indexedSeries = series;
      }
    } while (changed);
    // A post lost meanwhile left its source changed, so the loop reposted it.
    this.workerIndexLost = false;
    this.recoveryRetry = null;
    this.workerChannels = channels;
    this.workerChannelsPost = posted.channels?.post?.id ?? null;
    this.workerChannelsComplete = channelsComplete;
    this.markWorkerIndexReady(this.account);
    // A worker match it superseded never settles the programmes itself.
    if (this.pendingSources?.programmes) this.indexSettled(sessionId, 'programmes');
    return true;
  }

  private resultsOf(response: SearchQueryResponse, vod: VodItem[], series: SeriesItem[]): ResultLists {
    // An answer from another epoch indexes items this page no longer keeps.
    const kept = response.items?.epoch === this.delivered.epoch ? this.delivered : null;
    return {
      channels: itemsAt(PlaylistService.channels, response.channels.indices),
      programs: this.programsAt(response.programmes.indices),
      movies: isRecordList(vod)
        ? (kept ? keptAt(kept.movies, response.movies.indices) : [])
        : itemsAt(vod, response.movies.indices),
      series: isRecordList(series)
        ? (kept ? keptAt(kept.series, response.series.indices) : [])
        : itemsAt(series, response.series.indices),
    };
  }

  // Results shown before leaving still answer on `account`: the index is
  // reusable, or only the page's catalog was let go since.
  canResumeOver(account: PlaylistEntry | null): boolean {
    if (this.canReuseWorkerIndex(account)) return true;
    const dropped = this.droppedIndex;
    return !!dropped
      && dropped.channels === PlaylistService.channels
      && PlaylistService.complete
      && dropped.guideRevision === EpgService.guideRevision
      && dropped.guideKey === guideView()
      && dropped.accountId === (account?.id ?? null);
  }

  canReuseWorkerIndex(account: PlaylistEntry | null): boolean {
    return this.workerIndexReady
      && !this.workerIndexLost
      && this.workerIndexedChannels === PlaylistService.channels
      && this.workerIndexedChannelsComplete
      && PlaylistService.complete
      && this.workerIndexedGuideRevision === EpgService.guideRevision
      && this.workerIndexedGuideKey === guideView()
      && this.workerIndexedAccountId === (account?.id ?? null)
      && (!account
        || (this.loadedFor === account.id
          && this.workerIndexedVod === this.allVod
          && this.workerIndexedSeries === this.allSeries));
  }

  private markWorkerIndexReady(account: PlaylistEntry | null): void {
    this.workerIndexReady = true;
    // What the worker holds: the channels posted and the guide data the
    // posted program index was built from, which can trail the services'.
    this.workerIndexedChannels = this.workerChannels;
    this.workerIndexedChannelsComplete = this.workerChannelsComplete;
    this.workerIndexedGuideRevision = this.indexedChannels === this.workerChannels
      ? this.indexedGuideRevision
      : null;
    this.workerIndexedGuideKey = this.indexedChannels === this.workerChannels ? this.indexedGuideKey : null;
    this.workerIndexedAccountId = account?.id ?? null;
    this.workerIndexedGeneration = this.workerResetGeneration;
    // What the worker holds, which trails allVod/allSeries while a refresh posts.
    this.workerIndexedVod = this.indexedVod;
    this.workerIndexedSeries = this.indexedSeries;
    log.info(
      'Search worker index ready',
      'event=search.worker.index.ready',
      'scope=unified',
      `session=${String(this.workerSession)}`,
      `channels=${String(PlaylistService.channels.length)}`,
      `programmes=${String(this.programCount())}`,
      `movies=${String(this.allVod.length)}`,
      `series=${String(this.allSeries.length)}`,
    );
  }

  // The worker drops a session this engine left for good, so the catalog
  // records only it ranked can go. A worker since replaced holds nothing.
  private releaseWorkerSession(): void {
    const held = this.workerHeld;
    this.workerHeld = null;
    if (!held || held.generation === null || held.generation !== appWorkerGeneration()) return;
    void runAppWorkerTask('search.release', { owner: this.owner, sessionId: held.sessionId })
      .catch(() => undefined);
  }

  private invalidateWorkerIndex(): void {
    const wasReady = this.workerIndexReady;
    this.workerIndexReady = false;
    this.workerIndexedChannels = null;
    this.workerIndexedChannelsComplete = false;
    this.workerIndexedGuideRevision = null;
    this.workerIndexedAccountId = null;
    this.workerIndexedGeneration = null;
    this.workerIndexedVod = null;
    this.workerIndexedSeries = null;
    if (wasReady) {
      log.debug(
        'Search worker index invalidated',
        'event=search.worker.index.released',
        'scope=unified',
        `session=${String(this.workerSession)}`,
      );
    }
  }

  // The channel list the worker's indices point into, while it is the one shown.
  private workerList(): Channel[] | null {
    const channels = this.workerChannels;
    return channels && channels === PlaylistService.channels ? channels : null;
  }

  // The worker answers this session from its own index of `source`, which
  // every source has reached; a source that settled without an index doesn't.
  private workerServes(source: keyof PendingIndex): boolean {
    if (!this.active || !this.workerList()) return false;
    // Each source answers once it and the channels are in; the rest may still land.
    const pending = this.pendingSources;
    if (pending && (pending.channels || pending[source])) return false;
    if (!this.workerIndexLost) return true;
    const lost = this.lostSources;
    return !!lost && !lost.channels && !lost[source];
  }

  /**
   * The parental rules for the worker's channels, by their indices, with a
   * check that they still hold: null rules when none apply; undefined when
   * they can't be had for these channels now.
   */
  private async liveGuard(): Promise<HeldGuard | undefined> {
    // The rules, session, worker, and channels the guard is for, taken
    // together, so a change to any while it is sent leaves it unused.
    const epoch = rulesEpoch();
    const sessionId = this.workerSession;
    const generation = appWorkerGeneration();
    const channels = this.workerChannels;
    const post = this.workerChannelsPost;
    const holds = (): boolean => rulesEpoch() === epoch && sessionId === this.workerSession
      && appWorkerGeneration() === generation && this.workerChannels === channels
      && this.workerChannelsPost === post;
    const rules = ParentalControlService.liveProtection();
    if (!rules) return { guard: null, holds };
    // The worker places channels in their playlists and groups only when it
    // read them from the playlist cache; for channels the page posted, the
    // page finds each guarded one, once per list and rules, a few frames at
    // a time, and sends the worker the list once, for that very post.
    if (!this.workerChannelsCached && channels) {
      if (post === null) return undefined;
      const build = this.guardedIndices(channels);
      const guarded = await build.done;
      const built = (): boolean => holds() && this.guardBuild === build && build.epoch === epoch
        && build.count === channels.length;
      if (!guarded || !built()) return undefined;
      const key = `${String(sessionId)}|${String(generation)}|${String(post)}|${build.token}`;
      // Requests at once share one post.
      let sending = this.guardSent;
      if (!sending || sending.key !== key) {
        const posted = runAppWorkerTask('search.guard', {
          owner: this.owner, sessionId, token: build.token, channelsPost: post, protected: guarded, covered: build.count,
        }).then(taken => !!taken, () => false);
        const started = { key, done: posted };
        sending = started;
        this.guardSent = started;
        void posted.then((taken) => {
          if (!taken && this.guardSent === started) this.guardSent = null;
        });
      }
      if (!await sending.done || !built()) return undefined;
      return {
        guard: { allowed: [], protected: [], lockedGroups: [], approvedPlaylists: [], exhaustive: build.token },
        holds: built,
      };
    }
    const indices = (keys: string[]): number[] => {
      const found: number[] = [];
      for (const key of keys) found.push(...PlaylistService.indicesOfKey(key));
      return found;
    };
    return {
      guard: {
        allowed: indices(rules.allowedKeys),
        protected: indices(rules.protectedKeys),
        lockedGroups: rules.lockedGroups,
        approvedPlaylists: rules.approvedPlaylists,
      },
      holds,
    };
  }

  private guardedIndices(channels: Channel[]): GuardBuild {
    const epoch = rulesEpoch();
    const held = this.guardBuild;
    const count = channels.length;
    if (held && held.channels === channels && held.count === count && held.epoch === epoch) return held;
    const guarded: number[] = [];
    let next = 0;
    const build: GuardBuild = {
      channels, count, epoch, token: `guard${String(++guardTokens)}`, done: Promise.resolve(null),
    };
    this.guardBuild = build;
    // Each part of the rules is replaced, never mutated, so identity tells a change cheaply.
    const revision = ParentalControlService.rulesRevision;
    const enabled = ParentalControlService.enabled;
    const approved = ParentalControlService.approvedSources;
    build.done = runInFrameSlices(() => {
      const end = Math.min(count, next + GUARD_SLICE);
      for (; next < end; next++) {
        if (ParentalControlService.protects(liveParentalRequest(channels[next]))) guarded.push(next);
      }
      return next >= count;
    }, {
      shouldContinue: () => this.guardBuild === build && ParentalControlService.rulesRevision === revision
        && ParentalControlService.enabled === enabled && ParentalControlService.approvedSources === approved,
      maxWaitMs: FRAME_WAIT_MS,
    }).then((done) => {
      if (done) return guarded;
      if (this.guardBuild === build) this.guardBuild = null;
      return null;
    });
    return build;
  }

  // Runs a request under the parental rules; a worker that lost the guarded
  // channels' list is sent it again, once. `run` dispatches only while
  // `holds` says the guard is still the one for the rules and channels.
  private async withGuard<T extends { guardMissing?: true }>(
    guarded: boolean,
    run: (guard: LiveProtection | null, holds: () => boolean) => Promise<T | null>,
  ): Promise<T | null> {
    if (!guarded) return run(null, () => true);
    let held = await this.liveGuard();
    if (!held || !held.holds()) return null;
    let response = await run(held.guard, held.holds);
    if (response?.guardMissing && held.guard?.exhaustive) {
      this.guardSent = null;
      held = await this.liveGuard();
      if (!held || !held.holds()) return null;
      response = await run(held.guard, held.holds);
    }
    return response && !response.guardMissing ? response : null;
  }

  // Runs a request that reads the AI genres, sending their entries once per
  // worker session and whenever the worker lacks them.
  private async withGenres<T extends { genresMissing?: true }>(
    run: (genres: SearchAiGenres | null) => Promise<T | null>,
    holds: () => boolean = () => true,
  ): Promise<T | null> {
    const genres = currentAiGenres();
    const sent = `${String(this.workerSession)}|${String(appWorkerGeneration())}|${genres.version}`;
    const request = (full: boolean): SearchAiGenres | null => {
      if (!genres.table) return null;
      return full ? { version: genres.version, entries: genres.table } : { version: genres.version };
    };
    // A worker that failed answers nothing; the caller falls back or reports it.
    const attempt = (full: boolean): Promise<T | null> => (holds()
      ? run(request(full)).catch(() => null) : Promise.resolve(null));
    let response = await attempt(this.sentGenres !== sent);
    if (response?.genresMissing) response = await attempt(true);
    if (response && !response.genresMissing) this.sentGenres = sent;
    return response;
  }

  /**
   * Programmes the filter names, from the worker; null when it can't answer,
   * as before every source is indexed. `guarded`: protected channels' none.
   */
  async programmes(
    request: Omit<SearchProgrammesRequest, 'owner' | 'sessionId' | 'guard' | 'aiGenres'>,
    guarded: boolean,
  ): Promise<ProgramResult[] | null> {
    const channels = this.workerList();
    if (!this.workerServes('programmes') || !channels) return null;
    // The worker's times follow the guide, mappings, and shifts it indexed;
    // the page finds each programme again only in that same guide.
    const view = guideView();
    const revision = EpgService.guideRevision;
    if (this.indexedGuideRevision !== revision || this.indexedGuideKey !== view) return null;
    const sessionId = this.workerSession;
    const response = await this.withGuard(guarded, (guard, holds) => this.withGenres(aiGenres => runAppWorkerTask('search.programmes', {
      ...request, owner: this.owner, sessionId, guard, aiGenres, ...this.requestEpoch(),
    }), holds));
    if (!response || response.unavailable || response.genresMissing || sessionId !== this.workerSession
      || channels !== PlaylistService.channels || EpgService.guideRevision !== revision || guideView() !== view) {
      return null;
    }
    const results: ProgramResult[] = [];
    for (let i = 0; i < response.channels.length; i++) {
      const channelIndex = response.channels[i];
      const channel = channels[channelIndex];
      const id = channel ? EpgService.findChannelId(channel) : null;
      const ordinal = response.ordinals[i] ?? 0;
      const programme = id ? EpgService.getProgrammeAtStart(id, response.starts[i], ordinal) : null;
      if (programme) results.push(ordinal ? { channel, channelIndex, programme, ordinal } : { channel, channelIndex, programme });
    }
    return results;
  }

  /**
   * The groups, guide genres, and names' language a viewer's channels give
   * the AI; null when the worker can't say. `genresKnown` is false while the
   * worker holds no guide. `excludeHidden`: channels hidden in the list but
   * shown now name nothing either.
   */
  async vocabulary(guarded: boolean, excludeHidden = false): Promise<{
    groups: string[];
    genres: string[];
    script: string;
    genresKnown: boolean;
  } | null> {
    if (!this.workerServes('channels')) return null;
    const sessionId = this.workerSession;
    const exclude = excludeHidden ? this.hiddenChannels() : null;
    const response = await this.withGuard(guarded, (guard, holds) => this.withGenres(aiGenres => runAppWorkerTask('search.vocabulary', {
      owner: this.owner, sessionId, guard, aiGenres, ...(exclude ? { exclude } : {}), ...this.requestEpoch(),
    }), holds));
    if (!response || response.unavailable || response.genresMissing || sessionId !== this.workerSession) return null;
    const genresKnown = !response.genresUnknown && this.workerServes('programmes');
    return { groups: response.groups, genres: genresKnown ? response.genres : [], script: response.script, genresKnown };
  }

  // Channels the viewer hid, by index and group, while the list shows them.
  private hiddenChannels(): { channels: number[]; groups: string[] } | null {
    if (!StorageService.getShowHiddenChannels() && !PlaylistService.includesHidden) return null;
    const channels: number[] = [];
    for (const key of ChannelCustomizationService.hiddenChannelKeys()) {
      channels.push(...PlaylistService.indicesOfKey(key));
    }
    return { channels, groups: ChannelCustomizationService.hiddenGroupKeys() };
  }

  /** Whether the worker that took this session's index is still the one running. */
  heldByWorker(): boolean {
    const held = this.workerHeld;
    return !!held && held.generation !== null && held.generation === appWorkerGeneration();
  }

  /** A question about the channels, from the worker; null when it can't answer. */
  async channelsOp(op: SearchChannelsOp, guarded: boolean): Promise<SearchChannelsResponse | null> {
    if (!this.workerServes('channels')) return null;
    const sessionId = this.workerSession;
    const response = await this.withGuard(guarded, (guard, holds) => (holds() ? runAppWorkerTask('search.channels', {
      owner: this.owner, sessionId, op, guard, ...this.requestEpoch(),
    }).catch(() => null) : Promise.resolve(null)));
    return response && !response.unavailable && sessionId === this.workerSession ? response : null;
  }

  /** The channel at a worker index, while the list is the one indexed. */
  channelAt(index: number): Channel | null {
    const channels = this.workerList();
    return channels && index >= 0 ? channels[index] ?? null : null;
  }

  /**
   * A question about the catalog the worker holds as records; null when it
   * holds neither list asked for. `missing` names a list it can't answer for,
   * while the other still does.
   */
  async catalogOp(op: SearchCatalogOp, movies: boolean, series: boolean): Promise<SearchCatalogResponse | null> {
    if (!this.account) return null;
    const records = this.catalogRecords();
    const askMovies = movies && records.movies && this.catalogServes('movies');
    const askSeries = series && records.series && this.catalogServes('series');
    if (!askMovies && !askSeries) return null;
    const sessionId = this.workerSession;
    const response = await runAppWorkerTask('search.catalog', {
      owner: this.owner, sessionId, movies: askMovies, series: askSeries, op, ...this.requestEpoch(),
    }).catch(() => null);
    if (!response || sessionId !== this.workerSession) return null;
    const missing = {
      movies: movies && (!askMovies || !!response.missing?.movies),
      series: series && (!askSeries || !!response.missing?.series),
    };
    if ((!movies || missing.movies) && (!series || missing.series)) return null;
    const answer: SearchCatalogResponse = { movies: response.movies, series: response.series, counts: response.counts };
    if (response.incomplete) answer.incomplete = response.incomplete;
    if (response.matched) answer.matched = response.matched;
    if (missing.movies || missing.series) {
      answer.unavailable = true;
      answer.missing = missing;
    }
    return answer;
  }

  /**
   * One query of the worker's index with every item it ranks sent whole, for
   * a session that keeps no items between answers; null when it can't answer.
   * `includeCatalog` asks for the catalog's titles alone.
   */
  async queryOnce(request: {
    query: string;
    limit: number;
    includeCatalog: boolean;
    includeProgrammes: boolean;
    strict?: boolean;
    // The built-in synonyms and spellings join, as for a settled TV query.
    settled?: boolean;
    fuzzyFill?: number;
    guarded: boolean;
  }): Promise<ResultLists | null> {
    if (request.includeCatalog) return this.titlesOnce(request);
    const channels = this.workerList();
    if (!this.workerServes('channels') || !channels) return null;
    const sessionId = this.workerSession;
    const response = await this.withGuard(request.guarded, (guard, holds) => (!holds() ? Promise.resolve(null) : runAppWorkerTask('search.query', {
      owner: this.owner,
      sessionId,
      query: request.query,
      limit: request.limit,
      includeCatalog: false,
      ...this.requestEpoch(),
      includeProgrammes: request.includeProgrammes && this.workerServes('programmes'),
      ...(request.strict ? { strict: true } : {}),
      ...(request.settled ? { settled: true } : {}),
      ...(request.fuzzyFill !== undefined ? { fuzzyFill: request.fuzzyFill } : {}),
      guard,
    }).catch(() => null)));
    if (!response || sessionId !== this.workerSession || channels !== PlaylistService.channels) return null;
    return {
      channels: itemsAt(channels, response.channels.indices),
      programs: this.programsAt(response.programmes.indices),
      movies: [],
      series: [],
    };
  }

  // The catalog's titles alone, which need no channel index nor guard: the
  // worker holds each list to the rules epoch it was filtered by.
  private async titlesOnce(request: { query: string; limit: number; strict?: boolean; settled?: boolean; fuzzyFill?: number }): Promise<ResultLists | null> {
    const serves = { movies: this.catalogServes('movies'), series: this.catalogServes('series') };
    if (!this.account || (!serves.movies && !serves.series)) return null;
    const sessionId = this.workerSession;
    const response = await runAppWorkerTask('search.query', {
      owner: this.owner,
      sessionId,
      query: request.query,
      limit: request.limit,
      includeCatalog: true,
      catalogOnly: true,
      includeProgrammes: false,
      ...this.requestEpoch(),
      ...(request.strict ? { strict: true } : {}),
      ...(request.settled ? { settled: true } : {}),
      ...(request.fuzzyFill !== undefined ? { fuzzyFill: request.fuzzyFill } : {}),
    }).catch(() => null);
    if (!response || sessionId !== this.workerSession) return null;
    return {
      channels: [],
      programs: [],
      movies: serves.movies ? deliveredAt(response.items?.movies, response.movies.indices) as VodItem[] : [],
      series: serves.series ? deliveredAt(response.items?.series, response.series.indices) as SeriesItem[] : [],
    };
  }

  // Channels whose groups and guide may be named to the AI, never hidden or
  // locked ones whether or not they show right now, and their guide genres by
  // how many programs carry them. Kept while the channels, the guide, and the
  // rules stay; the genres take a walk over the guide, a channel at a time.
  async askNames(current: () => boolean): Promise<{ groups: string[]; genres: string[] } | null> {
    const worker = await this.vocabulary(true, true).catch(() => null);
    if (!current()) return null;
    if (worker && worker.genresKnown) return { groups: worker.groups, genres: worker.genres };
    const names = await this.pageAskNames(current);
    return names && { groups: namesByCount(names.channels.map(channel => channel.group)), genres: names.genres };
  }

  // askNames on the page, for an index the worker lost or holds only in part.
  private async pageAskNames(current: () => boolean): Promise<{ channels: Channel[]; genres: string[] } | null> {
    const key = [
      EpgService.guideRevision,
      EpgService.mappingRevision,
      ProgramGenres.revision,
      // The AI genres are named in the UI language.
      getLocale(),
      ParentalControlService.rulesRevision,
      ParentalControlService.enabled ? 1 : 0,
      // A source locked again changes no rule, only the approved list.
      ParentalControlService.approvedSources.join(','),
      StorageService.getShowHiddenChannels() ? 1 : 0,
    ].join('|');
    const cached = this.askNameCache;
    if (cached && cached.key === key && cached.list === PlaylistService.channels) return cached;
    const list = PlaylistService.channels;
    let channels = PlaylistService.getEpgEligibleChannels();
    if (ParentalControlService.enabled) {
      channels = channels.filter(channel => !ParentalControlService.protects(liveParentalRequest(channel)));
    }
    const categories: string[] = [];
    const listed = new Set<string>();
    let index = 0;
    const done = await runInFrameSlices(() => {
      if (index >= channels.length) return true;
      const id = EpgService.findChannelId(channels[index++]);
      if (!id || listed.has(id)) return false;
      listed.add(id);
      for (const programme of EpgService.getUnshiftedProgrammes(id)?.programmes ?? []) {
        const genre = programGenreName(programme);
        if (genre) categories.push(genre);
      }
      return false;
    }, { shouldContinue: current });
    if (!done) return null;
    const names = { key, list, channels, genres: namesByCount(categories) };
    this.askNameCache = names;
    return names;
  }

  // The results a filter names, from the lists Search holds once they stop
  // changing under it; null once `current` says they are no longer wanted.
  async askResults(
    filter: AskFilter,
    account: PlaylistEntry | null,
    catalog: AskCatalogCategories | null,
    sessionId: number,
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<ResultLists | null> {
    // Without the worker's index, the page's own program index stands in; it
    // is built first so building it does not count as the lists changing.
    if (this.workerIndexLost && !await this.ensureProgramIndex()) return null;
    for (let attempt = 0; attempt < ASK_LIST_ATTEMPTS; attempt++) {
      const lists = this.indexedLists();
      const results = await this.askResultsOnce(filter, account, catalog, sessionId, signal, current);
      if (!results || sameLists(lists, this.indexedLists())) return results;
    }
    throw new Error('Search lists kept changing');
  }

  private async askResultsOnce(
    filter: AskFilter,
    account: PlaylistEntry | null,
    catalog: AskCatalogCategories | null,
    sessionId: number,
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<ResultLists | null> {
    const now = Date.now();
    const limit = CONFIG.SEARCH.RESULTS;
    const windows = askWindows(filter.time, filter.fromHour, filter.toHour, now);
    const timed = !!windows;
    const wants = (type: AskType): boolean => wantsType(filter, type, timed);
    const channelList = PlaylistService.channels;
    let channels: Channel[] | null = [];
    if (wants('channel')) {
      const named = filter.groups.length
        ? await this.channelsOp({ kind: 'groups', groups: filter.groups, keywords: filter.keywords, limit }, false)
        : null;
      if (!current()) return null;
      channels = named?.lists
        ? named.lists[0].map(index => this.channelAt(index)).filter((channel): channel is Channel => !!channel)
        : askChannels(channelList, filter, limit);
    }
    let programs: ProgramResult[] | null = [];
    if (wants('program')) {
      programs = null;
      const worker = narrowsPrograms(filter, windows)
        ? await this.programmes({
          windows,
          keywords: filter.keywords,
          groups: filter.groups,
          genres: filter.genres,
          limit,
          now,
        }, false)
        : null;
      if (!current()) return null;
      if (worker) {
        programs = worker;
      } else if (narrowsPrograms(filter, windows)) {
        const collector = collectPrograms({
          channels: channelList,
          guideId: channel => EpgService.findChannelId(channel),
          programmes: id => this.pageGuideList(id) ?? EpgService.scanProgrammes(id),
          genre: programGenreName,
        }, filter, windows);
        if (!await runInFrameSlices(collector.step, { shouldContinue: current })) return null;
        const matcher = matchPrograms(collector.candidates, filter.keywords);
        if (!await runInFrameSlices(matcher.step, { shouldContinue: current })) return null;
        programs = rankPrograms(collector.candidates, matcher.matched, filter, now, limit);
      }
    }
    const named = !!account && !!catalog && filter.categories.length > 0;
    const held = !!account && this.loadedFor === account.id;
    // A catalog the worker holds as records names its titles there, as Search
    // ranks them; only a list it can't answer for loads on the page.
    const records = named && held && catalog ? await this.catalogOp({
      kind: 'categories',
      movies: askCategoryIds(catalog.movies, filter.categories),
      series: askCategoryIds(catalog.series, filter.categories),
      keywords: filter.keywords,
      limit,
      order: 'list',
    }, wants('movie'), wants('series')) : null;
    if (!current()) return null;
    // A list missing categories may lack the named ones: the TV loads just those.
    const partial = (kind: 'movies' | 'series'): boolean => this.options.pageFallback && !!records?.incomplete?.[kind];
    const fromWorker = {
      movies: !!records && !records.missing?.movies && !partial('movies'),
      series: !!records && !records.missing?.series && !partial('series'),
    };
    // As for the worker's, a page list missing categories loads just the named ones.
    const heldList = <T>(list: T[]): T[] | null =>
      (held && !isRecordList(list) && !this.partialHeld.has(list) ? list : null);
    const [movies, series] = await Promise.all([
      named && wants('movie') && account && catalog
        ? (fromWorker.movies ? Promise.resolve(records!.movies[0] ?? []) : askMovies(account, catalog, filter.categories,
          heldList(this.allVod), signal))
        : Promise.resolve(null),
      named && wants('series') && account && catalog
        ? (fromWorker.series ? Promise.resolve(records!.series[0] ?? []) : askSeries(account, catalog, filter.categories,
          heldList(this.allSeries), signal))
        : Promise.resolve(null),
    ]);
    const results: ResultLists = {
      channels: channels ?? [],
      programs: programs ?? [],
      movies: movies ? (fromWorker.movies ? movies : rankNames(movies, filter.keywords, true, limit)) : [],
      series: series ? (fromWorker.series ? series : rankNames(series, filter.keywords, true, limit)) : [],
    };
    // Kinds no name or time narrows are searched by the keywords alone.
    const byKeyword = {
      channels: channels === null,
      programs: programs === null,
      movies: wants('movie') && !!account && !movies,
      series: wants('series') && !!account && !series,
    };
    if (filter.keywords.length && (byKeyword.channels || byKeyword.programs || byKeyword.movies || byKeyword.series)) {
      const found = await this.keywordResults(filter.keywords, sessionId, current);
      if (!found) return null;
      if (byKeyword.channels) results.channels = found.channels;
      if (byKeyword.programs) results.programs = found.programs;
      if (byKeyword.movies) results.movies = found.movies;
      if (byKeyword.series) results.series = found.series;
    }
    return results;
  }

  // Each keyword through today's search, merged so every keyword shows; null
  // when the session moved on.
  private async keywordResults(
    keywords: string[],
    sessionId: number,
    current: () => boolean,
  ): Promise<ResultLists | null> {
    const repost = this.channelRepost;
    if (repost && repost.sessionId === sessionId) await repost.done;
    const lists: ResultLists[] = [];
    let indexes: LocalIndexes | null = null;
    for (const keyword of keywords) {
      if (sessionId !== this.workerSession || !this.active || !current()) return null;
      let response: SearchQueryResponse | null = null;
      if (!this.workerIndexLost) {
        try {
          const pending = runAppWorkerTask('search.query', this.queryRequest({
            owner: this.owner,
            sessionId,
            query: keyword,
            limit: CONFIG.SEARCH.RESULTS,
            includeCatalog: !!this.account && !this.pendingSources?.catalog && !this.lostSources?.catalog,
            includeProgrammes: !this.pendingSources?.programmes && !this.lostSources?.programmes,
            strict: true,
          }));
          const worker = appWorkerGeneration();
          response = await pending;
          this.keepDelivered(response, worker);
        } catch {
          response = null;
        }
      }
      if (response) {
        lists.push(this.resultsOf(response, this.indexedVod, this.indexedSeries));
        continue;
      }
      // Without the worker's index, the page ranks the keyword itself, as a
      // search does; the AI reply is not thrown away.
      if (!await this.ensureProgramIndex() || sessionId !== this.workerSession) return null;
      if (!indexes) indexes = this.localIndexes();
      lists.push(this.resultsOf(this.queryLocally(keyword, indexes, true), this.allVod, this.allSeries));
    }
    const limit = CONFIG.SEARCH.RESULTS;
    return {
      channels: interleave(lists.map(list => list.channels), limit),
      // Each answer builds its own program results, so a program two keywords
      // find arrives twice as different objects.
      programs: interleave(lists.map(list => list.programs), limit, programKey),
      movies: interleave(lists.map(list => list.movies), limit),
      series: interleave(lists.map(list => list.series), limit),
    };
  }
}

function sameLists(before: unknown[], after: unknown[]): boolean {
  return before.every((list, index) => list === after[index]);
}

function itemsAt<T>(items: T[], indices: number[]): T[] {
  const selected: T[] = [];
  for (const index of indices) {
    const item = items[index];
    if (item !== undefined) selected.push(item);
  }
  return selected;
}

function keptAt<T>(items: Map<number, T>, indices: number[]): T[] {
  const selected: T[] = [];
  for (const index of indices) {
    const item = items.get(index);
    if (item !== undefined) selected.push(item);
  }
  return selected;
}

function indicesOf<T>(items: T[], selected: T[]): number[] {
  const byItem = new Map<T, number>();
  for (let index = 0; index < items.length; index++) byItem.set(items[index], index);
  return selected.map(item => byItem.get(item) ?? -1);
}
