import {
  UNCATEGORIZED_GROUP,
  type Channel,
  type ChannelSourceFields,
  type ChannelGroupId,
  type EpgSource,
  type LastChannel,
  type ParsedPlaylist,
  type PlaylistEntry,
  type PlaylistTab,
} from '../types';
import { fetchAndParseM3U, stampCatchupClock } from '../parsers/m3u-loader';
import type { M3ULoadProgress } from '../parsers/m3u-loader';
import {
  xtreamPlaylistUrl,
  xtreamEpgUrl,
  xtreamCatchupSource,
  xtreamLiveUrl,
  resolveXtreamLiveOutput,
  type XtreamCredentials,
  type XtreamLiveOutput,
  xtreamCredentialsFromLiveUrl,
} from '../utils/xtream-url';
import { catchupYieldsToArchive, clearDerivedCatchup } from '../utils/catchup-url';
import {
  channelKey,
  channelUrlKey,
  bindRecordKeys,
  recordChannelKeys,
  fnv1a,
  stableStreamUrl,
  channelIdentityIndex,
  matchesChannelKey,
  channelExactStreamIdentity,
  channelExactStreamKey,
  channelStreamIdentity,
  channelStreamKey,
} from '../utils/channel';
import { createXtreamLiveStreamIdResolver, markSharedDirectSources } from '../utils/xtream-live-match';
import { createLogger } from '../utils/logger';
import { isWebOS } from '../utils/platform';
import { autoAccountInfo, noteConnectionLimit, requestXtreamConnectionLimits } from './connection-limits';
import { StorageService } from './storage-service';
import { addressStreamId, bindLiveChannel, originalKeys, ownedByOtherAccount } from './xtream-live-keys';
import { releaseHeldRecord } from './held-records';
import { LiveChannel, plainChannel } from './live-channel-block';
import { ChannelCustomizationService, groupKeyOf } from './channel-customization';
import {
  createXtreamClient,
  type XtreamLiveCatalogResult,
  type XtreamLiveCategory,
  type XtreamLiveStream,
} from './xtream-client';
import {
  cacheRecordRef,
  openCachedPlaylist,
  type CachedPlaylist,
  playlistCacheToken,
  scheduleCachedPlaylist,
  type CacheRecordRef,
} from './idb-cache';
import { isSourceEnabled, sourcesSignature } from '../utils/playlist';
import {
  filterLiveStreams,
  liveCategoryCounts,
  liveCategoryGroupFilter,
  newLiveCategoryIds,
  normalizeLiveCategoryFilter,
  type XtreamGroupNameFilter,
} from '../utils/xtream-category-filter';
import { liveParentalRequest, ParentalControlService } from './parental-control';
import type { XtreamCatchupCounts } from '../workers/tasks';

const log = createLogger('Playlist');

function logXtreamCatchup(counts: XtreamCatchupCounts): void {
  if (!counts.archived) return;
  log.info(
    'Xtream catch-up matching completed',
    'event=xtream.catchup.matched',
    `streams=${counts.streams}`,
    `archived=${counts.archived}`,
    `enabled=${counts.enabled}`,
    `unmatched=${counts.unmatched}`,
    `clock=${counts.clock}`,
    ...(counts.clockFailure ? [`clockFailure=${counts.clockFailure}`] : []),
  );
  if (counts.unmatched) {
    log.warn(
      'Xtream catch-up streams could not be matched',
      'event=xtream.catchup.unmatched',
      `channels=${counts.unmatched}`,
    );
  }
}

export interface PlaylistLoadProgress {
  sourceNumber: number;
  sourceCount: number;
  inputBytes: number;
  /** The source's size when its server reveals it. */
  totalBytes?: number;
  channelsProcessed: number;
  channelsKept: number;
}

export interface LiveCategoryNotice {
  playlistId: string;
  accountName: string;
  count: number;
}

interface PlaylistRefreshOptions extends PlaylistLoadOptions {
  accountReads?: ReturnType<typeof requestXtreamConnectionLimits>;
  preserveOnFailure?: boolean;
  /** The cached sources merged in place of fetching them. */
  base?: CachedSources;
  /** A newer load took over: stop downloading this one. */
  signal?: AbortSignal;
}

// What a cache holds of the sources it covers.
interface CachedSources {
  channels: Channel[];
  epgSources: EpgSource[];
  sourceIds: string[];
  failedSourceIds: string[];
  incompleteLiveSource: string | null;
  sharedDirectKeys?: string[];
  timestamp: number;
}

// Only the given sources' share; the list itself when every channel is theirs.
type EnabledSources = ReadonlyMap<string, readonly string[]>;

// TODO post v1.22.0: Retire the pending-key and migration paths with
// live-migration.ts, not bindLiveChannel.
// An incomplete merge must not expose a shared channel before its Xtream
// identity and the corresponding parental rules are known.
function liveKeyBinder(sources: PlaylistEntry[], cachedAt?: number, sharedDirectKeys?: string[]) {
  const account = sources.find(source => source.source === 'xtream' && source.xtream);
  if (!account) return null;
  const keys = StorageService.liveChannelKeys();
  const original = keys.pending?.accounts.find(entry => entry.id === account.id);
  const pending = new Set(original && (cachedAt === undefined || cachedAt !== original.checkedAt) ? keys.pending?.keys : []);
  const moves = new Map<string, string>();
  // Only confirmed matches can share preferences. The extra URL fallback
  // used by locks must never authorize a reset.
  const recordKeys = new Map<string, string[]>();
  const merged: Channel[] = [];
  const collecting = pending.size > 0;
  const shared = new Set(sharedDirectKeys);
  const disabledManual = collecting && StorageService.getPlaylists().some(
    source => source.source !== 'xtream' && !isSourceEnabled(source));
  let postponed = collecting;
  let reminderConflict = false;
  return {
    accountId: account.id,
    recordKeys,
    merged,
    shared,
    // Category filters and M3U omissions must not make a shared address unique.
    reserveShared(streams: XtreamLiveStream[]) {
      if (!collecting) return;
      for (const stream of streams) {
        if (!stream.directExactOnly) continue;
        const key = fnv1a(stableStreamUrl(stream.directSource));
        if (pending.has(key)) shared.add(key);
      }
    },
    collecting,
    defer: sources.length > 1 || collecting,
    bind(channels: Channel[], incomplete = false) {
      // A source edit during the download can invalidate the original snapshot.
      postponed = disabledManual || incomplete || (collecting && !StorageService.canMigrateLiveChannels(keys));
      const matches = new Map<string, string[]>();
      if (original && collecting) {
        const candidates = new Map<string, string | null>();
        shared.forEach(key => candidates.set(key, null));
        for (const ch of channels) {
          const belongs = ch.playlistIds.includes(account.id);
          if (!belongs || ch.playlistIds.length > 1 || ch.directExactOnly) {
            const reserved = channelUrlKey(ch);
            if (pending.has(reserved)) candidates.set(reserved, null);
          }
          if (!belongs || ch.directExactOnly) continue;
          // A verified portal path can restore access rules, but cannot authorize migration.
          const id = ch.liveStreamId || (postponed && addressStreamId(ch, account));
          if (!id) continue;
          const stable = 'xc:' + encodeURIComponent(account.id) + ':' + id;
          for (const old of originalKeys(ch, id, original, pending, keys.pending?.accounts)) {
            const previous = candidates.get(old);
            candidates.set(old, previous === undefined || previous === stable ? stable : null);
          }
        }
        // A reminder can expire without changing the cached playlist.
        for (const item of StorageService.getReminders()) {
          if (item.playlistIds?.length && !item.playlistIds.includes(account.id) && candidates.get(item.channelKey)) {
            candidates.delete(item.channelKey);
            reminderConflict = true;
          }
        }
        candidates.forEach((stable, old) => {
          if (!stable) return;
          if (postponed) {
            const list = matches.get(stable) ?? [];
            list.push(old);
            matches.set(stable, list);
            return;
          }
          moves.set(old, stable);
          pending.delete(old);
        });
      }
      matches.forEach((old, key) => recordKeys.set(key, old));
      for (const ch of channels) {
        const key = bindLiveChannel(ch, account, postponed ? pending : undefined, matches);
        if (!key) continue;
        if (postponed || ch.playlistIds.length > 1) bindRecordKeys(ch, matches.get(key));
        if (ch.playlistIds.length < 2 || ch.directExactOnly) continue;
        if (keys.pending && ownedByOtherAccount(ch.url, account.id, keys.pending.accounts)) continue;
        // A manual playlist merged into this row keeps its URL key even after migration.
        const old = channelUrlKey(ch);
        if (shared.has(old)) continue;
        const others = recordKeys.get(key) ?? [];
        if (!others.includes(old)) recordKeys.set(key, others.concat(old));
        merged.push(ch);
      }
    },
    // `checkedAt`: the timestamp the matched list is stored under, which spares
    // the next start from matching it again.
    finish(timestamp = cachedAt): Promise<void> | undefined {
      if (postponed || !original || !keys.pending || !collecting) return;
      const checkedAt = reminderConflict ? undefined : timestamp;
      if (!moves.size && original.checkedAt === checkedAt) return;
      const accounts = keys.pending.accounts.map(item => item === original ? { ...item, checkedAt } : item);
      const next = pending.size ? { pending: { accounts, keys: Array.from(pending) } } : {};
      if (!moves.size) {
        StorageService.saveLiveChannelKeys(next);
        return;
      }
      return StorageService.migrateLiveChannels(moves, next).then(() => {
        ChannelCustomizationService.reload();
        ParentalControlService.refreshLiveRules();
      });
    },
  };
}

function channelsOfSources(channels: Channel[], ids: EnabledSources): Channel[] {
  if (!channels.some(channel => channel.playlistIds.some(id => !ids.has(id)))) return channels;
  const kept: Channel[] = [];
  for (const channel of channels) {
    const sources = channel.playlistIds;
    const filtered = sources.length === 1 ? sources : sources.filter(id => ids.has(id));
    const playlistIds = filtered.length === 1 ? ids.get(filtered[0]) : filtered;
    if (!playlistIds?.length) continue;
    kept.push(copyForSources(channel, playlistIds));
  }
  return kept;
}

