import type {
  Channel,
  ChannelOverride,
  EpgChannel,
  EpgSource,
  ParsedEpg,
  Programme,
} from '../types';
import { nameShape, rankSimilar, SAME_NAME, type NameShape } from './epg-guide-similarity';
import { fetchAndParseXMLTV } from '../parsers/xmltv-loader';
import { createLogger } from '../utils/logger';
import { EpgTimeIndex } from '../utils/epg-time-index';
import { supplementGuide } from '../utils/epg-supplement';
import { XtreamEpg } from './xtream-epg';
import { yieldToEventLoop } from '../utils/yield';
import { CompactProgrammes, programmeRunsOf, type ProgrammeRuns } from './epg-programme-store';
import { CONFIG } from '../config';
import { getCachedEpg, setCachedEpg } from './idb-cache';
import { sameEpgData } from './epg-cache-codec';
import { releaseHeldRecord } from './held-records';
import type { CachedEpgFilter } from './idb-cache';
import { ChannelCustomizationService } from './channel-customization';
import { channelKey } from '../utils/channel';
import { StorageService } from './storage-service';
import { catchupNeedsIdUncached } from '../utils/catchup-url';
import type { SearchGuideSource } from '../workers/tasks';
import {
  guideChannelKey,
  indexGuideChannelName,
  matchGuideChannel,
  sourceAppliesToChannel,
  splitEpgChannelKey,
  type GuideMatchLookup,
} from './epg-channel-match';

const log = createLogger('EPG');

interface SourceState {
  data: ParsedEpg;
  timestamp: number;
  needsRefresh: boolean;
  /** The data came from a parser that reads program catch-up ids. */
  catchupIdsKnown: boolean;
  mappingIndex?: PreparedEpgMappingSearchEntry[];
  /** Timestamp of the epg-cache record holding `data`'s programme arrays. */
  cacheTimestamp?: number;
  /**
   * That record holds `data` exactly, so a Search index built from it under
   * that timestamp matches what this service shows.
   */
  cacheExact?: boolean;
  /** A feed cut off before </tv>: shown, never cached, and replaceable. */
  incomplete?: boolean;
  /** The key of the filter `data` was parsed or narrowed for. */
  filterKey?: string;
  /** A feed that ended early was turned away; refresh no sooner than this unless forced. */
  retryAfter?: number;
  /** A guide trimmed to the ceiling kept no programme starting after this. */
  keptUntil?: number;
}

/** Where a channel's programmes live in the epg-cache store. */
export interface ProgrammeCacheOrigin {
  url: string;
  id: string;
  timestamp: number;
}

interface ProgrammeOrigin {
  url: string;
  id: string;
  state: SourceState;
}

/** A loaded source as the last index rebuild saw it, by encoded URL. */
interface IndexedSource {
  source: EpgSource;
  state: SourceState;
  offsetMs: number;
}

/** Where a guide channel's programmes live, before `offsetMs` shifts them. */
interface RawChannel {
  runs: ProgrammeRuns;
  id: string;
  offsetMs: number;
}

/** A channel's programmes as the guide serves them, built from `raw`: the
 *  guide's own list, or a time-shifted or compact guide's copy, with its time
 *  index once asked. */
interface ChannelLookup {
  raw: RawChannel;
  programmes: Programme[];
  index: EpgTimeIndex | null;
}

/** A base channel's programmes at a per-channel offset, read in place. */
interface DerivedEntry {
  channel: EpgChannel | undefined;
  raw: RawChannel;
  origin: ProgrammeOrigin | null;
  // How far its programmes are shifted from the cached guide's.
  shiftMinutes: number;
}

function sameRaw(a: RawChannel, b: RawChannel): boolean {
  return a.runs === b.runs && a.id === b.id && a.offsetMs === b.offsetMs;
}

function ownValue<T>(record: Record<string, T> | null, key: string): T | undefined {
  return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/** The playlist channels a source is parsed down to. */
interface SourceFilter {
  ids: Set<string>;
  names: Set<string>;
  /** The channels among these whose catch-up URL needs program catch-up ids. */
  catchupIds: Set<string>;
  catchupNames: Set<string>;
  /** Fingerprint of the inputs it was built from; see `FilterKey`. */
  key: string;
}

type CacheRestoreResult = 'missing' | 'fresh' | 'stale';

/** Filters built from one set of playlist channels and channel mappings. */
interface FilterMemo {
  channels: Channel[] | null;
  mapped: string;
  mappedIds: string[];
  bySource: Map<string, SourceFilter>;
  /** Keys taken without building the filter, by `filterSourceKey`. */
  keys: Map<string, string>;
}

// A filter walks every playlist channel; on a TV that is seconds of work, so
// it yields between slices instead of blocking input for the whole walk.
const FILTER_SLICE_MS = 12;
const FILTER_SLICE_CHECK = 256;
// Below this a walk costs well under a slice, so it runs at once.
const FILTER_SYNC_MAX_CHANNELS = 4096;

function nextTask(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

function emptyFilterMemo(): FilterMemo {
  return { channels: null, mapped: '', mappedIds: [], bySource: new Map(), keys: new Map() };
}

function filterSourceKey(source: EpgSource): string {
  return `${source.kind}|${source.playlistIds.join(',')}|${source.url}`;
}

export interface EpgMappingCandidate {
  id: string;
  channelId: string;
  name: string;
  sourceName: string;
}

export interface EpgMappingSearchEntry extends EpgMappingCandidate {
  fields: string[];
  sourceIndex: number;
}

interface PreparedEpgMappingSearchEntry {
  channelId: string;
  name: string;
  fields: string[];
}


// Name shapes per guide entry's fields, which the mapping index keeps between calls.
const shapeCache = typeof WeakMap === 'function' ? new WeakMap<string[], NameShape[]>() : null;

function fieldShapes(fields: string[]): NameShape[] {
  const known = shapeCache?.get(fields);
  if (known) return known;
  const shapes = fields.map(nameShape);
  shapeCache?.set(fields, shapes);
  return shapes;
}

// A large guide's names and aliases took the longest task of a warm launch
// to index at once, so they are indexed a slice at a time. A message task
// yields without the timer clamp that tens of slices would add up.
async function buildNameIndexSliced(channels: ParsedEpg['channels']): Promise<Map<string, string[]>> {
  const index = new Map<string, string[]>();
  const ids = Object.keys(channels);
  let sliceStart = Date.now();
  for (let i = 0; i < ids.length; i++) {
    if (i % FILTER_SLICE_CHECK === 0 && Date.now() - sliceStart >= FILTER_SLICE_MS) {
      await yieldToEventLoop();
      sliceStart = Date.now();
    }
    const id = ids[i];
    const channel = channels[id];
    indexGuideChannelName(index, channel.name, id);
    const aliases = channel.aliases;
    if (aliases) for (const alias of aliases) indexGuideChannelName(index, alias, id);
  }
  return index;
}

function servedBy(playlistIds: Set<string>, channel: Channel): boolean {
  for (const id of channel.playlistIds) if (playlistIds.has(id)) return true;
  return false;
}

function filterServes(source: EpgSource): (channel: Channel) => boolean {
  if (source.kind === 'manual' && source.playlistIds.length === 0) return () => true;
  const playlistIds = new Set(source.playlistIds);
  return channel => servedBy(playlistIds, channel);
}

function mappedEpgIdIn(source: EpgSource, channel: Channel): string | null {
  const key = ChannelCustomizationService.overrideFor(channelKey(channel))?.epgChannelId;
  const mapped = key ? splitEpgChannelKey(key) : null;
  return mapped?.url === source.url ? mapped.id : null;
}


function emptyFilter(mappedIds: string[]): SourceFilter {
  return {
    ids: new Set(mappedIds),
    names: new Set(),
    catchupIds: new Set(),
    catchupNames: new Set(),
    key: '',
  };
}

/**
 * Hashes every input a source's filter is built from, so equal keys mean
 * equal filters. A boot compares it with the key cached beside the guide
 * instead of building the filter: hashing a channel costs far less than
 * lowercasing its names into two sets and checking the cache against them.
 * Channels are summed, so a reorder, which leaves the filter alone, keeps it.
 */
class FilterKey {
  private readonly head: HashPair;
  private readonly sum: HashPair = [0, 0];
  private readonly scratch: HashPair = [0, 0];
  private count = 0;

  constructor(private readonly source: EpgSource, mappedIds: string[]) {
    const head = hashString(SEED, filterSourceKey(source));
    for (const id of mappedIds.slice().sort()) hashString(head, id, head);
    this.head = head;
  }

  // A channel needing program catch-up ids changes the key, with the guide
  // channel it is mapped to, so a cached guide is checked for its ids.
  addChannel(channel: Channel, filter?: SourceFilter): void {
    // Read each column once for both the filter and its cache key.
    const { id, name, sourceName } = channel;
    const needsCatchupIds = catchupNeedsIdUncached(channel);
    const mapped = needsCatchupIds ? mappedEpgIdIn(this.source, channel) : null;
    if (filter) {
      if (id) filter.ids.add(id);
      if (needsCatchupIds && id) filter.catchupIds.add(id);
      if (mapped) filter.catchupIds.add(mapped);
      if (name) addFilterName(filter, name, needsCatchupIds);
      if (sourceName) addFilterName(filter, sourceName, needsCatchupIds);
    }
    if (!id && !name && !sourceName) return;
    const hash = hashString(SEED, id || '', this.scratch);
    hashString(hash, name || '', hash);
    hashString(hash, sourceName || '', hash);
    if (needsCatchupIds) {
      hashString(hash, '\u0001catchup-id', hash);
      hashString(hash, mapped ?? '', hash);
    }
    this.sum[0] = (this.sum[0] + hash[0]) | 0;
    this.sum[1] = (this.sum[1] + hash[1]) | 0;
    this.count++;
  }

  digest(): string {
    const hash = hashString(this.head, `${String(this.count)}:${String(this.sum[0])}:${String(this.sum[1])}`);
    return `2.${(hash[0] >>> 0).toString(36)}.${(hash[1] >>> 0).toString(36)}`;
  }
}

function addFilterName(filter: SourceFilter, name: string, catchup: boolean): void {
  const lower = name.toLowerCase();
  filter.names.add(lower);
  if (catchup) filter.catchupNames.add(lower);
}

type HashPair = [number, number];

const SEED: Readonly<HashPair> = [0x811c9dc5, 0x9747b28c];

// Length-prefixed, so ('ab', 'c') and ('a', 'bc') never hash alike.
function hashString(start: Readonly<HashPair>, value: string, out: HashPair = [0, 0]): HashPair {
  let a = Math.imul(start[0] ^ value.length, 0x01000193);
  let b = Math.imul(start[1] ^ value.length, 0x5bd1e995);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x5bd1e995);
    b ^= b >>> 15;
  }
  out[0] = a;
  out[1] = b;
  return out;
}