const sourceFields = [
  'id', 'name', 'logo', 'group', 'sourceGroups', 'tvgShift', 'channelNumber', 'radio', 'sourceAttributes', 'seekPreview',
  'catchup', 'catchupSource', 'catchupDays', 'catchupAccountId', 'catchupStreamId',
  'catchupDerived', 'catchupInherited', 'catchupCorrection', 'catchupTimeZone', 'catchupTimeOffsetMinutes',
] as const;

function originalFields(ch: Channel): ChannelSourceFields {
  if (ch.sourceName === undefined && ch.sourceGroup === undefined) return ch;
  return { ...plainChannel(ch), name: ch.sourceName ?? ch.name, group: ch.sourceGroup ?? ch.group };
}

function rememberVariant(row: Channel, playlistId: string, source: ChannelSourceFields): void {
  const first = originalFields(row);
  let fields: Partial<ChannelSourceFields> | undefined;
  function compare<K extends keyof ChannelSourceFields>(key: K): void {
    if (first[key] !== source[key]) (fields ??= {})[key] = source[key];
  }
  sourceFields.forEach(compare);
  if (fields) (row.sourceVariants ??= []).push({ playlistId, fields });
}

function copyForSources(channel: Channel, playlistIds: readonly string[]): Channel {
  const row = { ...plainChannel(channel), playlistIds };
  if (channel.sourceVariants) {
    const fieldsFor = (id: string) => channel.sourceVariants?.find(item => item.playlistId === id)?.fields;
    const original = originalFields(channel);
    row.name = original.name;
    row.group = original.group;
    delete row.sourceName;
    delete row.sourceGroup;
    delete row.groupKey;
    delete row.sourceVariants;
    Object.assign(row, fieldsFor(playlistIds[0]));
    for (let i = 1; i < playlistIds.length; i++) {
      rememberVariant(row, playlistIds[i], { ...plainChannel(channel), name: original.name, group: original.group, ...fieldsFor(playlistIds[i]) });
    }
  }
  if (row.liveAccountId && !playlistIds.includes(row.liveAccountId)) {
    delete row.liveAccountId;
    delete row.liveStreamId;
    delete row.xtreamDirect;
    delete row.directExactOnly;
  }
  if (row.catchupAccountId && !playlistIds.includes(row.catchupAccountId)) {
    delete row.catchupAccountId;
    delete row.catchupStreamId;
    delete row.catchupTimeZone;
    delete row.catchupTimeOffsetMinutes;
    if (row.catchup === 'xtream') {
      row.catchup = '';
      row.catchupSource = '';
      row.catchupDays = 0;
    }
  }
  return row;
}

function cachedRefreshState(cached: CachedPlaylist, ids: EnabledSources) {
  const state = cached.refreshState;
  const account = state?.incompleteLiveSource;
  return {
    failedSourceIds: state?.failedSourceIds.filter(id => ids.has(id)) ?? [],
    incompleteLiveSource: account && ids.has(account) ? account : null,
    sharedDirectKeys: state?.sharedDirectKeys,
  };
}

function epgSourcesOf(sources: EpgSource[], ids: EnabledSources): EpgSource[] {
  if (!sources.some(source => source.playlistIds.some(id => !ids.has(id)))) return sources;
  return sources
    .map(source => ({
      ...source,
      playlistIds: source.playlistIds.filter(id => ids.has(id)),
    }))
    .filter(source => source.playlistIds.length > 0);
}

export interface PlaylistLoadOptions {
  /** Background upload sync keeps a failed source's last usable channels. */
  retainFailedSources?: boolean;
  /** Shows channels as they arrive; called after each batch joins `channels`. */
  onChannels?: () => void;
}

function isErrorDocument(playlist: ParsedPlaylist): boolean {
  // A header-only M3U also reports no-channels, but is a valid empty list.
  return !playlist.channels.length && (playlist.format === 'unknown'
    || playlist.issues.some(issue => issue.code === 'orphan-extinf'
      || (issue.level === 'error' && issue.code !== 'no-channels')));
}

function usableDirectSource(value: string): string {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? value : '';
  } catch {
    return '';
  }
}

function xtreamLivePlaylist(
  credentials: XtreamCredentials,
  output: XtreamLiveOutput,
  categories: XtreamLiveCategory[],
  streams: XtreamLiveStream[],
): ParsedPlaylist {
  const categoryNames = new Map(categories.map(category => [category.id, category.name]));
  const adultCategories = new Set(categories.filter(category => category.isAdult).map(category => category.id));
  const channels: Channel[] = streams.map(stream => {
    const direct = usableDirectSource(stream.directSource);
    return {
      id: stream.epgChannelId || stream.streamId,
      name: stream.name || stream.streamId,
      logo: stream.icon,
      group: categoryNames.get(stream.categoryId) || UNCATEGORIZED_GROUP,
      url: direct || xtreamLiveUrl(credentials, stream.streamId, output),
      extras: null,
      playlistIds: [],
      catchup: '',
      catchupSource: '',
      catchupDays: 0,
      catchupStreamId: stream.streamId,
      liveStreamId: stream.streamId,
      ...(direct ? { xtreamDirect: true } : {}),
      ...(direct && stream.directExactOnly ? { directExactOnly: true } : {}),
      ...(stream.isAdult || adultCategories.has(stream.categoryId) || stream.categoryIds?.some(id => adultCategories.has(id))
        ? { sourceAttributes: { adult: '1' } } : {}),
    };
  });
  const groups = Array.from(new Set(channels.map(channel => channel.group)));
  return {
    channels,
    groups,
    epgUrl: '',
    epgUrls: [],
    headerAttributes: {},
    format: 'unknown',
    issues: [],
  };
}

export interface ChannelCacheSource {
  record: CacheRecordRef;
  length: number;
  selection: Uint32Array;
}

class PlaylistServiceImpl {
  /** Every parsed channel, hidden ones included. Edit mode reads this. */
  allChannels: Channel[] = [];
  /** Visible channels in effective (customized) order. Everything else reads this. */
  channels: Channel[] = [];
  // Customized channels before parental concealment; the EPG keeps covering
  // concealed channels so an unlock does not force a guide refetch.
  private unconcealedChannels: Channel[] = [];
  // Each `channels` entry's index in `allChannels`.
  private channelSourceIndices = new Uint32Array(0);
  groups: string[] = [];
  groupsRevision = 0;
  playlistTabs: PlaylistTab[] = [];
  epgSources: EpgSource[] = [];
  private indexMap = new Map<Channel, number>(); // channel -> global index, O(1) indexOf
  private channelsByGroup = new Map<string, Channel[]>();
  private channelsByPlaylist = new Map<string, Channel[]>();
  private channelsByPlaylistGroup = new Map<string, Map<string, Channel[]>>();
  private groupsByPlaylist = new Map<string, string[]>();
  private groupKeyByDisplay = new Map<string, string>();
  private derivedGroups = new Set<string>();
  private derivedPlaylistGroups = new Map<string, Set<string>>();
  // The playlist owning every indexed channel: undefined before the first
  // channel, null once a second playlist shows up.
  private derivedSole: string | null | undefined = undefined;
  private derivedGroupsSize = -1;
  // Channels sharing a key (one URL with other headers or DRM), in order.
  private channelsByKey: Map<string, Channel[]> | null = null;
  private recordKeys = new Map<string, string[]>();
  private sourceSignature = '';
  private indexedChannels: Channel[] | null = null;
  private indexedChannelCount = -1;
  private includeHidden = false;
  private failedSourceIds = new Set<string>();
  private incompleteLiveSource: string | null = null;
  private confirmedCatalog = false;
  private liveCategoryNotices: LiveCategoryNotice[] = [];
  private refreshTimestamp: number | null = null;
  // A load showing channels as they arrive; null once it ends.
  private progressive: { generation: number } | null = null;
  private progressiveGeneration = 0;
  // Only the latest load counts: one it replaced may run on until its
  // source times out, but no longer changes `channels`.
  private loadCount = 0;
  private latestLoadSettled = true;
  private loadAbort: AbortController | null = null;
  private loadedOnce = false;
  // A progressive load cleared the list and has not put a whole one back.
  private listPartial = false;

  /** True while a load is still adding channels to `channels`. */
  get loading(): boolean {
    return this.progressive !== null;
  }

  /** True once `channels` holds a whole playlist that no load is replacing. */
  get complete(): boolean {
    return this.loadedOnce && !this.listPartial && this.latestLoadSettled && !this.loading;
  }

  hasLiveCategoryNotices(): boolean {
    return this.currentLiveCategoryNotices().length > 0;
  }

  /** New-category notices from the latest load, each returned once. */
  takeLiveCategoryNotices(): LiveCategoryNotice[] {
    const notices = this.currentLiveCategoryNotices();
    this.liveCategoryNotices = this.liveCategoryNotices
      .filter(notice => !notices.includes(notice));
    return notices;
  }

  // A queued notice goes stale once its account is removed, disabled,
  // re-pointed, no longer hides new categories, or has been reviewed. An
  // account the avatar has not selected keeps its notice for later.
  private currentLiveCategoryNotices(): LiveCategoryNotice[] {
    if (!this.liveCategoryNotices.length) return [];
    const playlists = StorageService.getPlaylists();
    this.liveCategoryNotices = this.liveCategoryNotices.filter((notice) => {
      const pl = playlists.find(entry => entry.id === notice.playlistId);
      if (!pl || pl.source !== 'xtream' || !isSourceEnabled(pl)) return false;
      if (normalizeLiveCategoryFilter(pl.xtream?.liveCategories)?.mode !== 'include') return false;
      const snapshot = StorageService.getLiveCategorySnapshot(pl.id);
      return !!snapshot && snapshot.announcedIds.length > 0;
    });
    if (!this.liveCategoryNotices.length) return this.liveCategoryNotices;
    const loaded = new Set(StorageService.getLoadedPlaylists().map(pl => pl.id));
    return this.liveCategoryNotices.filter(notice => loaded.has(notice.playlistId));
  }

  private recordLiveCategories(
    pl: { id: string; name: string; url: string },
    filter: ReturnType<typeof normalizeLiveCategoryFilter>,
    currentIds: readonly string[],
    nextCounts?: Record<string, number>,
  ): void {
    const previous = StorageService.getLiveCategorySnapshot(pl.id);
    // The name-match fallback knows the categories but not their channels.
    const counts = nextCounts ?? previous?.counts ?? {};
    // A missing snapshot (first load, or lost data) treats today's catalog as
    // known, so only categories added after this point are announced.
    const knownIds = previous ? previous.knownIds : currentIds.slice();
    const baseline = { knownIds, announcedIds: previous?.announcedIds ?? [], counts };
    const newIds = newLiveCategoryIds(filter, baseline, currentIds);
    const announced = new Set(baseline.announcedIds);
    const unannounced = newIds.filter(id => !announced.has(id));
    const next = {
      knownIds,
      announcedIds: baseline.announcedIds.concat(unannounced),
      counts,
    };
    if (JSON.stringify(previous) !== JSON.stringify(next)) {
      StorageService.setLiveCategorySnapshot(pl.id, next);
    }
    if (unannounced.length) {
      log.info(
        'Xtream Live categories added',
        'event=xtream.category_filter.new',
        `count=${String(unannounced.length)}`,
      );
      this.liveCategoryNotices.push({
        playlistId: pl.id,
        accountName: pl.name || pl.url,
        count: unannounced.length,
      });
    }
  }

  hasFailedSource(playlistIds: readonly string[]): boolean {
    return playlistIds.some(id => this.failedSourceIds.has(id));
  }

  mayRecoverLiveKey(key: string): boolean {
    if (this.incompleteLiveSource && key.startsWith('xc:' + encodeURIComponent(this.incompleteLiveSource) + ':')) return true;
    if (!this.incompleteLiveSource && !this.failedSourceIds.size
      && !StorageService.getPlaylists().some(source => source.source !== 'xtream' && !isSourceEnabled(source))) return false;
    const { pending } = StorageService.liveChannelKeys();
    return !!pending?.keys.includes(key);
  }


  get allSourcesDisabled(): boolean {
    const sources = StorageService.getPlaylists();
    return sources.length > 0 && !sources.some(isSourceEnabled);
  }

  getNextRefreshDelayMs(intervalMs: number): number {
    if (this.refreshTimestamp === null) return 0;
    return Math.max(0, this.refreshTimestamp + intervalMs - Date.now());
  }

  /**
   * Clear all in-memory state. Called when the user removes every configured
   * playlist so stale channels do not survive navigation back to the channel
   * list view.
   */
  reset(): void {
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.loadCount++;
    this.latestLoadSettled = true;
    // No playlist is a whole list too: its reminders' channels are gone.
    this.loadedOnce = true;
    this.listPartial = false;
    this.incompleteLiveSource = null;
    this.sourceSignature = '';
    this.confirmedCatalog = false;
    this.recordKeys.clear();
    this.failedSourceIds.clear();
    this.refreshTimestamp = null;
    this.progressive = null;
    this.allChannels = [];
    this.channels = [];
    this.unconcealedChannels = [];
    this.channelSourceIndices = new Uint32Array(0);
    this.groups = [];
    this.groupsRevision++;
    this.playlistTabs = [];
    this.epgSources = [];
    this.indexMap = new Map();
    this.channelsByGroup = new Map();
    this.channelsByPlaylist = new Map();
    this.channelsByPlaylistGroup = new Map();
    this.groupsByPlaylist = new Map();
    this.groupKeyByDisplay = new Map();
    this.channelsByKey = null;
    this.indexCustomGroups();
    this.indexedChannels = null;
    this.indexedChannelCount = -1;
  }

  async load(
    onProgress?: (progress: PlaylistLoadProgress) => void,
    options: PlaylistLoadOptions = {},
  ): Promise<Channel[]> {
    const load = ++this.loadCount;
    this.latestLoadSettled = false;
    // The load this one replaces stops downloading.
    this.loadAbort?.abort();
    this.progressive = null;
    const abort = new AbortController();
    this.loadAbort = abort;
    try {
      const channels = await this.loadChannels(onProgress, options, abort.signal);
      if (load === this.loadCount) this.loadedOnce = true;
      return channels;
    } finally {
      if (load === this.loadCount) this.latestLoadSettled = true;
    }
  }

  private async loadChannels(
    onProgress: ((progress: PlaylistLoadProgress) => void) | undefined,
    options: PlaylistLoadOptions,
    signal: AbortSignal,
  ): Promise<Channel[]> {
    const enabledSources = StorageService.getLoadedPlaylists();
    const accountReads = isWebOS() ? requestXtreamConnectionLimits(enabledSources) : undefined;
    const enabledIds = new Map(enabledSources.map(source => [source.id, [source.id]] as const));
    if (!enabledIds.size) {
      this.reset();
      this.logLoadCompleted('none', 0, 0);
      return [];
    }
    // Boot from an expired cache too; App schedules the overdue refresh in the
    // background instead of blocking startup on a full download.
    const load = this.loadCount;
    const refreshOptions = { ...options, signal, accountReads };
    const xtream = enabledSources.find(source => source.source === 'xtream');
    const cached = await openCachedPlaylist(null, xtream?.id);
    if (signal.aborted) return this.channels;
    // Saved while another Xtream account was selected: only the one selected
    // now is fetched.
    const missing = cached?.sourceIds
      ? enabledSources.filter(source => !cached.sourceIds!.includes(source.id))
      : [];
    if (cached && missing.length) {
      const covered = enabledSources.filter(source => cached.sourceIds!.includes(source.id));
      // A full refresh lists sources in Settings order, so only a trailing
      // gap can be merged after the cached part.
      const lastCovered = covered.length ? enabledSources.indexOf(covered[covered.length - 1]) : -1;
      const mergeable = lastCovered >= 0 && lastCovered < enabledSources.indexOf(missing[0]);
      log.info('Cached playlist lacks a loaded source', 'event=playlist.cache.partial',
        `missing=${String(missing.length)}`, `reuse=${String(mergeable)}`);
      if (!mergeable) return this.refresh(onProgress, refreshOptions);
      const base = await this.readCachedSources(cached, enabledIds);
      if (load !== this.loadCount) return this.channels;
      if (base) return this.refresh(onProgress, { ...refreshOptions, base });
      log.info('Cached playlist unreadable — refreshing from network');
      return this.refresh(onProgress, refreshOptions);
    }
    if (cached) {
      const fromCache = await this.loadCached(cached, enabledIds, onProgress, options, signal);
      if (fromCache) return fromCache;
      // A newer load took over, perhaps after clearing the cache under this one.
      if (load !== this.loadCount) return this.channels;
      log.info('Cached playlist unreadable — refreshing from network');
      return this.refresh(onProgress, refreshOptions);
    }
    log.info('Cache miss — refreshing from network');
    return this.refresh(onProgress, refreshOptions);
  }

  private async readCachedSources(
    cached: CachedPlaylist,
    enabledIds: EnabledSources,
  ): Promise<CachedSources | null> {
    const channels = await cached.readChannels();
    if (!channels) return null;
    return {
      // A copy: the merge adds to it, and the read list is the cache record's.
      channels: channelsOfSources(channels, enabledIds).slice(),
      epgSources: epgSourcesOf(cached.epgSources, enabledIds),
      sourceIds: cached.sourceIds!.filter(id => enabledIds.has(id)),
      ...cachedRefreshState(cached, enabledIds),
      timestamp: cached.timestamp,
    };
  }

  // Shows the cached channels a chunk at a time when asked to. Null when a
  // chunk was unreadable; the cache then counts as missing.
  private async loadCached(
    cached: CachedPlaylist,
    enabledIds: EnabledSources,
    onProgress: ((progress: PlaylistLoadProgress) => void) | undefined,
    options: PlaylistLoadOptions,
    signal: AbortSignal,
  ): Promise<Channel[] | null> {
    // The source signature already rules out a disabled source; the ids
    // guard a hash collision and older records without them.
    const sourcesStillEnabled = !!cached.sourceIds
      && cached.sourceIds.every(id => enabledIds.has(id));
    const enabledOnly = (chunk: Channel[]): Channel[] =>
      sourcesStillEnabled ? chunk : channelsOfSources(chunk, enabledIds);
    // A progressive load still running must not add to the cached list.
    this.progressive = null;
    const progressive = options.onChannels ? this.beginProgressive() : null;
    if (progressive) options.onChannels?.();
    const parts: Channel[][] = [];
    const bindKeys = liveKeyBinder(StorageService.getLoadedPlaylists(), cached.timestamp, cached.refreshState?.sharedDirectKeys);
    let filtered = false;
    let read = 0;
    let kept = 0;
    let all: Channel[] | null;
    try {
      all = await cached.readChannels((chunk) => {
        if (signal.aborted) return false;
        const part = enabledOnly(chunk);
        if (!bindKeys?.collecting) bindKeys?.bind(part);
        if (part !== chunk) filtered = true;
        parts.push(part);
        read += chunk.length;
        kept += part.length;
        if (!progressive) return true;
        if (this.progressive !== progressive) return false;
        if (!bindKeys?.collecting) this.appendProgressive(progressive, part);
        onProgress?.({
          sourceNumber: 1,
          sourceCount: 1,
          inputBytes: read,
          totalBytes: cached.channelCount,
          channelsProcessed: read,
          channelsKept: kept,
        });
        options.onChannels?.();
        return true;
      });
    } catch (err) {
      if (progressive && this.progressive === progressive) this.progressive = null;
      throw err;
    }
    // reset(), another cache hit, or a newer load took over while this one read.
    if (signal.aborted || (progressive && this.progressive !== progressive)) return this.channels;
    if (!all) {
      if (progressive) this.progressive = null;
      return null;
    }
    this.listPartial = false;
    const state = cachedRefreshState(cached, enabledIds);
    this.failedSourceIds = new Set(state.failedSourceIds);
    this.refreshTimestamp = cached.timestamp;
    this.incompleteLiveSource = state.incompleteLiveSource;
    const deferMigration = !!this.incompleteLiveSource || this.failedSourceIds.size > 0;
    const final = filtered ? ([] as Channel[]).concat(...parts) : all;
    if (bindKeys?.collecting) bindKeys.bind(final, deferMigration);
    const adopted = progressive ? this.endProgressive(progressive, final, !bindKeys?.merged.length) : false;
    const migration = bindKeys?.finish();
    if (migration) {
      await migration;
      if (signal.aborted) return this.channels;
    }
    this.allChannels = final;
    this.bindRecords(bindKeys);
    this.sourceSignature = sourcesSignature(StorageService.getLoadedPlaylists());
    this.confirmedCatalog = !this.incompleteLiveSource;
    this.epgSources = sourcesStillEnabled
      ? cached.epgSources
      : epgSourcesOf(cached.epgSources, enabledIds);
    log.info('Cache hit:', this.allChannels.length, 'channels,', this.epgSources.length, 'epg sources');
    if (!adopted) this.applyCustomization();
    this.buildPlaylistTabs();
    if (progressive && bindKeys?.collecting) options.onChannels?.();
    this.logLoadCompleted('cache', enabledIds.size, 0);
    return this.channels;
  }