function buildFilter(source: EpgSource, channels: Channel[], mappedIds: string[]): SourceFilter {
  const filter = emptyFilter(mappedIds);
  const key = new FilterKey(source, mappedIds);
  const serves = filterServes(source);
  for (const channel of channels) {
    if (!serves(channel)) continue;
    key.addChannel(channel, filter);
  }
  filter.key = key.digest();
  return filter;
}

async function forEachSliced(channels: Channel[], visit: (channel: Channel) => void): Promise<void> {
  let sliceStart = Date.now();
  for (let i = 0; i < channels.length; i++) {
    if (i % FILTER_SLICE_CHECK === 0 && Date.now() - sliceStart >= FILTER_SLICE_MS) {
      await nextTask();
      sliceStart = Date.now();
    }
    visit(channels[i]);
  }
}

async function buildFilterSliced(
  source: EpgSource,
  channels: Channel[],
  mappedIds: string[],
): Promise<SourceFilter> {
  const filter = emptyFilter(mappedIds);
  const key = new FilterKey(source, mappedIds);
  const serves = filterServes(source);
  await forEachSliced(channels, (channel) => {
    if (!serves(channel)) return;
    key.addChannel(channel, filter);
  });
  filter.key = key.digest();
  return filter;
}

async function filterKeySliced(
  source: EpgSource,
  channels: Channel[],
  mappedIds: string[],
): Promise<string> {
  const key = new FilterKey(source, mappedIds);
  const serves = filterServes(source);
  await forEachSliced(channels, (channel) => {
    if (serves(channel)) key.addChannel(channel);
  });
  return key.digest();
}

function usesPaging(source: EpgSource): boolean {
  return source.kind === 'xtream' || !!source.includesXtream;
}

// Avoid overlapping the largest provider loads, including their cache writes.
async function mapSources<T>(
  sources: EpgSource[], visit: (source: EpgSource) => Promise<T>, serial = false,
): Promise<T[]> {
  if (sources.length < 2 || (!serial && !sources.some(source => usesPaging(source)))) {
    return Promise.all(sources.map(visit));
  }
  const results: T[] = [];
  for (const source of sources) results.push(await visit(source));
  return results;
}

export type PlaybackGate = (signal: AbortSignal) => Promise<void>;

class EpgServiceImpl {
  private indexedSources = new Map<string, IndexedSource>();
  private derivedEntries = new Map<string, DerivedEntry>();
  /** Offset of the first loaded feed that declares one. Display remains global. */
  tzOffsetMinutes: number | null = null;
  loaded = false;
  private sources: EpgSource[] = [];
  private states = new Map<string, SourceState>();
  private channelIdsByName = new Map<string, Map<string, string[]>>();
  // Recently queried channels, least recent first. A shifted copy is served
  // as the same objects for as long as its channel stays here.
  private lookups = new Map<string, ChannelLookup>();
  private readonly displayGuides = new Map<string, {
    xml: EpgTimeIndex | null; full?: Programme[]; short?: Programme[]; offset: number; index: EpgTimeIndex | null;
  }>();
  private derivedOffsets = new Map<string, { id: string; baseId: string; minutes: number }>();
  private mappedChannelIds: string[] = [];
  private playlistChannels: Channel[] | null = null;
  /** The filters the last completed load was built from, kept as their
   *  inputs so a boot need not build them before the first screen. */
  private applied: { memo: FilterMemo; sources: EpgSource[] } | null = null;
  private jobsAbort = new AbortController();
  private indexRevision = 0;
  private builtIndexRevision = -1;
  private filterMemo: FilterMemo = emptyFilterMemo();
  private pendingWork: Promise<unknown> | null = null;
  private revision = 0;
  private resetEpoch = 0;
  private mappingRevisionValue = 0;
  private guideRevisionValue = 0;
  private lastIdleKey = '';

  get mappingRevision(): number {
    return this.mappingRevisionValue;
  }

  /** Changes whenever the published guide is replaced or cleared. */
  get guideRevision(): number {
    return this.guideRevisionValue;
  }

  getProgrammes(channelId: string): Programme[] | null {
    const display = this.displayGuides.get(channelId);
    if (display) return display.index?.programmes ?? null;
    return this.lookup(channelId)?.programmes ?? null;
  }

  get updating(): boolean {
    return this.pendingWork !== null;
  }

  needsNowNext(channel: Channel, includeNext = true): boolean {
    const id = this.findChannelId(channel, true);
    const current = id && this.getNowPlaying(id);
    if (!current) return true;
    if (!includeNext) return false;
    const next = this.getUpcoming(id, 1)[0];
    return !next || next.start.getTime() > current.stop.getTime();
  }

  compactSchedule(channelId: string) {
    const raw = this.rawProgrammesOf(channelId);
    const runs = raw?.runs;
    if (!raw || !(runs instanceof CompactProgrammes)) return null;
    return {
      origin: runs, id: raw.id, length: runs.count(raw.id),
      fields: (index: number) => runs.fields(raw.id, index).slice(0, 3),
      programme: (index: number) => runs.programme(raw.id, index, raw.offsetMs),
    };
  }

  /** A channel's programmes for a walk over the whole guide: neither kept
   *  nor displacing the channels on screen, so a later call may serve other
   *  objects with the same values. */
  scanProgrammes(channelId: string): Programme[] | null {
    const raw = this.rawProgrammesOf(channelId);
    if (!raw) return null;
    const cached = this.lookups.get(channelId);
    if (cached && sameRaw(cached.raw, raw)) return cached.programmes;
    return raw.runs.list(raw.id, raw.offsetMs);
  }

  /** A channel's programmes as its guide lists them, before the offset
   *  `offsetMs` that shifts them: for a walk over the whole guide that reads
   *  their text, or their times plus the offset, without copying them. */
  getUnshiftedProgrammes(channelId: string): { programmes: readonly Programme[]; offsetMs: number } | null {
    const raw = this.rawProgrammesOf(channelId);
    if (!raw) return null;
    // A compact guide builds the list; one already built at no offset serves.
    const cached = raw.offsetMs ? null : this.lookups.get(channelId);
    const programmes = cached && sameRaw(cached.raw, raw) ? cached.programmes : raw.runs.list(raw.id, 0);
    return { programmes, offsetMs: raw.offsetMs };
  }

  private startRangeCache: { key: string; value: { min: number; max: number } | null } | null = null;
  // Per-channel offset copies come and go without a guide or mapping change.
  private derivedRevision = 0;

  /** Earliest and latest programme start across the guide, without flattening it. */
  getProgrammeStartRange(): { min: number; max: number } | null {
    // Every guide render asks; the scan walks every channel, so it runs once per guide change.
    const key = `${this.guideRevisionValue}|${this.mappingRevisionValue}|${this.derivedRevision}`;
    if (this.startRangeCache?.key === key) return this.startRangeCache.value;
    const value = this.scanProgrammeStartRange();
    this.startRangeCache = { key, value };
    return value;
  }

  private scanProgrammeStartRange(): { min: number; max: number } | null {
    let min = Infinity;
    let max = -Infinity;
    const visit = (runs: ProgrammeRuns, id: string, offsetMs: number): void => {
      const bounds = runs.startBounds(id);
      if (!bounds) return;
      const first = bounds[0] + offsetMs;
      const last = bounds[1] + offsetMs;
      if (first < min) min = first;
      if (last > max) max = last;
    };
    this.indexedSources.forEach(entry => {
      const runs = programmeRunsOf(entry.state.data.programmes);
      for (const id of runs.ids()) visit(runs, id, entry.offsetMs);
    });
    this.derivedEntries.forEach(entry => visit(entry.raw.runs, entry.raw.id, entry.raw.offsetMs));
    return min === Infinity ? null : { min, max };
  }

  /**
   * When the next scheduled refresh is due after one that ran: a refresh
   * that failed or left a source partial waits at least INCOMPLETE_RETRY_MS,
   * since a source without data is always due, but no longer than the
   * interval, and never past a trimmed guide's own due time.
   */
  getRefreshDelayAfterMs(intervalMs: number, complete: boolean): number {
    const due = this.getNextRefreshDelayMs(intervalMs);
    return complete ? due : Math.min(intervalMs, Math.max(due, CONFIG.EPG.INCOMPLETE_RETRY_MS));
  }

  getNextRefreshDelayMs(intervalMs: number): number {
    let nextDueAt = Number.POSITIVE_INFINITY;
    for (const source of this.sources) {
      // An idle source keeps no state; counting it as due re-arms a 0ms timer forever.
      if (this.isIdle(source)) continue;
      const state = this.states.get(source.url);
      if (!state) return 0;
      nextDueAt = Math.min(nextDueAt, this.refreshDueAt(state, intervalMs));
    }
    return nextDueAt === Number.POSITIVE_INFINITY
      ? intervalMs
      : Math.max(0, nextDueAt - Date.now());
  }

  /**
   * Clear all in-memory state. Called when the user removes every configured
   * playlist so stale programme data does not survive a reload.
   */
  reset(): void {
    this.displayGuides.clear();
    this.resetEpoch++;
    this.revision++;
    this.guideRevisionValue++;
    this.indexedSources = new Map();
    this.derivedEntries.clear();
    this.tzOffsetMinutes = null;
    this.loaded = false;
    this.mappingRevisionValue++;
    this.sources = [];
    this.states.clear();
    this.indexRevision++;
    this.channelIdsByName.clear();
    this.lookups.clear();
    this.derivedOffsets.clear();
    this.mappedChannelIds = [];
    this.lastIdleKey = '';
    this.playlistChannels = null;
    this.applied = null;
    this.filterMemo = emptyFilterMemo();
  }

  /**
   * Stops the guide work queued or running for sources no longer loaded,
   * before its fetches or during one, so the guide of the sources loaded
   * now doesn't wait behind it.
   */
  cancelPending(): void {
    this.jobsAbort.abort();
    this.jobsAbort = new AbortController();
  }

  load(
    sources: EpgSource[],
    channels?: Channel[],
    onDataPublished?: () => void,
    gate?: PlaybackGate,
  ): Promise<void> {
    const { signal } = this.jobsAbort;
    return this.enqueue(async () => {
      if (!signal.aborted && gate) await gate(signal);
      if (!signal.aborted) await this.runLoad(sources, channels, onDataPublished, signal, gate);
    });
  }

  // `ready` holds the restore at the head of the queue, so work queued after
  // it still waits for the cached guide.
  restoreCached(
    sources: EpgSource[],
    channels?: Channel[],
    ready?: Promise<unknown>,
    gate?: PlaybackGate,
  ): Promise<void> {
    const epoch = this.resetEpoch;
    const { signal } = this.jobsAbort;
    return this.enqueue(async () => {
      if (ready) await ready;
      // A reset while this waited means its sources were removed.
      if (epoch !== this.resetEpoch || signal.aborted) return;
      // Resolves even when it fails, so the caller still starts refreshes.
      try {
        await this.runRestoreCached(sources, channels, signal, gate);
      } catch (err) {
        log.error('Cached guide restore failed:', err);
      }
    });
  }

  private async runRestoreCached(
    sources: EpgSource[],
    channels: Channel[] | undefined,
    signal: AbortSignal,
    gate?: PlaybackGate,
  ): Promise<void> {
    if (gate) await gate(signal);
    if (signal.aborted) return;
    this.playlistChannels = channels ?? null;
    this.setSources(sources);
    this.mappedChannelIds = this.collectMappedChannelIds();
    // A large playlist builds a source's filter only when it has a cached
    // guide to check; a small one builds them all now, at little cost.
    const memo = this.currentFilterMemo();
    if (memo.channels !== null && memo.channels.length <= FILTER_SYNC_MAX_CHANNELS) {
      this.prepareFilters(memo, this.sources);
    }
    this.applied = { memo, sources: this.sources };
    const revision = ++this.revision;
    let first = true;
    const restored = await mapSources(this.sources, async source => {
      if (!first && gate) await gate(signal);
      first = false;
      if (signal.aborted) return { source, result: 'missing' as const };
      try {
        return {
          source,
          result: await this.restoreCachedSource(source, revision),
        };
      } catch (err) {
        log.warn('Cache read failed:', source.url, err);
        return { source, result: 'missing' as const };
      }
    }, !!gate);
    if (revision !== this.revision || signal.aborted) return;
    for (const { source, result } of restored) {
      if (result !== 'missing') continue;
      this.states.delete(source.url);
      this.indexRevision++;
      this.channelIdsByName.delete(source.url);
    }
    this.publish(revision);
  }