  async refresh(
    onProgress?: (progress: PlaylistLoadProgress) => void,
    options: PlaylistRefreshOptions = {},
  ): Promise<Channel[]> {
    // beginProgressive() runs before the first await, so it takes this number.
    const generation = options.onChannels && !options.preserveOnFailure
      ? this.progressiveGeneration + 1
      : -1;
    try {
      return await this.refreshSources(onProgress, options);
    } catch (err) {
      // Its progressive load ends here, or `loading` would stay true.
      if (this.progressive?.generation === generation) this.progressive = null;
      // Stopped for a newer load, which owns the channels now.
      if (options.signal?.aborted) return this.channels;
      throw err;
    }
  }

  // The live format a source's listed channels have. The first few addresses
  // tell it, and a list of direct ones has none.
  private listedLiveOutput(playlistId: string): XtreamLiveOutput | undefined {
    let read = 0;
    for (const channel of this.allChannels) {
      if (!channel.playlistIds.includes(playlistId)) continue;
      const live = xtreamCredentialsFromLiveUrl(channel.url);
      if (live) return live.output;
      if (++read === 50) break;
    }
    return undefined;
  }

  private async refreshSources(
    onProgress: ((progress: PlaylistLoadProgress) => void) | undefined,
    options: PlaylistRefreshOptions,
  ): Promise<Channel[]> {
    const done = log.time('refresh');
    const cacheToken = playlistCacheToken();
    const playlists = StorageService.getLoadedPlaylists();
    const accountReads = options.accountReads ?? (isWebOS() ? requestXtreamConnectionLimits(playlists) : undefined);
    if (!playlists.length) {
      log.info('No playlist sources enabled');
      this.reset();
      this.logLoadCompleted('none', 0, 0);
      done();
      return [];
    }

    const { base, signal } = options;
    const bindKeys = liveKeyBinder(playlists, undefined, base?.sharedDirectKeys);
    const signature = sourcesSignature(playlists);
    const canKeep = bindKeys && signature === this.sourceSignature && this.confirmedCatalog && this.allChannels.length > 0;
    const sources = base
      ? playlists.filter(pl => !base.sourceIds.includes(pl.id))
      : playlists;
    // The formats of accounts on Auto, read before a progressive load lets the list go.
    const listedOutputs = new Map<string, XtreamLiveOutput | undefined>();
    for (const pl of sources) {
      if (pl.xtream?.liveOutput === 'auto') listedOutputs.set(pl.id, this.listedLiveOutput(pl.id));
    }
    const progressive = options.onChannels && !options.preserveOnFailure && !canKeep
      ? this.beginProgressive()
      : null;
    // The list the load replaces is gone now.
    if (progressive) options.onChannels?.();
    if (progressive && base && !bindKeys?.defer) {
      bindKeys?.bind(base.channels);
      this.appendProgressive(progressive, base.channels);
      options.onChannels?.();
    }
    let allChannels: Channel[] = base ? base.channels : [];
    let byUrl: Map<string, Channel> | null = null;
    const streamIndex = (): Map<string, Channel> => {
      if (!byUrl) {
        byUrl = new Map();
        for (const ch of allChannels) byUrl.set(channelExactStreamIdentity(ch), ch);
      }
      return byUrl;
    };
    const mergeChannel = (ch: Channel, source: readonly [string]): boolean => {
      const identity = channelExactStreamIdentity(ch);
      const index = streamIndex();
      const existing = index.get(identity);
      if (existing) {
        if (source[0] === bindKeys?.accountId && ch.liveStreamId) {
          if (ch.xtreamDirect) existing.xtreamDirect = true;
          if (ch.directExactOnly) existing.directExactOnly = true;
          // A manual source can arrive first, including for a catalog-only direct URL.
          Object.defineProperty(existing, 'liveStreamId', {
            value: ch.liveStreamId, enumerable: true, configurable: true, writable: true,
          });
        }
        // One row in All, but still visible in each source's own tab.
        if (!existing.playlistIds.includes(source[0])) {
          rememberVariant(existing, source[0], originalFields(ch));
          existing.playlistIds = existing.playlistIds.concat(source);
        }
        return false;
      }
      ch.playlistIds = source;
      index.set(identity, ch);
      allChannels.push(ch);
      return true;
    };
    const epgSources: EpgSource[] = base
      ? base.epgSources.map(source => ({ ...source, playlistIds: source.playlistIds.slice() }))
      : [];
    let loadedSources = 0;
    const failedSourceIds = new Set(base?.failedSourceIds);
    const retainFailures = options.retainFailedSources || options.preserveOnFailure;
    let incompleteLiveSource = base?.incompleteLiveSource ?? null;
    let completedProcessed = 0;
    let completedKept = 0;
    const addEpgSource = (url: string, playlistId: string, kind: EpgSource['kind']): void => {
      const existing = epgSources.find((source) => source.url === url);
      if (existing) {
        if (!existing.playlistIds.includes(playlistId)) existing.playlistIds.push(playlistId);
        return;
      }
      epgSources.push({ url, playlistIds: [playlistId], kind });
    };
    const retainSource = (ids: readonly [string]): void => {
      const id = ids[0];
      releaseHeldRecord(allChannels);
      for (const ch of this.allChannels) {
        if (ch.playlistIds.includes(id)) mergeChannel(copyForSources(ch, ids), ids);
      }
      for (const epg of this.epgSources) {
        if (epg.playlistIds.includes(id)) addEpgSource(epg.url, id, epg.kind);
      }
    };
    // A sibling may have failed on first load even though this account was confirmed.
    const hasConfirmedLive = (id: string): boolean => this.incompleteLiveSource !== id
      && (canKeep || this.allChannels.some(ch => ch.playlistIds.includes(id)));
    const failSource = (ids: readonly [string]): void => {
      failedSourceIds.add(ids[0]);
      if (!retainFailures) return;
      if (options.preserveOnFailure && ids[0] === bindKeys?.accountId) {
        incompleteLiveSource = hasConfirmedLive(ids[0]) ? null : ids[0];
      }
      // Wait for the first success before copying a possibly large offline list.
      if (!options.preserveOnFailure || loadedSources) retainSource(ids);
    };

    for (let playlistIndex = 0; playlistIndex < sources.length; playlistIndex++) {
      // A newer load took over: the rest of this one would be thrown away.
      if ((progressive && this.progressive !== progressive) || signal?.aborted) break;
      const pl = sources[playlistIndex];
      const load = playlistIndex + 1;
      const source = pl.source === 'xtream' ? 'xtream' : 'm3u';
      const sourceStarted = Date.now();
      const sourceEpgStart = epgSources.length;
      let sourceProcessed = 0;
      let sourceKept = 0;
      log.info(
        'Playlist source load started',
        'event=playlist.source.load.started',
        `load=${String(load)}`,
        `source=${source}`,
      );
      // Tag channels by the playlist's stable id, not its name or position, so
      // two playlists sharing a name/URL stay distinct and deleting/reordering
      // one never re-points another's channels.
      const plKey = pl.id;
      const playlistIds = [plKey] as const;
      // Use the Player API catalog to identify Live entries, but keep get.php as
      // the channel source so provider ordering, headers, URLs, and metadata survive.
      let fetchUrl = pl.url;
      let xtreamCredentials: XtreamCredentials | null = null;
      let xtreamOutput: XtreamLiveOutput = 'ts';
      let xtreamStreams: XtreamLiveStream[] | undefined;
      let xtreamReferences: XtreamLiveStream[] | undefined;
      let xtreamCatalogAvailable = false;
      let xtreamGroupFilter: XtreamGroupNameFilter | undefined;
      const categoryFilter = pl.source === 'xtream'
        ? normalizeLiveCategoryFilter(pl.xtream?.liveCategories)
        : undefined;
      if (pl.source === 'xtream' && pl.xtream) {
        const credentials = { baseUrl: pl.url, ...pl.xtream };
        xtreamCredentials = credentials;
        const client = createXtreamClient(credentials);
        let allowedOutputFormats: string[] = [];
        if (pl.xtream.liveOutput === 'auto') {
          const info = await (accountReads ? autoAccountInfo(pl, accountReads, signal) : client.getAccountInfo(signal));
          if (signal?.aborted) break;
          allowedOutputFormats = info?.allowedOutputFormats ?? [];
          // A failed check should not switch the format of a working stream.
          const listed = listedOutputs.get(pl.id);
          if (!allowedOutputFormats.length && listed) allowedOutputFormats = [listed];
        }
        xtreamOutput = resolveXtreamLiveOutput(pl.xtream.liveOutput, allowedOutputFormats);
        const catalogStarted = Date.now();
        log.info(
          'Xtream Live catalog load started',
          'event=xtream.live_catalog.started',
          `load=${String(load)}`,
          'endpoint=get_live_streams',
        );
        let liveCatalog: XtreamLiveCatalogResult;
        try {
          liveCatalog = await client.getLiveStreamsResult(signal);
        } catch (err) {
          if (signal?.aborted) break;
          throw err;
        }
        xtreamCatalogAvailable = liveCatalog.available;
        if (!liveCatalog.available) incompleteLiveSource = plKey;
        xtreamStreams = liveCatalog.streams;
        markSharedDirectSources(xtreamStreams);
        bindKeys?.reserveShared(xtreamStreams);
        log[liveCatalog.available ? 'info' : 'warn'](
          'Xtream Live catalog load completed',
          'event=xtream.live_catalog.completed',
          `load=${String(load)}`,
          `available=${liveCatalog.available ? '1' : '0'}`,
          `items=${String(liveCatalog.streams.length)}`,
          `elapsedMs=${String(Date.now() - catalogStarted)}`,
        );
        if (!liveCatalog.available && options.preserveOnFailure && hasConfirmedLive(plKey)) {
          failSource(playlistIds);
          continue;
        }
        if (!liveCatalog.available && canKeep) {
          releaseHeldRecord(allChannels);
          this.refreshTimestamp = Date.now();
          done();
          return this.channels;
        }
        xtreamReferences = filterLiveStreams(categoryFilter, xtreamStreams);
        if (categoryFilter && liveCatalog.available) {
          log.info(
            'Xtream Live category filter applied',
            'event=xtream.category_filter.applied',
            `load=${String(load)}`,
            `mode=${categoryFilter.mode}`,
            `categories=${String(categoryFilter.ids.length)}`,
            `kept=${String(xtreamReferences.length)}`,
            `total=${String(xtreamStreams.length)}`,
          );
        } else if (categoryFilter) {
          const categories = await client.getLiveCategories(signal);
          xtreamGroupFilter = liveCategoryGroupFilter(categoryFilter, categories) ?? undefined;
          log.warn(
            xtreamGroupFilter
              ? 'Xtream Live catalog unavailable; filtering by category name'
              : 'Xtream Live categories unavailable; loading unfiltered',
            xtreamGroupFilter
              ? 'event=xtream.category_filter.name_match'
              : 'event=xtream.category_filter.unavailable',
            `load=${String(load)}`,
          );
          if (xtreamGroupFilter) {
            this.recordLiveCategories(pl, categoryFilter, categories.map(category => category.id));
          }
        }
        if (liveCatalog.available) {
          const counts = liveCategoryCounts(xtreamStreams);
          this.recordLiveCategories(pl, categoryFilter, Object.keys(counts), counts);
        }
        fetchUrl = xtreamPlaylistUrl(
          credentials,
          xtreamOutput,
        );
      }
      const plDone = log.time(`fetch '${pl.name || pl.url}'`);
      // Channels the worker keeps to write the cache; any change here drops them.
      let workerChannels: Channel[] | null = null;
      let streamed = false;
      let failureReason = 'request_failed';
      try {
        let parsed: ParsedPlaylist | null = null;
        let workerDuplicates: number | null = null;
        let workerCatchup: XtreamCatchupCounts | undefined;
        let playlistError: unknown;
        try {
          // Only the first source streams in; later ones merge when they finish.
          const onChannels = progressive && !allChannels.length && !bindKeys?.defer
            ? (batch: Channel[]) => {
                if (this.progressive !== progressive) return;
                bindKeys?.bind(batch);
                if (!this.appendProgressive(progressive, batch)) return;
                streamed = true;
                options.onChannels?.();
              }
            : undefined;
          const loaded = await fetchAndParseM3U(
            fetchUrl,
            60000,
            xtreamCatalogAvailable ? xtreamReferences : undefined,
            xtreamCredentials?.baseUrl,
            (progress: M3ULoadProgress) => {
              sourceProcessed = Math.max(sourceProcessed, progress.channelsProcessed);
              sourceKept = Math.max(sourceKept, progress.channelsKept);
              onProgress?.({
                sourceNumber: load,
                sourceCount: sources.length,
                inputBytes: progress.inputBytes,
                ...(progress.totalBytes ? { totalBytes: progress.totalBytes } : {}),
                channelsProcessed: completedProcessed + sourceProcessed,
                channelsKept: completedKept + sourceKept,
              });
            },
            xtreamGroupFilter,
            plKey,
            !base && sources.length === 1,
            xtreamCredentials && xtreamCatalogAvailable
              ? {
                  accountId: plKey,
                  credentials: xtreamCredentials,
                  output: xtreamOutput,
                  catalogStreams: xtreamStreams?.length ?? 0,
                  catalogArchived: xtreamStreams?.filter(stream => stream.archive).length ?? 0,
                }
              : undefined,
            onChannels,
            signal,
          );
          parsed = loaded.data;
          workerChannels = parsed.channels;
          workerDuplicates = loaded.metrics.duplicates ?? null;
          workerCatchup = loaded.metrics.catchup;
        } catch (err) {
          playlistError = err;
          if (!xtreamCredentials || signal?.aborted) throw err;
          log.warn(
            'Xtream playlist failed; trying the Player API live catalog',
            'event=xtream.live_fallback.used',
            `load=${String(load)}`,
            'reason=request_failed',
          );
        }

        let fallbackStreams: XtreamLiveStream[] | undefined;
        if (xtreamCredentials && (!parsed || !parsed.channels.length)) {
          if (parsed) {
            log.warn(
              'Xtream playlist contained no channels; trying the Player API live catalog',
              'event=xtream.live_fallback.used',
              `load=${String(load)}`,
              'reason=no_channels',
            );
          }
          const client = createXtreamClient(xtreamCredentials);
          const categories = await client.getLiveCategories(signal);
          const allStreams = xtreamCatalogAvailable
            ? xtreamStreams ?? []
            : await client.getLiveStreams(signal);
          fallbackStreams = allStreams;
          if (!xtreamCatalogAvailable) {
            markSharedDirectSources(allStreams);
            bindKeys?.reserveShared(allStreams);
          }
          const streams = filterLiveStreams(categoryFilter, allStreams);
          log.info(
            'Xtream Player API live catalog completed',
            'event=xtream.live_api.completed',
            `load=${String(load)}`,
            `categories=${String(categories.length)}`,
            `streams=${String(streams.length)}`,
          );
          if (streams.length) {
            workerDuplicates = null;
            workerCatchup = undefined;
            parsed = xtreamLivePlaylist(
              xtreamCredentials,
              xtreamOutput,
              categories,
              streams,
            );
          } else if (!parsed && playlistError) {
            throw playlistError;
          }
        }
        if (!parsed) throw new Error('Xtream source returned no playlist or live catalog');

        if (workerCatchup) {
          logXtreamCatchup(workerCatchup);
          const lateClock = workerCatchup.lateClock;
          if (lateClock) {
            // Rare: the panel clock missed the worker's stamping, so the page
            // adds the time zone and writes the cache itself.
            for (const channel of parsed.channels) {
              if (channel.catchupAccountId === plKey) stampCatchupClock(channel, lateClock);
            }
            releaseHeldRecord(parsed.channels);
          }
        } else if (xtreamCredentials) {
          const changed = await this.applyXtreamCatchup(
            parsed.channels,
            xtreamCredentials,
            plKey,
            xtreamOutput,
            fallbackStreams ?? xtreamStreams,
            signal,
          );
          if (changed) releaseHeldRecord(parsed.channels);
        }
        if (parsed.issues.length) {
          log.warn('Playlist diagnostics:',
            parsed.issues.slice(0, 5).map(issue => `${issue.code}@${issue.line}`).join(', '));
        }
        if (isErrorDocument(parsed) && (pl.source === 'upload' || retainFailures)) {
          failureReason = 'parse_error';
          throw new Error('Invalid playlist response');
        }
        noteConnectionLimit(plKey, parsed.maxConnections, pl);
        if (options.preserveOnFailure && !loadedSources) {
          failedSourceIds.forEach(id => retainSource([id]));
        }
        log.info('Parsed', parsed.channels.length, 'channels,', parsed.groups.length, 'groups',
          parsed.epgUrl ? `| epg: ${parsed.epgUrl}` : '');
        // The worker already dropped this playlist's own copies.
        let added = 0, dupes = workerDuplicates ?? 0;
        // Merging de-duplicates by stream: the same location sent with other
        // headers or options is another channel. The location is
        // compared exactly: entries differing only by a token may come from
        // different accounts, and each must keep its own working token.
        if (workerDuplicates !== null && !allChannels.length) {
          allChannels = parsed.channels;
          added = parsed.channels.length;
        } else {
          // A merge changes the channels, so no worker copy matches them now.
          releaseHeldRecord(allChannels);
          releaseHeldRecord(parsed.channels);
          for (const ch of parsed.channels) {
            if (mergeChannel(ch, playlistIds)) added++;
            else dupes++;
          }
        }
        loadedSources++;
        log.debug(`Added ${added} channels (${dupes} duplicates skipped)`);
        if (pl.source === 'xtream' && pl.xtream) {
          // The panel's own XMLTV endpoint; the get.php url-tvg (if any) is added below too.
          const epg = xtreamEpgUrl({ baseUrl: pl.url, ...pl.xtream });
          addEpgSource(epg, plKey, 'xtream');
        }
        for (const parsedEpgUrl of parsed.epgUrls) {
          // Resolve localhost/127.0.0.1 in embedded EPG URL to the playlist's host
          let epg = parsedEpgUrl;
          try {
            const epgParsed = new URL(epg);
            if (epgParsed.hostname === 'localhost' || epgParsed.hostname === '127.0.0.1') {
              const plParsed = new URL(pl.url);
              epgParsed.hostname = plParsed.hostname;
              epg = epgParsed.toString();
              log.info('Rewrote loopback EPG host to', epgParsed.hostname);
            }
          } catch (e) { log.warn('Could not parse EPG URL:', epg, e); }
          addEpgSource(epg, plKey, 'm3u');
        }
        log.info(
          'Playlist source load completed',
          'event=playlist.source.load.completed',
          `load=${String(load)}`,
          `source=${source}`,
          `channels=${String(parsed.channels.length + (workerDuplicates ?? 0))}`,
          `added=${String(added)}`,
          `duplicates=${String(dupes)}`,
          `epg=${String(epgSources.length - sourceEpgStart)}`,
          `elapsedMs=${String(Date.now() - sourceStarted)}`,
        );
      } catch (err) {
        releaseHeldRecord(workerChannels);
        if (signal?.aborted) break;
        // The next source streams in place of the failed one's partial list.
        if (progressive && streamed && this.progressive === progressive) {
          this.clearProgressive();
          options.onChannels?.();
        }
        failSource(playlistIds);
        log.error(
          'Playlist source load failed',
          'event=playlist.source.load.failed',
          `load=${String(load)}`,
          `source=${source}`,
          `reason=${failureReason}`,
          `elapsedMs=${String(Date.now() - sourceStarted)}`,
          err,
        );
        if (pl.source === 'xtream') {
          log.error(
            `Failed to load Xtream playlist '${pl.name || pl.url}'`,
            'event=xtream.playlist.load.failed',
            `load=${String(load)}`,
            err,
          );
        } else {
          log.error(`Failed to load playlist '${pl.name || pl.url}':`, err);
        }
      }
      completedProcessed += sourceProcessed;
      completedKept += sourceKept;
      plDone();
    }

    if (signal?.aborted) {
      log.info('Playlist load stopped for a newer one', 'event=playlist.load.aborted',
        `loaded=${String(loadedSources)}`, `sources=${String(sources.length)}`);
    }
    // reset(), a cache hit, or a newer load took over while this one ran.
    if ((progressive && this.progressive !== progressive) || signal?.aborted) {
      releaseHeldRecord(allChannels);
      done();
      return this.channels;
    }
    this.failedSourceIds = failedSourceIds;
    const failedPlaylists = failedSourceIds.size;
    if (!loadedSources && options.preserveOnFailure) {
      log.warn(
        'Keeping the current channel list because every source failed',
        'event=playlist.refresh.preserved',
        `failed=${String(failedPlaylists)}`,
      );
      releaseHeldRecord(allChannels);
      this.logLoadCompleted('network', playlists.length, failedPlaylists);
      done();
      return this.channels;
    }
    // The merged list is as old as the cached part of it.
    const refreshTimestamp = base ? Math.min(base.timestamp, Date.now()) : Date.now();
    // A later source merged into the shown channels changes their playlists.
    const adopted = progressive
      ? this.endProgressive(progressive, allChannels, !base && loadedSources <= 1)
      : false;
    // A missing manual source may own an old URL key that looks unique in a partial list.
    const deferMigration = !!incompleteLiveSource || failedSourceIds.size > 0;
    if (!adopted) bindKeys?.bind(allChannels, deferMigration);
    if (bindKeys && !deferMigration) {
      const migration = bindKeys.finish(refreshTimestamp);
      if (migration) {
        const generation = this.progressiveGeneration;
        try {
          await migration;
        } catch (error) {
          releaseHeldRecord(allChannels);
          throw error;
        }
        if (signal?.aborted || generation !== this.progressiveGeneration) {
          releaseHeldRecord(allChannels);
          done();
          return this.channels;
        }
      }
    }
    if (bindKeys && this.recordKeys.size && signature === this.sourceSignature) {
      // The player keeps its channel when it drops out of a background refresh.
      // Keep a pending reset possible only while neither key was reassigned.
      const pending = new Set(StorageService.liveChannelKeys().pending?.keys);
      if (pending.size) {
        const { first } = channelIdentityIndex(allChannels);
        this.recordKeys.forEach((_, key) => {
          if (first.has(key)) return;
          const old = this.oldKeysOf(key).filter(item => pending.has(item) && !first.has(item));
          if (old.length) bindKeys.recordKeys.set(key, old);
        });
      }
    }
    this.sourceSignature = signature;
    this.allChannels = allChannels;
    this.bindRecords(bindKeys);
    // A failed sibling postpones key migration, not confirmation of the Live catalog.
    this.confirmedCatalog = !incompleteLiveSource && (!failedPlaylists || !!options.preserveOnFailure);
    this.incompleteLiveSource = incompleteLiveSource;
    // A newer load still streaming keeps the list partial.
    if (!this.progressive) this.listPartial = false;
    this.epgSources = epgSources;
    // Customization preserves source names/groups on each channel, so cached
    // channels can be re-customized after an edit without another network load.
    const fetchedAll = loadedSources === sources.length;
    if (options.preserveOnFailure || (fetchedAll && !incompleteLiveSource)) {
      this.refreshTimestamp = refreshTimestamp;
      const shared = bindKeys?.shared;
      const refreshState = deferMigration || shared?.size || (options.preserveOnFailure && !allChannels.length)
        ? { failedSourceIds: Array.from(failedSourceIds), incompleteLiveSource,
          ...(shared?.size ? { sharedDirectKeys: Array.from(shared) } : {}) } : undefined;
      scheduleCachedPlaylist(
        allChannels,
        epgSources,
        refreshTimestamp,
        StorageService.getPlaylistRefreshIntervalMs(),
        cacheToken,
        playlists.map(pl => pl.id),
        refreshState,
      );
    } else if (failedPlaylists) {
      // An upload already retained the failed sources. A zero-delay regular
      // refresh would immediately undo its playback and focus protections.
      this.refreshTimestamp = options.retainFailedSources ? Date.now() : null;
      releaseHeldRecord(allChannels);
      log.warn('Skipping cache write because one or more playlists failed');
    } else {
      this.refreshTimestamp = refreshTimestamp;
      releaseHeldRecord(allChannels);
    }
    if (!adopted) this.applyCustomization();
    this.buildPlaylistTabs();
    if (canKeep || (progressive && bindKeys?.defer)) options.onChannels?.();
    log.info('Refresh complete:', allChannels.length, 'total channels,', epgSources.length, 'epg sources');
    this.logLoadCompleted('network', playlists.length, failedPlaylists);
    done();
    return this.channels;
  }

  /**
   * One structured line per load so a diagnostics report can tie an empty
   * channel list to the sources that produced it — the rendered list is
   * virtualized, so its DOM row count says nothing about the catalog.
   */
  private logLoadCompleted(
    source: 'cache' | 'network' | 'none',
    sources: number,
    failed: number,
  ): void {
    const level = failed || (sources && !this.channels.length) ? 'warn' : 'info';
    log[level](
      'Playlist load completed',
      'event=playlist.load.completed',
      `source=${source}`,
      `channels=${this.channels.length}`,
      `all=${this.allChannels.length}`,
      `groups=${this.groups.length}`,
      `epg=${this.epgSources.length}`,
      `sources=${sources}`,
      `failed=${failed}`,
    );
  }

  private async applyXtreamCatchup(
    channels: Channel[],
    credentials: XtreamCredentials,
    accountId: string,
    output: XtreamLiveOutput,
    knownStreams?: XtreamLiveStream[],
    signal?: AbortSignal,
  ): Promise<number> {
    const client = createXtreamClient(credentials);
    const streams = knownStreams ?? await client.getLiveStreams(signal);
    const archived = new Map(streams
      .filter(stream => stream.archive)
      .map(stream => [stream.streamId, stream]));
    // Nothing to stamp, and nothing that yields to the archive to take back.
    if (!archived.size && !channels.some(catchupYieldsToArchive)) return 0;
    const knownIds = new Set(streams.map(stream => stream.streamId));
    const resolveLiveStreamId = createXtreamLiveStreamIdResolver(
      streams,
      credentials.baseUrl,
    );
    if (!archived.size) {
      let cleared = 0;
      for (const channel of channels) {
        if (catchupYieldsToArchive(channel) && knownIds.has(resolveLiveStreamId(channel.url))) {
          clearDerivedCatchup(channel);
          cleared++;
        }
      }
      // A change makes the caller write these channels, not the worker's copy.
      return cleared;
    }

    const clock = await client.getServerClock();
    let enabled = 0;
    let unmatched = 0;
    let changed = 0;
    for (const channel of channels) {
      const streamId = channel.catchupStreamId && knownIds.has(channel.catchupStreamId)
        ? channel.catchupStreamId
        : resolveLiveStreamId(channel.url);
      const stream = archived.get(streamId);
      if (!stream) {
        if (!streamId) unmatched++;
        else if (catchupYieldsToArchive(channel) && knownIds.has(streamId)) {
          clearDerivedCatchup(channel);
          changed++;
        }
        continue;
      }
      changed++;
      channel.catchupStreamId = streamId;
      channel.catchupAccountId = accountId;
      if (!channel.catchupSource || catchupYieldsToArchive(channel)) {
        delete channel.catchupDerived;
        delete channel.catchupInherited;
        channel.catchup = 'xtream';
        channel.catchupSource = xtreamCatchupSource(credentials, streamId, output);
        channel.catchupDays = stream.archiveDurationDays;
        enabled++;
      }
      if (clock?.timeZone) channel.catchupTimeZone = clock.timeZone;
      if (clock?.offsetMinutes != null) channel.catchupTimeOffsetMinutes = clock.offsetMinutes;
    }
    logXtreamCatchup({
      streams: streams.length,
      archived: archived.size,
      enabled,
      unmatched,
      clock: clock ? 'ok' : 'missing',
    });
    return changed;
  }