  /**
   * One XMLTV parse at a time. Two concurrent parses hold two full sets of
   * retained programmes, which is the allocation the retention ceiling exists
   * to bound, and `refresh()` reaches the same parser as `load()` — so both
   * queue here. Each body re-reads its own preconditions when it finally
   * runs, so work the entry ahead of it already did is skipped, not repeated.
   */
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.pendingWork;
    const task = (async () => {
      if (previous) await previous.catch(() => undefined);
      return run();
    })();
    this.pendingWork = task;
    return (async () => {
      try {
        return await task;
      } finally {
        if (this.pendingWork === task) this.pendingWork = null;
      }
    })();
  }

  private async runLoad(
    sources: EpgSource[],
    channels?: Channel[],
    onDataPublished?: () => void,
    signal?: AbortSignal,
    gate?: PlaybackGate,
  ): Promise<void> {
    const previousSources = this.sources;
    this.playlistChannels = channels ?? null;
    this.setSources(sources);
    this.mappedChannelIds = this.collectMappedChannelIds();
    const startRevision = this.revision;
    const memo = this.currentFilterMemo();
    const pending = this.prepareFilters(memo, this.sources);
    if (pending) await pending;
    const filters = new Map(this.sources.map(source =>
      [source.url, this.filterIn(memo, source)] as const));
    const applied = this.applied;
    let unchanged = this.loaded
      && applied !== null
      && sameSourceList(previousSources, this.sources);
    if (unchanged && applied && applied.memo !== memo) {
      const prior = applied.memo;
      // A filter the last load never built would come from channels renamed
      // in place since then, so it cannot show what that load used; a key it
      // took instead still does.
      unchanged = prior.channels === null || applied.sources.every(source =>
        prior.bySource.has(filterSourceKey(source)))
        ? sameFilters(new Map(applied.sources.map(source =>
          [source.url, this.filterIn(prior, source)] as const)), filters)
        : sameKeys(prior, applied.sources, filters);
    }
    if (this.revision !== startRevision) return;
    // Equal filters: keep only the new memo, so the old channel list can go.
    this.applied = { memo, sources: this.sources };
    // Entering and leaving channel edit mode rebuilds the channel array to
    // reveal hidden entries, without changing which channels are eligible
    // or what they map to. Reloading on that would re-read the whole cached
    // guide, or start a second parse, for an identical filter.
    if (unchanged) return;
    const revision = ++this.revision;
    await mapSources(this.sources, source =>
      this.loadSource(source, revision, onDataPublished, signal, gate), !!gate);
    // Half loaded: the same sources must not pass for unchanged next time.
    if (signal?.aborted) this.applied = null;
    if (revision !== this.revision || signal?.aborted) return;
    this.publish(revision);
  }

  refresh(onDataPublished?: () => void, force = false, gate?: PlaybackGate): Promise<boolean> {
    const { signal } = this.jobsAbort;
    return this.enqueue(() => signal.aborted
      ? Promise.resolve(false)
      : this.runRefresh(onDataPublished, force, signal, gate));
  }

  private async runRefresh(
    onDataPublished: (() => void) | undefined,
    force = false,
    signal: AbortSignal,
    gate?: PlaybackGate,
  ): Promise<boolean> {
    const refreshIntervalMs = StorageService.getEpgRefreshIntervalMs();
    const idle = new Set<string>();
    for (const source of this.sources) {
      if (this.isIdle(source)) idle.add(source.url);
    }
    // Log each distinct idle set once; the source list is part of the key
    // so an account switch reports its own idle sources.
    const idleKey = idle.size
      ? `${Array.from(idle).sort().join(' ')}|${this.sources.map(s => s.url).join(' ')}`
      : '';
    if (idleKey !== this.lastIdleKey) {
      this.lastIdleKey = idleKey;
      log.info(
        'EPG sources with no eligible channels skipped',
        'event=epg.refresh.idle',
        `count=${String(idle.size)}`,
        `total=${String(this.sources.length)}`,
      );
    }
    const sourcesToRefresh = this.sources.filter((source) => {
      if (idle.has(source.url)) return false;
      const state = this.states.get(source.url);
      return force || !state || Date.now() >= this.refreshDueAt(state, refreshIntervalMs);
    });
    if (!sourcesToRefresh.length) return true;
    if (gate) await gate(signal);
    if (signal.aborted) return false;

    this.mappedChannelIds = this.collectMappedChannelIds();
    const startRevision = this.revision;
    const pending = this.prepareFilters(this.currentFilterMemo(), sourcesToRefresh);
    if (pending) {
      await pending;
      if (this.revision !== startRevision) return false;
    }
    const revision = ++this.revision;
    let first = true;
    const refreshed = await mapSources(sourcesToRefresh, async source => {
      if (gate && (!first || pending)) await gate(signal);
      first = false;
      if (signal.aborted || revision !== this.revision) return false;
      return this.fetchSource(source, this.filterFor(source), revision, onDataPublished, signal);
    }, !!gate);
    if (revision !== this.revision || signal?.aborted) return false;
    this.rebuildIndexes();
    this.loaded = this.sources.length > 0;
    this.mappingRevisionValue++;
    return refreshed.every(Boolean);
  }

  getNowPlaying(channelId: string): Programme | null {
    return this.getProgrammeAt(channelId, Date.now());
  }

  private pagedWindow(
    key: string, from: number, to: number, overlap: boolean, limit?: number, skip?: number,
  ): Programme[] | null {
    const raw = this.rawProgrammesOf(key);
    return raw?.runs instanceof CompactProgrammes && raw.runs.paged
      ? raw.runs.window(raw.id, raw.offsetMs, from, to, overlap, limit, skip) : null;
  }

  getProgrammeAt(channelId: string, timestamp: number): Programme | null {
    const rows = this.pagedWindow(channelId, timestamp, Math.floor(timestamp) + 1, true, 1);
    if (rows) return rows[0] ?? null;
    return this.getTimeIndex(channelId)?.currentAt(timestamp) ?? null;
  }

  getUpcoming(channelId: string, count = 5, after = Date.now()): Programme[] {
    return this.pagedWindow(channelId, Math.floor(after) + 1, Infinity, false, count)
      ?? this.getTimeIndex(channelId)?.upcomingAfter(after, count) ?? [];
  }

  getProgrammesStartingInRange(channelId: string, from: number, to: number): Programme[] {
    if (to <= from) return [];
    return this.pagedWindow(channelId, from, to, false)
      ?? this.getTimeIndex(channelId)?.startingInRange(from, to) ?? [];
  }

  getProgrammesIntersectingRange(channelId: string, from: number, to: number): Programme[] {
    if (to <= from) return [];
    return this.pagedWindow(channelId, from, to, true)
      ?? this.getTimeIndex(channelId)?.intersectingRange(from, to) ?? [];
  }

  // `ordinal`: which of the programmes starting then, in the guide's order.
  getProgrammeAtStart(channelId: string, timestamp: number, ordinal = 0): Programme | null {
    const rows = this.pagedWindow(channelId, timestamp, Math.floor(timestamp) + 1, false, 1, ordinal);
    if (rows) return rows[0] ?? null;
    return this.getTimeIndex(channelId)?.atStart(timestamp, ordinal) ?? null;
  }

  getSourceName(url: string): string | null {
    return this.states.get(url)?.data.sourceName?.trim() || null;
  }

  /** Whether the guide data for this channel carries program catch-up ids,
   *  so a program without one has none. A channel whose programs carry none
   *  at all is not trusted to: its ids may simply not have been kept. */
  catchupIdsKnown(channel: Channel): boolean {
    const url = this.getSourceUrl(channel);
    if (!url || this.states.get(url)?.catchupIdsKnown !== true) return false;
    const id = this.findChannelId(channel);
    const raw = id ? this.rawProgrammesOf(id) : undefined;
    return !!raw && raw.runs.carriesCatchupIds(raw.id);
  }

  getChannelIcon(channel: Channel, failed?: ReadonlySet<string>): string {
    const override = ChannelCustomizationService.overrideFor(channelKey(channel));
    const id = this.findBaseChannelId(channel, override);
    const icon = id && this.channelOf(id)?.icon;
    if (icon && !failed?.has(icon)) return icon;
    // Another applicable guide can carry the icon even without listings.
    const hasIcon = (key: string): boolean => {
      const src = this.channelOf(key)?.icon;
      return !!src && !failed?.has(src);
    };
    const fallback = matchGuideChannel(channel, override?.epgChannelId, {
      ...this.matchLookup,
      hasChannel: hasIcon,
      programmeKey: (url, channelId) => {
        const key = guideChannelKey(url, channelId);
        return hasIcon(key) ? key : null;
      },
    });
    return fallback ? this.channelOf(fallback)?.icon ?? '' : '';
  }

  getSourceUrl(channel: Channel): string | null {
    const channelId = this.findChannelId(channel);
    if (!channelId) return null;
    const separator = channelId.indexOf('::');
    if (separator < 0) return null;
    try {
      return decodeURIComponent(channelId.slice(0, separator));
    } catch {
      return null;
    }
  }

  findChannelId(channel: Channel, display = false): string | null {
    const override = ChannelCustomizationService.overrideFor(channelKey(channel));
    const baseId = this.findBaseChannelId(channel, override);
    const id = baseId ? this.applyChannelOffset(channel, baseId, override) : null;
    if (!display || (!channel.liveStreamId && !channel.catchupStreamId)) return id;
    const full = XtreamEpg.cached(channel, 'full')?.programmes;
    const short = XtreamEpg.cached(channel, 'short')?.programmes;
    if (!full?.length && !short?.length) return id;
    const xml = id ? this.getTimeIndex(id) : null;
    const offset = (override?.epgOffsetDeltaMinutes ?? 0) * 60000;
    const key = JSON.stringify(['xtream', channel.liveAccountId || channel.catchupAccountId || channel.playlistIds[0],
      channel.liveStreamId, channel.catchupStreamId, channelKey(channel)]);
    let entry = this.displayGuides.get(key);
    if (!entry || entry.xml !== xml || entry.full !== full || entry.short !== short || entry.offset !== offset) {
      const index = supplementGuide(xml, full ?? [], short ?? [], offset, Date.now());
      entry = { xml, full, short, offset, index };
      if (this.displayGuides.size >= CONFIG.XTREAM.EPG_CACHE_CHANNELS) {
        this.displayGuides.delete(this.displayGuides.keys().next().value as string);
      }
      this.displayGuides.set(key, entry);
    }
    return entry.index && entry.index !== xml ? key : id;
  }

  // A time shift copies programmes without touching their text, so a shifted
  // or per-channel-offset list still matches its cached source list.
  programmeCacheOrigin(channelId: string): ProgrammeCacheOrigin | null {
    const origin = this.originOf(channelId);
    const timestamp = origin?.state.cacheTimestamp;
    if (!origin || timestamp === undefined) return null;
    return { url: origin.url, id: origin.id, timestamp };
  }

  /** How far a guide channel's programmes are shifted from the cached guide's, in minutes. */
  programmeShiftMinutes(channelId: string): number {
    const derived = this.derivedEntries.get(channelId);
    return derived ? derived.shiftMinutes : this.sourceOffsetOf(channelId);
  }

  /** The epg-cache records the loaded guide came from, for the Search index prewarm. */
  getProgrammeCacheRecords(): Array<{ url: string; timestamp: number }> {
    const records: Array<{ url: string; timestamp: number }> = [];
    for (const source of this.sources) {
      if (usesPaging(source)) continue;
      const timestamp = this.states.get(source.url)?.cacheTimestamp;
      if (timestamp !== undefined) records.push({ url: source.url, timestamp });
    }
    return records;
  }

  /**
   * The guide sources for the worker's Search matching, each with the cache
   * record its loaded guide came from, or null when the worker cannot match
   * as this service does: no sources, or a loaded guide it cannot read.
   */
  searchGuideSources(): SearchGuideSource[] | null {
    if (!this.sources.length) return null;
    const sources: SearchGuideSource[] = [];
    for (const source of this.sources) {
      const state = this.states.get(source.url);
      const indexed = this.indexedSources.get(encodeURIComponent(source.url));
      if (!state && !indexed) {
        sources.push({ url: source.url, kind: source.kind, playlistIds: source.playlistIds, record: null });
        continue;
      }
      const timestamp = state?.cacheTimestamp;
      if (!state || indexed?.state !== state || timestamp === undefined || !state.cacheExact) return null;
      sources.push({
        url: source.url,
        kind: source.kind,
        playlistIds: source.playlistIds,
        record: { store: 'epg-cache', key: source.url, timestamp },
        ...(source.offsetMinutes ? { offsetMinutes: source.offsetMinutes } : {}),
      });
    }
    return sources;
  }

  /** The guide channel this service matches for `channel` before any offset, with its programme count. */
  searchMatchSample(channel: Channel): [string, number] {
    const override = ChannelCustomizationService.overrideFor(channelKey(channel));
    const baseId = this.findBaseChannelId(channel, override);
    return baseId ? [baseId, this.programmeCountOf(baseId)] : ['', 0];
  }

  getSourceOffsetMinutes(channel: Channel): number {
    const override = ChannelCustomizationService.overrideFor(channelKey(channel));
    const baseId = this.findBaseChannelId(channel, override);
    return baseId ? this.sourceOffsetOf(baseId) : 0;
  }

  private findBaseChannelId(channel: Channel, override: ChannelOverride | null): string | null {
    if (!this.sources.length) return this.findLegacyChannelId(channel);
    return matchGuideChannel(channel, override?.epgChannelId, this.matchLookup);
  }

  private readonly matchLookup: GuideMatchLookup = {
    sources: () => this.sources,
    hasChannel: key => !!this.channelOf(key),
    programmeKey: (url, id) => {
      const key = guideChannelKey(url, id);
      return this.programmeCountOf(key) ? key : null;
    },
    idsByName: (url, name) => (this.states.get(url)
      ? this.channelIdsByName.get(url)?.get(name) ?? []
      : undefined),
  };

  private applyChannelOffset(
    channel: Channel,
    baseId: string,
    override: ChannelOverride | null,
  ): string {
    const key = channelKey(channel);
    const previous = this.derivedOffsets.get(key);
    const deltaMinutes = override?.epgOffsetDeltaMinutes;
    const sourceMinutes = this.sourceOffsetOf(baseId);
    if (deltaMinutes === undefined || deltaMinutes === 0) {
      this.removeDerivedOffset(key, previous);
      return baseId;
    }
    const minutes = sourceMinutes + deltaMinutes;
    if (previous?.baseId === baseId && previous.minutes === minutes) return previous.id;
    this.removeDerivedOffset(key, previous);
    const source = this.rawProgrammesOf(baseId);
    if (!source) return baseId;
    const id = `${baseId}::channel:${encodeURIComponent(key)}`;
    const guideChannel = this.channelOf(baseId);
    this.derivedRevision++;
    this.derivedEntries.set(id, {
      channel: guideChannel,
      raw: { ...source, offsetMs: source.offsetMs + deltaMinutes * 60_000 },
      origin: this.originOf(baseId),
      shiftMinutes: minutes,
    });
    this.derivedOffsets.set(key, { id, baseId, minutes });
    return id;
  }

  private removeDerivedOffset(
    key: string,
    derived: { id: string } | undefined,
  ): void {
    if (!derived) return;
    this.derivedRevision++;
    this.derivedEntries.delete(derived.id);
    this.lookups.delete(derived.id);
    this.derivedOffsets.delete(key);
  }

  getMappingSearchEntries(channel: Channel): EpgMappingSearchEntry[] {
    const entries: EpgMappingSearchEntry[] = [];
    const sources = this.sources.filter(source => sourceAppliesToChannel(source, channel));
    for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex++) {
      const source = sources[sourceIndex];
      const state = this.states.get(source.url);
      if (!state) continue;
      const data = state.data;
      if (!state.mappingIndex) {
        state.mappingIndex = [];
        for (const id in data.channels) {
          const epgChannel = data.channels[id];
          state.mappingIndex.push({
            channelId: id,
            name: epgChannel.name,
            fields: [id, epgChannel.name, ...(epgChannel.aliases ?? [])]
              .map(value => value.toLowerCase()),
          });
        }
      }
      for (const entry of state.mappingIndex) {
        const candidateId = this.channelKey(source.url, entry.channelId);
        entries.push({
          id: candidateId,
          channelId: entry.channelId,
          name: entry.name,
          sourceName: data.sourceName?.trim() || `EPG ${String(sourceIndex + 1)}`,
          fields: entry.fields,
          sourceIndex,
        });
      }
    }
    return entries;
  }

  /**
   * Guide channels whose names are most alike `name`, best first, and whether
   * the best has the same name. The mapping-search worker answers this; the
   * page only when the worker fails.
   */
  getSimilarMappingCandidates(
    channel: Channel,
    name: string,
    limit: number,
    skipId = '',
  ): { candidates: EpgMappingCandidate[]; sameName: boolean } {
    const entries = this.getMappingSearchEntries(channel);
    const ranked = rankSimilar(
      entries.length,
      index => fieldShapes(entries[index].fields),
      name,
      limit,
      skipId ? index => entries[index].id === skipId : undefined,
    );
    return {
      candidates: ranked.map(({ index }) => {
        const entry = entries[index];
        return { id: entry.id, channelId: entry.channelId, name: entry.name, sourceName: entry.sourceName };
      }),
      sameName: ranked.length > 0 && ranked[0].score >= SAME_NAME,
    };
  }

  getLocalMappingCandidates(
    channel: Channel,
    query: string,
    limit?: number,
  ): EpgMappingCandidate[] {
    const normalized = query.trim().toLowerCase();
    const current = ChannelCustomizationService.overrideFor(channelKey(channel))?.epgChannelId;
    const candidates: Array<EpgMappingCandidate & { score: number }> = [];
    for (const entry of this.getMappingSearchEntries(channel)) {
        const selected = entry.id === current;
        let exact = false;
        let prefix = false;
        let position = -1;
        if (normalized) {
          for (const field of entry.fields) {
            const next = field.indexOf(normalized);
            if (next < 0) continue;
            if (position < 0 || next < position) position = next;
            if (next === 0) prefix = true;
            if (field === normalized) exact = true;
          }
          if (position < 0 && !selected) continue;
        }
        candidates.push({
          id: entry.id,
          channelId: entry.channelId,
          name: entry.name,
          sourceName: entry.sourceName,
          score: selected
            ? -1
            : normalized
            ? (exact ? 0 : prefix ? 100 : 200) + Math.max(0, position)
              + entry.sourceIndex * 1000
            : entry.sourceIndex * 1000,
        });
    }
    const sorted = candidates
      .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name)
        || a.channelId.localeCompare(b.channelId));
    const visible = limit === undefined ? sorted : sorted.slice(0, Math.max(0, limit));
    return visible.map(candidate => ({
        id: candidate.id,
        channelId: candidate.channelId,
        name: candidate.name,
        sourceName: candidate.sourceName,
      }));
  }

  private setSources(sources: EpgSource[]): void {
    const merged: EpgSource[] = [];
    for (const source of sources) {
      if (!source.url) continue;
      const existing = merged.find((item) => item.url === source.url);
      if (existing) {
        if (usesPaging(source) || usesPaging(existing)) existing.includesXtream = true;
        const globalManual =
          (existing.kind === 'manual' && existing.playlistIds.length === 0)
          || (source.kind === 'manual' && source.playlistIds.length === 0);
        if (globalManual) {
          existing.playlistIds = [];
        } else {
          for (const id of source.playlistIds) {
            if (!existing.playlistIds.includes(id)) existing.playlistIds.push(id);
          }
        }
        if (source.kind === 'manual') existing.kind = 'manual';
        if (source.offsetMinutes !== undefined) existing.offsetMinutes = source.offsetMinutes;
      } else {
        merged.push({ ...source, playlistIds: source.playlistIds.slice() });
      }
    }
    this.sources = merged;
    this.indexRevision++;
    const active = new Set(merged.map((source) => source.url));
    for (const url of this.states.keys()) {
      if (!active.has(url)) {
        this.states.delete(url);
        this.indexRevision++;
        this.channelIdsByName.delete(url);
      }
    }
  }

  private async loadSource(
    source: EpgSource,
    revision: number,
    onDataPublished?: () => void,
    signal?: AbortSignal,
    gate?: PlaybackGate,
  ): Promise<void> {
    if (signal && gate) await gate(signal);
    if (signal?.aborted || revision !== this.revision) return;
    let cached: CacheRestoreResult = 'missing';
    try {
      cached = await this.restoreCachedSource(source, revision);
    } catch (err) {
      log.warn('Cache read failed:', source.url, err);
    }
    if (cached === 'fresh') return;
    if (signal?.aborted) return;
    if (cached === 'stale') this.publish(revision, onDataPublished);
    if (signal && gate) await gate(signal);
    if (signal?.aborted || revision !== this.revision) return;
    const filter = this.filterFor(source);
    await this.fetchSource(source, filter, revision, onDataPublished, signal);
  }

  private async restoreCachedSource(
    source: EpgSource,
    revision: number,
  ): Promise<CacheRestoreResult> {
    if (revision !== this.revision) return 'missing';
    if (this.isIdle(source)) {
      this.states.delete(source.url);
      this.indexRevision++;
      this.channelIdsByName.delete(source.url);
      // Idle means its filter is empty; record that so a later load can
      // compare against it instead of reloading every source.
      const memo = this.currentFilterMemo();
      memo.bySource.set(filterSourceKey(source), {
        ...emptyFilter([]),
        key: new FilterKey(source, this.mappedIdsFor(memo, source)).digest(),
      });
      return 'missing';
    }
    const cached = await getCachedEpg(source.url);
    if (revision !== this.revision || !cached) return 'missing';
    const memo = this.currentFilterMemo();
    // Parsed with the very filter this playlist builds, so it needs no check.
    let trusted = false;
    if (cached.filter?.key !== undefined && memo.channels !== null) {
      const key = await this.filterKeyIn(memo, source);
      if (revision !== this.revision) return 'missing';
      trusted = key === cached.filter.key;
    }
    let filter: SourceFilter | null = null;
    let covered = true;
    let filtered = { data: cached.data, changed: false };
    if (!trusted) {
      const pending = this.prepareFilters(memo, [source]);
      if (pending) {
        await pending;
        if (revision !== this.revision) return 'missing';
      }
      filter = this.filterIn(memo, source);
      covered = covers(cached.filter, filter);
      filtered = filterParsedEpg(cached.data, filter);
    }
    // A refresh that found the guide unchanged kept the record and renewed this.
    const refreshedAt = cached.refreshedAt ?? cached.timestamp;
    const age = Date.now() - refreshedAt;
    const refreshIntervalMs = StorageService.getEpgRefreshIntervalMs();
    const hasTzField = 'tzOffsetMinutes' in cached.data;
    // Program catch-up ids are kept only for the channels whose URL needs
    // them; a trusted key means the same such channels as at the parse.
    const idsCovered = trusted || !filter || catchupIdsCovered(cached.filter, filter);
    const hasChannelCatalog = !cached.filter
      || cached.data.channelCatalogComplete === true;
    const state: SourceState = {
      data: filtered.data,
      timestamp: refreshedAt,
      needsRefresh: !hasTzField || !idsCovered || !hasChannelCatalog || !covered,
      catchupIdsKnown: idsCovered,
      cacheTimestamp: cached.timestamp,
      cacheExact: !filtered.changed,
      ...(covered && filter ? { filterKey: filter.key } : cached.filter?.key !== undefined
        ? { filterKey: cached.filter.key } : {}),
    };
    if (!await this.setState(source.url, state, revision)) return 'missing';
    const fresh = (refreshIntervalMs === null || age < refreshIntervalMs)
      && hasTzField
      && idsCovered
      && hasChannelCatalog
      && covered;
    if (fresh && !trusted && (filtered.changed || !filtersEqual(cached.filter, filter))) {
      const version = await setCachedEpg(
        source.url,
        filtered.data,
        serializeFilter(filter),
        filtered.changed ? Math.max(Date.now(), cached.timestamp + 1) : cached.timestamp,
        refreshIntervalMs,
        { refreshedAt },
      );
      if (version != null && revision === this.revision && this.states.get(source.url) === state) {
        state.cacheTimestamp = version;
        state.cacheExact = true;
      }
    }
    if (fresh) {
      log.info('Loaded cache:', source.url, '|', programmeRunsOf(filtered.data.programmes).ids().length,
        'channels with programmes, age', Math.round(age / 60000), 'min');
    }
    return fresh ? 'fresh' : 'stale';
  }

  private publish(revision: number, onPublished?: () => void): void {
    if (revision !== this.revision) return;
    this.rebuildIndexes();
    this.loaded = this.sources.length > 0;
    this.mappingRevisionValue++;
    onPublished?.();
  }

  private async fetchSource(
    source: EpgSource,
    filter = this.filterFor(source),
    revision = this.revision,
    onDataPublished?: () => void,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (revision !== this.revision || signal?.aborted) return false;
    if (filter && isEmptyFilter(filter)) {
      this.states.delete(source.url);
      this.indexRevision++;
      this.channelIdsByName.delete(source.url);
      return true;
    }
    const done = log.time(`fetch '${source.url}'`);
    let result: ParsedEpg | null = null;
    try {
      const retention = usesPaging(source)
        ? { paged: true, maxProgrammes: undefined }
        : { maxProgrammes: CONFIG.EPG.MAX_RETAINED_PROGRAMMES };
      const loaded = await fetchAndParseXMLTV(source.url, 120000, filter
        ? {
            channelIds: filter.ids,
            channelNames: filter.names,
            catchupIdChannelIds: filter.catchupIds,
            catchupIdChannelNames: filter.catchupNames,
            retainChannelCatalog: true,
            ...retention,
            pastWeight: CONFIG.EPG.RETAINED_PAST_WEIGHT,
          }
        : {
            ...retention,
            pastWeight: CONFIG.EPG.RETAINED_PAST_WEIGHT,
          }, true, signal);
      result = loaded.data;
      const { stats } = loaded;
      if (revision !== this.revision || signal?.aborted) {
        done();
        return false;
      }
      const programmeCount = stats.programmesKept;
      // An empty parse is usually a transient upstream response; neither cache
      // it nor let it replace programmes already loaded for this source.
      if (programmeCount === 0 && this.hasProgrammes(source.url)) {
        log.warn('EPG has 0 programmes — keeping the previous data:', source.url);
        done();
        return false;
      }
      // A feed cut off before </tv> holds only part of the guide, so it replaces
      // the guide loaded for the same filter only when that one has fewer
      // programmes still to air: an older fragment, or a whole guide gone stale.
      const current = this.states.get(source.url);
      if (stats.incomplete && current && this.hasProgrammes(source.url)
        && current.filterKey === filter?.key
        && !this.fuller(result, current)) {
        log.warn('EPG feed ended early; keeping the previous data', 'event=epg.feed.incomplete',
          'outcome=kept_previous', `kept=${String(programmeCount)}`);
        current.retryAfter = Date.now() + CONFIG.EPG.INCOMPLETE_RETRY_MS;
        done();
        return false;
      }
      // A truncated or cut-off parse is usable for this session, but it is not
      // the guide the filter asked for — so it is never cached as the answer.
      const truncated = stats.droppedBudget > 0 || stats.incomplete;
      // A guide the cache holds exactly that this one repeats; a guide that
      // moved on usually differs within its first channel.
      const unchangedFrom = !truncated && programmeCount > 0 && current?.cacheExact
        && current.cacheTimestamp !== undefined && current.filterKey === filter?.key
        && await sameEpgData(result, current.data, yieldToEventLoop, CONFIG.EPG.CACHE_DECODE_SLICE_MS)
        ? current.cacheTimestamp : undefined;
      if (revision !== this.revision || signal?.aborted) {
        done();
        return false;
      }
      const state: SourceState = {
        data: result,
        timestamp: Date.now(),
        // The same feed and selection truncate the same way again, so a
        // trimmed guide is fetched again only on its schedule or before the
        // hours it kept run out; a changed selection reloads it, and a
        // cut-off feed retries after INCOMPLETE_RETRY_MS.
        needsRefresh: false,
        catchupIdsKnown: true,
        ...(stats.incomplete ? { incomplete: true } : {}),
        ...(stats.droppedBudget > 0 && stats.keptUntil !== undefined ? { keptUntil: stats.keptUntil } : {}),
        ...(filter ? { filterKey: filter.key } : {}),
      };
      if (!await this.setState(source.url, state, revision)) {
        done();
        return false;
      }
      // A Search opened on publication can use the stored runs immediately.
      const publishAfterWrite = usesPaging(source) && !truncated && programmeCount > 0;
      if (onDataPublished && !publishAfterWrite) this.publish(revision, onDataPublished);
      log.info('Loaded', source.url, '|', Object.keys(result.channels).length, 'channels,',
        programmeCount, 'programmes', filter ? `(of ${String(stats.programmesSeen)} seen)` : '');
      if (stats.incomplete) {
        log.warn('EPG feed ended early; partial guide, not cached', 'event=epg.feed.incomplete',
          'outcome=partial', `kept=${String(programmeCount)}`);
      } else if (truncated) {
        // Caching it under the full filter would make `covers()` report the
        // gap as covered on the next boot, turning it permanent and silent.
        log.warn(
          'EPG hit its retention ceiling; partial guide, not cached',
          'event=epg.budget.exhausted',
          `kept=${String(programmeCount)}`,
          `dropped=${String(stats.droppedBudget)}`,
          'hint=hide the channels you do not watch',
        );
      } else if (programmeCount > 0) {
        const cachedAt = Math.max(Date.now(), (current?.cacheTimestamp ?? 0) + 1);
        // An unchanged guide keeps its record, so its version stays too.
        const version = await setCachedEpg(
          source.url,
          result,
          serializeFilter(filter),
          cachedAt,
          StorageService.getEpgRefreshIntervalMs(),
          { unchangedFrom },
        );
        if (version !== null) {
          state.cacheTimestamp = version;
          state.cacheExact = true;
          for (const listener of epgWriteListeners) listener(source.url);
        }
      } else {
        log.warn('EPG has 0 programmes — not caching:', source.url);
      }
      if (onDataPublished && publishAfterWrite) this.publish(revision, onDataPublished);
      done();
      // A trimmed guide is as whole as this selection allows; refreshDueAt
      // fetches it again before it runs out.
      return !stats.incomplete;
    } catch (err) {
      if (!signal?.aborted) log.error('Failed to load EPG:', source.url, err);
      done();
      return false;
    } finally {
      // Any path that skipped the cache write lets the worker drop its copy.
      releaseHeldRecord(result);
    }
  }

  // Whether `next` has more programmes still to air than `current`, or as many
  // when `current` is itself a partial guide.
  private fuller(next: ParsedEpg, current: SourceState): boolean {
    const now = Date.now();
    const toAir = (data: ParsedEpg): number => programmeRunsOf(data.programmes).endingAfter(now);
    const ahead = toAir(next) - toAir(current.data);
    return current.incomplete ? ahead >= 0 : ahead > 0;
  }

  // A partial guide waits out INCOMPLETE_RETRY_MS before an unforced refresh.
  private refreshDueAt(state: SourceState, intervalMs: number | null): number {
    if (state.retryAfter !== undefined && Date.now() < state.retryAfter) return state.retryAfter;
    if (state.incomplete) {
      const retryAt = state.timestamp + CONFIG.EPG.INCOMPLETE_RETRY_MS;
      return intervalMs === null ? retryAt : Math.min(retryAt, state.timestamp + intervalMs);
    }
    if (state.needsRefresh) return 0;
    const scheduled = intervalMs === null ? Number.POSITIVE_INFINITY : state.timestamp + intervalMs;
    if (state.keptUntil === undefined) return scheduled;
    // Before a trimmed guide runs out, even with refresh off, as a cut-off
    // one retries: it would otherwise go blank. Never sooner than
    // TRUNCATED_REFRESH_MIN_MS after its fetch.
    const runsOut = Math.max(
      state.keptUntil - CONFIG.EPG.TRUNCATED_REFRESH_LEAD_MS,
      state.timestamp + CONFIG.EPG.TRUNCATED_REFRESH_MIN_MS,
    );
    return Math.min(scheduled, runsOut);
  }

  private hasProgrammes(url: string): boolean {
    const data = this.states.get(url)?.data;
    return !!data && programmeRunsOf(data.programmes).hasAny();
  }

  // The state lands with its name index, so a lookup never sees one without
  // the other. False when a newer load or a reset took over meanwhile.
  private async setState(url: string, state: SourceState, revision: number): Promise<boolean> {
    const index = await buildNameIndexSliced(state.data.channels);
    if (revision !== this.revision) return false;
    this.states.set(url, state);
    this.indexRevision++;
    this.channelIdsByName.set(url, index);
    return true;
  }

  /**
   * The EPG ids the saved mappings point at, derived from the eligible
   * channels — a hidden channel must not pull its programmes back into the
   * filter through a mapping. Without a channel list nothing is filtered
   * anyway, so every saved mapping stands.
   */
  private collectMappedChannelIds(): string[] {
    const mapped = ChannelCustomizationService.epgChannelIds();
    // Nothing mapped is the common case, and it costs one sparse walk; only
    // a playlist that actually carries mappings pays for the key set.
    if (this.playlistChannels === null || !mapped.length) return mapped;
    const eligibleMappings = new Set<string>();
    for (const source of this.sources) {
      const eligibleChannels = new Set<string>();
      for (const channel of this.playlistChannels) {
        if (sourceAppliesToChannel(source, channel)) {
          eligibleChannels.add(channelKey(channel));
        }
      }
      for (const id of ChannelCustomizationService.epgChannelIdsFor(eligibleChannels)) {
        if (this.splitChannelKey(id)?.url === source.url) eligibleMappings.add(id);
      }
    }
    return [...eligibleMappings];
  }

  /**
   * Restrict parsing to the channels this source actually serves. Both the
   * tvg-id and the source-side name are allowed, so a feed the playlist matches
   * by name only still resolves in `findChannelId`.
   */
  private filterFor(source: EpgSource): SourceFilter | null {
    return this.filterIn(this.currentFilterMemo(), source);
  }

  private async filterKeyIn(memo: FilterMemo, source: EpgSource): Promise<string> {
    const sourceKey = filterSourceKey(source);
    const known = memo.bySource.get(sourceKey)?.key ?? memo.keys.get(sourceKey);
    if (known !== undefined) return known;
    const key = await filterKeySliced(source, memo.channels ?? [], this.mappedIdsFor(memo, source));
    memo.keys.set(sourceKey, key);
    return key;
  }

  private filterIn(memo: FilterMemo, source: EpgSource): SourceFilter | null {
    if (memo.channels === null) return null;
    const key = filterSourceKey(source);
    let filter = memo.bySource.get(key);
    if (!filter) {
      filter = buildFilter(source, memo.channels, this.mappedIdsFor(memo, source));
      memo.bySource.set(key, filter);
    }
    return filter;
  }

  // A boot asks for the same filter several times; each walk lowercases
  // every channel name, so reuse it until the channels or mappings change.
  private currentFilterMemo(): FilterMemo {
    const mapped = this.mappedChannelIds.join('\n');
    if (this.filterMemo.channels !== this.playlistChannels
        || this.filterMemo.mapped !== mapped) {
      this.filterMemo = {
        channels: this.playlistChannels,
        mapped,
        mappedIds: this.mappedChannelIds.slice(),
        bySource: new Map(),
        keys: new Map(),
      };
    }
    return this.filterMemo;
  }

  /** Builds `memo`'s missing filters for `sources` in slices that yield,
   *  or returns null when there was nothing large left to build. */
  private prepareFilters(memo: FilterMemo, sources: EpgSource[]): Promise<void> | null {
    const channels = memo.channels;
    if (channels === null) return null;
    if (channels.length <= FILTER_SYNC_MAX_CHANNELS) {
      for (const source of sources) this.filterIn(memo, source);
      return null;
    }
    const missing = sources.filter(source => !memo.bySource.has(filterSourceKey(source)));
    if (!missing.length) return null;
    return (async () => {
      for (const source of missing) {
        const key = filterSourceKey(source);
        if (memo.bySource.has(key)) continue;
        const filter = await buildFilterSliced(source, channels, this.mappedIdsFor(memo, source));
        memo.bySource.set(key, filter);
      }
    })();
  }

  private mappedIdsFor(memo: FilterMemo, source: EpgSource): string[] {
    const ids: string[] = [];
    for (const override of memo.mappedIds) {
      const mapped = this.splitChannelKey(override);
      if (mapped?.url === source.url) ids.push(mapped.id);
    }
    return ids;
  }

  // Whether `filterFor(source)` would be empty, without building it: this runs
  // on every refresh, including each time the guide opens.
  private isIdle(source: EpgSource): boolean {
    if (this.playlistChannels === null) return false;
    for (const channel of this.playlistChannels) {
      if ((channel.id || channel.name || channel.sourceName)
        && sourceAppliesToChannel(source, channel)) return false;
    }
    return !this.mappedChannelIds.some(id => this.splitChannelKey(id)?.url === source.url);
  }

  private rebuildIndexes(): void {
    // A load publishes as each source lands and once more at the end; the
    // final pass would rebuild every guide index from identical state.
    if (this.builtIndexRevision === this.indexRevision) return;
    this.builtIndexRevision = this.indexRevision;
    this.displayGuides.clear();
    // Snapshot each source instead of copying every channel into one keyed
    // map: a large guide made that the longest task of a load.
    this.indexedSources = new Map();
    this.derivedEntries.clear();
    this.guideRevisionValue++;
    this.lookups.clear();
    this.derivedOffsets.clear();
    this.tzOffsetMinutes = null;
    for (const source of this.sources) {
      const state = this.states.get(source.url);
      const data = state?.data;
      if (!state || !data) continue;
      if (this.tzOffsetMinutes === null && data.tzOffsetMinutes != null) {
        this.tzOffsetMinutes = data.tzOffsetMinutes;
      }
      this.indexedSources.set(encodeURIComponent(source.url), {
        source,
        state,
        offsetMs: (source.offsetMinutes ?? 0) * 60_000,
      });
    }
    const staleMappings = this.mappedChannelIds
      .filter(id => !this.channelOf(id)).length;
    if (staleMappings) {
      log.warn(
        'Saved EPG mappings no longer match loaded guide channels',
        'event=epg.mapping.stale',
        `count=${String(staleMappings)}`,
      );
    }
  }

  private getTimeIndex(channelId: string): EpgTimeIndex | null {
    const display = this.displayGuides.get(channelId);
    if (display) return display.index;
    const lookup = this.lookup(channelId);
    if (!lookup) return null;
    if (!lookup.index) lookup.index = new EpgTimeIndex(lookup.programmes);
    return lookup.index;
  }

  private lookup(key: string): ChannelLookup | null {
    const raw = this.rawProgrammesOf(key);
    if (!raw) return null;
    let lookup = this.lookups.get(key);
    if (lookup) this.lookups.delete(key);
    if (!lookup || !sameRaw(lookup.raw, raw)) {
      lookup = { raw, programmes: raw.runs.list(raw.id, raw.offsetMs), index: null };
    }
    this.lookups.set(key, lookup);
    if (this.lookups.size > CONFIG.EPG.CHANNEL_LOOKUP_CACHE_SIZE) {
      this.lookups.delete(this.lookups.keys().next().value as string);
    }
    return lookup;
  }

  private locate(key: string): { entry: IndexedSource; id: string } | null {
    const separator = key.indexOf('::');
    if (separator < 0) return null;
    const entry = this.indexedSources.get(key.slice(0, separator));
    return entry ? { entry, id: key.slice(separator + 2) } : null;
  }

  // Where the guide keeps the channel's list, and the offset it is served at.
  private rawProgrammesOf(key: string): RawChannel | undefined {
    const derived = this.derivedEntries.get(key);
    if (derived) return derived.raw;
    const at = this.locate(key);
    if (!at) return undefined;
    const runs = programmeRunsOf(at.entry.state.data.programmes);
    return runs.has(at.id) ? { runs, id: at.id, offsetMs: at.entry.offsetMs } : undefined;
  }

  private programmeCountOf(key: string): number {
    const raw = this.rawProgrammesOf(key);
    return raw ? raw.runs.count(raw.id) : 0;
  }

  private channelOf(key: string): EpgChannel | undefined {
    const derived = this.derivedEntries.get(key);
    if (derived) return derived.channel;
    const at = this.locate(key);
    return at ? ownValue(at.entry.state.data.channels, at.id) : undefined;
  }

  private originOf(key: string): ProgrammeOrigin | null {
    const derived = this.derivedEntries.get(key);
    if (derived) return derived.origin;
    const at = this.locate(key);
    if (!at || !programmeRunsOf(at.entry.state.data.programmes).has(at.id)) return null;
    return { url: at.entry.source.url, id: at.id, state: at.entry.state };
  }

  private sourceOffsetOf(key: string): number {
    if (this.derivedEntries.has(key)) return 0;
    const at = this.locate(key);
    return at && programmeRunsOf(at.entry.state.data.programmes).has(at.id)
      ? at.entry.source.offsetMinutes ?? 0
      : 0;
  }

  private channelKey(url: string, id: string): string {
    return guideChannelKey(url, id);
  }

  private splitChannelKey(key: string): { url: string; id: string } | null {
    return splitEpgChannelKey(key);
  }

  private findLegacyChannelId(channel: Channel): string | null {
    if (channel.id && this.rawProgrammesOf(channel.id)) return channel.id;
    if (!channel.name) return null;
    const name = channel.name.toLowerCase();
    let found: string | null = null;
    this.indexedSources.forEach((entry, prefix) => {
      if (found) return;
      const channels = entry.state.data.channels;
      for (const id in channels) {
        if (matchesChannelName(channels[id], name, '')) {
          found = `${prefix}::${id}`;
          return;
        }
      }
    });
    return found;
  }
}