  private beginProgressive(): { generation: number } {
    const progressive = { generation: ++this.progressiveGeneration };
    this.progressive = progressive;
    this.listPartial = true;
    this.clearProgressive();
    return progressive;
  }

  private clearProgressive(): void {
    this.recordKeys.clear();
    this.allChannels = [];
    this.unconcealedChannels = [];
    this.channels = this.unconcealedChannels;
    this.channelSourceIndices = new Uint32Array(0);
    this.buildDerivedIndexes();
    this.buildPlaylistTabs();
  }

  // Customizes, conceals, and indexes one arriving batch in source order;
  // a custom channel order waits for the full list.
  private appendProgressive(progressive: { generation: number }, batch: Channel[]): boolean {
    if (this.progressive !== progressive || !batch.length) return false;
    const base = this.allChannels.length;
    for (const ch of batch) this.allChannels.push(ch);
    const batchIndices = new Uint32Array(batch.length);
    const visible = ChannelCustomizationService.applyTo(
      batch,
      this.includeHidden || StorageService.getShowHiddenChannels(),
      batchIndices,
      true,
    );
    const from = this.channels.length;
    let indices = this.channelSourceIndices;
    if (indices.buffer.byteLength < (from + visible.length) * 4) {
      const grown = new Uint32Array(Math.max(1024, (from + visible.length) * 2));
      grown.set(indices);
      indices = grown;
    } else {
      indices = new Uint32Array(indices.buffer, 0, indices.buffer.byteLength / 4);
    }
    let length = from;
    for (let i = 0; i < visible.length; i++) {
      const ch = visible[i];
      const concealed = ParentalControlService.concealing
        && ParentalControlService.isConcealed(liveParentalRequest(ch));
      // The first concealed channel splits the two lists.
      if (concealed && this.channels === this.unconcealedChannels) {
        this.channels = this.unconcealedChannels.slice();
      }
      if (this.channels !== this.unconcealedChannels) this.unconcealedChannels.push(ch);
      if (concealed) continue;
      this.channels.push(ch);
      indices[length++] = base + batchIndices[i];
    }
    this.channelSourceIndices = indices.subarray(0, length);
    if (this.channelsByKey) {
      for (let i = from; i < length; i++) {
        this.indexChannelKeys(this.channelsByKey, this.channels[i]);
      }
    }
    this.indexDerived(from);
    this.publishDerivedIndexes();
    return true;
  }

  /**
   * Ends a progressive load. Returns true when the shown channels already
   * are `final` customized, so the full pass can be skipped; the lists get
   * new identities either way, so views caching by identity rebuild.
   */
  private endProgressive(
    progressive: { generation: number },
    final: Channel[],
    adoptable: boolean,
  ): boolean {
    if (this.progressive !== progressive) return false;
    this.progressive = null;
    const shown = this.allChannels;
    if (!adoptable || ChannelCustomizationService.hasCustomOrder
      || shown.length !== final.length) return false;
    for (let i = 0; i < final.length; i++) if (shown[i] !== final[i]) return false;
    const shared = this.channels === this.unconcealedChannels;
    this.unconcealedChannels = this.unconcealedChannels.slice();
    this.channels = shared ? this.unconcealedChannels : this.channels.slice();
    this.channelSourceIndices = this.channelSourceIndices.slice();
    if (this.derivedSole) this.channelsByPlaylist.set(this.derivedSole, this.channels);
    this.indexCustomGroups();
    this.indexedChannels = this.channels;
    this.indexedChannelCount = this.channels.length;
    this.groupsRevision++;
    return true;
  }

  /**
   * Rebuild `channels` from `allChannels` through the user's customization:
   * hidden channels drop out, the rest take the custom order, and renames and
   * group assignments are applied to the channel objects. Cheap enough to re-run
   * after every edit — no network, no re-parse.
   */
  applyCustomization(): void {
    const includeHidden = this.includeHidden || StorageService.getShowHiddenChannels();
    const sourceIndices = new Uint32Array(this.allChannels.length);
    this.unconcealedChannels = ChannelCustomizationService.applyTo(
      this.allChannels,
      includeHidden,
      sourceIndices,
    );
    if (ParentalControlService.concealing) {
      const visible: Channel[] = [];
      for (let i = 0; i < this.unconcealedChannels.length; i++) {
        const channel = this.unconcealedChannels[i];
        if (ParentalControlService.isConcealed(liveParentalRequest(channel))) continue;
        // Compacts in place: the write index never passes the read index.
        sourceIndices[visible.length] = sourceIndices[i];
        visible.push(channel);
      }
      this.channels = visible;
    } else {
      this.channels = this.unconcealedChannels;
    }
    this.channelSourceIndices = sourceIndices.subarray(0, this.channels.length);
    this.buildDerivedIndexes();
  }

  /**
   * The playlist-cache record `allChannels` came from, with each visible
   * channel's index in it — or null when memory no longer matches a record.
   */
  getChannelCacheSource(): ChannelCacheSource | null {
    const record = cacheRecordRef(this.allChannels);
    if (!record || this.channelSourceIndices.length !== this.channels.length) return null;
    return {
      record,
      length: this.allChannels.length,
      selection: this.channelSourceIndices,
    };
  }

  /**
   * The channels the EPG is fetched and retained for. Edit mode and the
   * "show hidden" setting both widen `channels`, and a widened selection
   * forces an EPG refetch — so the guide follows the visible selection alone
   * and stays stable across those two toggles.
   */
  getEpgEligibleChannels(): Channel[] {
    if (!this.includeHidden && !StorageService.getShowHiddenChannels()) {
      return this.unconcealedChannels;
    }
    return ChannelCustomizationService.applyTo(this.allChannels, false);
  }

  // Parental "hide" mode drops locked channels from `channels`; stored data
  // keyed to them (reminders, custom order) must still resolve.
  getUnconcealedChannels(): Channel[] {
    return this.unconcealedChannels;
  }

  /** Edit mode lists hidden channels too. */
  get includesHidden(): boolean {
    return this.includeHidden;
  }

  /** Edit mode reveals hidden channels so they can be un-hidden again. */
  setIncludeHidden(include: boolean): void {
    if (this.includeHidden === include) return;
    this.includeHidden = include;
    this.applyCustomization();
  }

  private buildDerivedIndexes(): void {
    this.resetDerivedIndexes();
    this.indexDerived(0);
    this.publishDerivedIndexes();
  }

  private resetDerivedIndexes(): void {
    this.indexMap = new Map();
    this.channelsByGroup = new Map();
    this.channelsByPlaylist = new Map();
    this.channelsByPlaylistGroup = new Map();
    this.groupKeyByDisplay = new Map();
    this.derivedGroups = new Set();
    this.derivedPlaylistGroups = new Map();
    this.derivedSole = undefined;
    this.derivedGroupsSize = -1;
    this.channelsByKey = null;
    this.indexCustomGroups();
  }

  private indexCustomGroups(): void {
    for (const key of ChannelCustomizationService.customGroups) {
      this.groupKeyByDisplay.set(ChannelCustomizationService.groupLabel(key), key);
    }
  }

  // Indexes `channels` from `from` on; a progressive load calls it per batch.
  private indexDerived(from: number): void {
    for (let i = from; i < this.channels.length; i++) {
      const ch = this.channels[i];
      if (ch instanceof LiveChannel) ch.visibleIndex = i;
      else this.indexMap.set(ch, i);
      const group = ch.group;
      if (group) {
        this.derivedGroups.add(group);
        if (!this.groupKeyByDisplay.has(group)) {
          this.groupKeyByDisplay.set(group, groupKeyOf(ch));
        }
        this.appendIndexed(this.channelsByGroup, group, ch);
      }
      // Assume one playlist owns every channel, as it usually does, and index
      // per playlist only from the first channel that proves otherwise.
      if (this.derivedSole === undefined) {
        this.derivedSole = ch.playlistIds.length === 1 ? ch.playlistIds[0] : null;
        if (this.derivedSole !== null) continue;
      } else if (this.derivedSole !== null) {
        if (ch.playlistIds.length === 1 && ch.playlistIds[0] === this.derivedSole) continue;
        this.splitSolePlaylist(i);
      }
      this.indexByPlaylist(ch);
    }
    if (this.derivedSole && this.channels.length) {
      // One playlist owns every channel: its indexes are the global ones.
      this.channelsByPlaylist.set(this.derivedSole, this.channels);
      this.channelsByPlaylistGroup.set(this.derivedSole, this.channelsByGroup);
      this.derivedPlaylistGroups.set(this.derivedSole, this.derivedGroups);
    }
  }

  private splitSolePlaylist(at: number): void {
    const sole = this.derivedSole;
    this.derivedSole = null;
    if (sole) {
      this.channelsByPlaylist.delete(sole);
      this.channelsByPlaylistGroup.delete(sole);
      this.derivedPlaylistGroups.delete(sole);
    }
    for (let j = 0; j < at; j++) this.indexByPlaylist(this.channels[j]);
  }

  private indexByPlaylist(ch: Channel): void {
    for (const playlistId of ch.playlistIds) {
      this.appendIndexed(this.channelsByPlaylist, playlistId, ch);
      if (!ch.group) continue;
      let byGroup = this.channelsByPlaylistGroup.get(playlistId);
      if (!byGroup) {
        byGroup = new Map();
        this.channelsByPlaylistGroup.set(playlistId, byGroup);
      }
      this.appendIndexed(byGroup, ch.group, ch);
      let playlistGroups = this.derivedPlaylistGroups.get(playlistId);
      if (!playlistGroups) {
        playlistGroups = new Set();
        this.derivedPlaylistGroups.set(playlistId, playlistGroups);
      }
      playlistGroups.add(ch.group);
    }
  }

  private publishDerivedIndexes(): void {
    let size = this.derivedGroups.size;
    this.derivedPlaylistGroups.forEach(groups => { size += groups.size; });
    // Sorting thousands of groups per batch of a progressive load adds up;
    // the order only changes when a group appears.
    if (size !== this.derivedGroupsSize) {
      this.derivedGroupsSize = size;
      const names = Array.from(this.derivedGroups);
      for (const key of ChannelCustomizationService.customGroups) {
        const label = ChannelCustomizationService.groupLabel(key);
        if (!this.derivedGroups.has(label)) names.push(label);
        this.groupKeyByDisplay.set(label, key);
      }
      this.groups = this.orderGroups(names);
      this.groupsByPlaylist = new Map();
      this.derivedPlaylistGroups.forEach((playlistGroups, playlistId) => {
        this.groupsByPlaylist.set(playlistId, this.orderGroups(Array.from(playlistGroups)));
      });
    }
    this.indexedChannels = this.channels;
    this.indexedChannelCount = this.channels.length;
    this.groupsRevision++;
  }