const epgWriteListeners: Array<(url: string) => void> = [];

/** Called once a fetched guide is stored, after its cache record is known. */
export function onEpgCacheWritten(listener: (url: string) => void): () => void {
  epgWriteListeners.push(listener);
  return () => {
    const index = epgWriteListeners.indexOf(listener);
    if (index >= 0) epgWriteListeners.splice(index, 1);
  };
}

export const EpgService = new EpgServiceImpl();

function matchesChannelName(channel: EpgChannel, name: string, sourceName: string): boolean {
  const primary = channel.name.toLowerCase();
  if (primary === name || primary === sourceName) return true;
  return channel.aliases?.some((alias) => {
    const normalized = alias.toLowerCase();
    return normalized === name || normalized === sourceName;
  }) ?? false;
}

/**
 * Whether a cached parse still serves `wanted`. An unfiltered cache is a
 * superset of every filter, and a shrinking playlist stays covered, so only a
 * playlist that gained channels forces a refetch.
 */
function covers(cached: CachedEpgFilter | null | undefined, wanted: SourceFilter | null): boolean {
  if (!cached) return true;
  if (!wanted) return false;
  const ids = new Set(cached.ids);
  const names = new Set(cached.names);
  for (const id of wanted.ids) if (!ids.has(id)) return false;
  for (const name of wanted.names) if (!names.has(name)) return false;
  return true;
}