  private indexChannelKeys(index: Map<string, Channel[]>, ch: Channel): void {
    const key = channelKey(ch);
    this.appendIndexed(index, key, ch);
    for (const alternate of recordChannelKeys(ch, key)) this.appendIndexed(index, alternate, ch);
  }

  private keyIndex(): Map<string, Channel[]> {
    if (this.channelsByKey) return this.channelsByKey;
    const index = new Map<string, Channel[]>();
    for (const ch of this.channels) this.indexChannelKeys(index, ch);
    this.channelsByKey = index;
    return index;
  }

  private appendIndexed<T>(map: Map<string, T[]>, key: string, channel: T): void {
    const existing = map.get(key);
    if (existing) existing.push(channel);
    else map.set(key, [channel]);
  }

  private ensureDerivedIndexes(): void {
    if (this.indexedChannels !== this.channels || this.indexedChannelCount !== this.channels.length) {
      this.buildDerivedIndexes();
    }
  }

  /** Sort display group names into the custom group order (keyed by group key). */
  private orderGroups(displayNames: string[]): string[] {
    return displayNames
      .map((name, index) => ({
        name,
        rank: ChannelCustomizationService.groupRank(
          this.groupKeyByDisplay.get(name) ?? name,
          index,
        ),
        index,
      }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((entry) => entry.name);
  }

  buildPlaylistTabs(): void {
    // One tab per configured playlist, in config order, keyed by its stable id —
    // including a playlist that loaded zero channels (empty/unreachable feed), so
    // it stays visible. Derived from the registry, not the cached channels, so a
    // stale/desynced channel cache can never blank out the tab bar.
    const configured = StorageService.getLoadedPlaylists();
    this.playlistTabs = configured.map(pl => ({ id: pl.id, name: pl.name || pl.url }));
  }

  getByGroup(group: ChannelGroupId, playlist?: string): Channel[] {
    this.ensureDerivedIndexes();
    const all = playlist ? this.channelsByPlaylist.get(playlist) ?? [] : this.channels;
    if (group === 'builtin:all' || group === 'builtin:recently-watched') return all;
    if (group === 'builtin:favorites') {
      const favorites = StorageService.getFavorites()
        .map(key => this.keyIndex().get(key)
          ?.find(channel => !playlist || channel.playlistIds.includes(playlist)))
        .filter((channel): channel is Channel => !!channel);
      favorites.sort((a, b) => this.indexOf(a) - this.indexOf(b));
      return Array.from(new Set(favorites));
    }
    const sourceGroup = group.slice('source:'.length);
    return playlist
      ? this.channelsByPlaylistGroup.get(playlist)?.get(sourceGroup) ?? []
      : this.channelsByGroup.get(sourceGroup) ?? [];
  }

  getGroupCount(group: ChannelGroupId, playlist?: string): number {
    this.ensureDerivedIndexes();
    if (group === 'builtin:all' || group === 'builtin:recently-watched') {
      return playlist ? this.channelsByPlaylist.get(playlist)?.length ?? 0 : this.channels.length;
    }
    if (group === 'builtin:favorites') return this.getByGroup(group, playlist).length;
    const sourceGroup = group.slice('source:'.length);
    return playlist
      ? this.channelsByPlaylistGroup.get(playlist)?.get(sourceGroup)?.length ?? 0
      : this.channelsByGroup.get(sourceGroup)?.length ?? 0;
  }


  getPlaylistIdsForGroup(group: ChannelGroupId): string[] {
    this.ensureDerivedIndexes();
    const sourceGroup = group.slice('source:'.length);
    const ids: string[] = [];
    this.channelsByPlaylistGroup.forEach((groups, playlistId) => {
      if (groups.has(sourceGroup)) ids.push(playlistId);
    });
    return ids;
  }

  getGroupsForPlaylist(playlist?: string): string[] {
    this.ensureDerivedIndexes();
    return (playlist ? this.groupsByPlaylist.get(playlist) ?? [] : this.groups).slice();
  }

  getGroupKeyForDisplay(display: string): string {
    this.ensureDerivedIndexes();
    return this.groupKeyByDisplay.get(display) ?? display;
  }

  getByIndex(index: number): Channel | null {
    return this.channels[index] ?? null;
  }

  indexOf(channel: Channel): number {
    if (channel instanceof LiveChannel) {
      const index = channel.visibleIndex;
      return this.channels[index] === channel ? index : -1;
    }
    return this.indexMap.get(channel) ?? -1;
  }

  indexAfterReload(previous: Channel): number {
    return this.resolveChannelKey(
      channelKey(previous), channelStreamIdentity(previous),
      ch => ch.group === previous.group, channelExactStreamIdentity(previous),
    )?.channelIndex ?? -1;
  }

  /** The indexes of every channel carrying this per-stream key. */
  indicesOfKey(key: string, scope?: 'history'): number[] {
    this.ensureDerivedIndexes();
    // A broad URL match can enforce a lock but cannot identify a watched channel.
    const primary = scope === 'history' ? this.recordKeyOf(key) : key;
    const indices: number[] = [];
    for (const channel of this.keyIndex().get(primary) ?? []) {
      if (scope === 'history' && channelKey(channel) !== primary) continue;
      const index = this.indexOf(channel);
      if (index >= 0) indices.push(index);
    }
    return indices;
  }

  private bindRecords(binding: ReturnType<typeof liveKeyBinder>): void {
    this.recordKeys = binding?.recordKeys ?? new Map();
    // A later cache chunk may contain a separate owner of the manual URL.
    if (binding) for (const row of binding.merged) bindRecordKeys(row, this.oldKeysOf(channelKey(row)));
  }

  // Count every row, including hidden groups and channels concealed by a lock.
  oldKeysOf(key: string): readonly string[] {
    const keys = this.recordKeys.get(key);
    if (!keys) return [];
    const { first, duplicates } = channelIdentityIndex(this.allChannels);
    return keys.filter(old => {
      const index = first.get(old);
      return index === undefined || (duplicates.get(old) ?? [index])
        .every(i => channelKey(this.allChannels[i]) === key);
    });
  }

  recordKeyOf(key: string): string {
    if (!this.recordKeys.size || key.startsWith('xc:')) return key;
    const primary = channelIdentityIndex(this.allChannels).primary.get(key);
    return primary && this.oldKeysOf(primary).includes(key) ? primary : key;
  }

  /** `exactStream` (a channelExactStreamIdentity) picks the entry among
   *  copies that differ only by a token, such as one channel on two accounts;
   *  `stream` (a channelStreamIdentity) picks the entry among channels
   *  sharing the key, such as one URL with and without headers; otherwise the
   *  first entry `prefer` accepts, else the first entry. */
  resolveChannelKey(
    key: string,
    stream?: string,
    prefer?: (channel: Channel) => boolean,
    exactStream?: string,
  ): { channel: Channel; channelIndex: number } | null {
    this.ensureDerivedIndexes();
    const shared = this.keyIndex().get(key) ?? [];
    const same = stream
      ? shared.filter(channel => channelStreamIdentity(channel) === stream)
      : [];
    const exact = exactStream
      ? same.filter(channel => channelExactStreamIdentity(channel) === exactStream)
      : [];
    const pick = (list: Channel[]) => (prefer && list.find(prefer)) || list[0];
    const channel = pick(exact) ?? pick(same) ?? pick(shared);
    if (!channel) return null;
    const channelIndex = this.indexOf(channel);
    return channelIndex < 0 ? null : { channel, channelIndex };
  }

  /** Index of the channel carrying this per-stream key, or -1. Used to re-resolve
   *  the playing channel after a customization changes the ordering. */
  indexOfKey(key: string): number {
    if (!key) return -1;
    for (let i = 0; i < this.channels.length; i++) {
      if (matchesChannelKey(this.channels[i], key)) return i;
    }
    return -1;
  }

  /**
   * The last channel's index among `channels[from..]` while they still
   * arrive, or -1. Only its exact stream counts: a later batch may hold a
   * better match for anything less, which the whole list resolves.
   */
  findArrivedLastChannel(last: LastChannel, from: number): number {
    if (!last.key || !last.exact) return -1;
    for (let i = Math.max(0, from); i < this.channels.length; i++) {
      const channel = this.channels[i];
      if (matchesChannelKey(channel, last.key) && channelExactStreamKey(channel) === last.exact) return i;
    }
    return -1;
  }

  /** The saved stream (a channelStreamKey) picks its entry among channels
   *  sharing the key, and the saved exact stream (a channelExactStreamKey),
   *  else the saved index, picks among copies that differ only by a token;
   *  without a stream the first entry plays. */
  resolveLastChannelIndex(last: LastChannel | null): number {
    const savedIndex = last ? last.index : 0;
    const stableKey = last?.key ?? '';
    const streamKey = last?.stream ?? '';
    const exactKey = last?.exact ?? '';
    if (!stableKey) return savedIndex;
    const matches = (channel: Channel | undefined) => !!channel
      && matchesChannelKey(channel, stableKey)
      && (!streamKey || channelStreamKey(channel) === streamKey);
    let first = -1;
    let stream = -1;
    for (let i = 0; i < this.channels.length; i++) {
      const channel = this.channels[i];
      if (!matchesChannelKey(channel, stableKey)) continue;
      if (matches(channel)) {
        if (exactKey && channelExactStreamKey(channel) === exactKey) return i;
        if (stream < 0) stream = i;
      }
      if (first < 0) first = i;
    }
    if (stream >= 0) {
      // Token rotated on every copy: the saved index still tells them apart.
      return streamKey && matches(this.channels[savedIndex]) ? savedIndex : stream;
    }
    return first;
  }
}

export const PlaylistService = new PlaylistServiceImpl();