function sameSourceList(current: EpgSource[], next: EpgSource[]): boolean {
  if (current.length !== next.length) return false;
  for (let i = 0; i < current.length; i++) {
    if (current[i].url !== next[i].url) return false;
    if (usesPaging(current[i]) !== usesPaging(next[i])) return false;
    if (current[i].kind !== next[i].kind) return false;
    if ((current[i].offsetMinutes ?? 0) !== (next[i].offsetMinutes ?? 0)) return false;
  }
  return true;
}

function sameFilters(
  current: ReadonlyMap<string, SourceFilter | null>,
  next: ReadonlyMap<string, SourceFilter | null>,
): boolean {
  if (current.size !== next.size) return false;
  for (const [url, filter] of next) {
    if (!current.has(url)) return false;
    if (!sameFilter(current.get(url) ?? null, filter)) return false;
  }
  return true;
}

function sameKeys(
  prior: FilterMemo,
  priorSources: EpgSource[],
  next: ReadonlyMap<string, SourceFilter | null>,
): boolean {
  if (priorSources.length !== next.size) return false;
  return priorSources.every((source) => {
    const sourceKey = filterSourceKey(source);
    const key = prior.bySource.get(sourceKey)?.key ?? prior.keys.get(sourceKey);
    return key !== undefined && key === next.get(source.url)?.key;
  });
}

function sameFilter(current: SourceFilter | null, next: SourceFilter | null): boolean {
  if (!current || !next) return current === next;
  return sameSet(current.ids, next.ids) && sameSet(current.names, next.names)
    && sameSet(current.catchupIds, next.catchupIds) && sameSet(current.catchupNames, next.catchupNames);
}

function sameSet(current: ReadonlySet<string>, next: ReadonlySet<string>): boolean {
  if (current.size !== next.size) return false;
  for (const value of next) if (!current.has(value)) return false;
  return true;
}

function isEmptyFilter(filter: SourceFilter): boolean {
  return filter.ids.size === 0 && filter.names.size === 0;
}

function serializeFilter(filter: SourceFilter | null): CachedEpgFilter | null {
  return filter && {
    ids: [...filter.ids],
    names: [...filter.names],
    key: filter.key,
    ...(filter.catchupIds.size ? { catchupIds: [...filter.catchupIds] } : {}),
    ...(filter.catchupNames.size ? { catchupNames: [...filter.catchupNames] } : {}),
  };
}

/** Whether the cached guide kept the program catch-up ids `wanted` needs. */
function catchupIdsCovered(
  cached: CachedEpgFilter | null | undefined,
  wanted: SourceFilter,
): boolean {
  if (!wanted.catchupIds.size && !wanted.catchupNames.size) return true;
  // A guide parsed without a filter kept every id.
  if (!cached) return true;
  const ids = new Set(cached.catchupIds ?? []);
  const names = new Set(cached.catchupNames ?? []);
  for (const id of wanted.catchupIds) if (!ids.has(id)) return false;
  for (const name of wanted.catchupNames) if (!names.has(name)) return false;
  return true;
}

function filtersEqual(
  cached: CachedEpgFilter | null | undefined,
  wanted: SourceFilter | null,
): boolean {
  if (!cached || !wanted) return !cached && !wanted;
  if (cached.ids.length !== wanted.ids.size || cached.names.length !== wanted.names.size
    || (cached.catchupIds?.length ?? 0) !== wanted.catchupIds.size
    || (cached.catchupNames?.length ?? 0) !== wanted.catchupNames.size) {
    return false;
  }
  return cached.ids.every((id) => wanted.ids.has(id))
    && cached.names.every((name) => wanted.names.has(name))
    && (cached.catchupIds ?? []).every((id) => wanted.catchupIds.has(id))
    && (cached.catchupNames ?? []).every((name) => wanted.catchupNames.has(name));
}

function filterParsedEpg(
  data: ParsedEpg,
  filter: SourceFilter | null,
): { data: ParsedEpg; changed: boolean } {
  if (!filter) return { data, changed: false };
  const accepted = new Set(filter.ids);
  for (const id in data.channels) {
    const channel = data.channels[id];
    if (matchesAnyChannelName(channel, filter.names)) accepted.add(id);
  }

  const channels = data.channels;
  // A compact guide's subset shares its columns rather than copying them.
  const { programmes, changed } = programmeRunsOf(data.programmes).subset(accepted);
  return {
    data: changed ? {
      channels,
      programmes,
      channelCatalogComplete: data.channelCatalogComplete,
      sourceName: data.sourceName,
      tzOffsetMinutes: data.tzOffsetMinutes,
    } : data,
    changed,
  };
}

function matchesAnyChannelName(channel: EpgChannel, names: ReadonlySet<string>): boolean {
  if (names.has(channel.name.toLowerCase())) return true;
  return channel.aliases?.some((alias) => names.has(alias.toLowerCase())) ?? false;
}
