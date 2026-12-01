import type { Channel, PlaylistEntry, Programme, SeriesItem, VodItem } from '../../types';
import { PlaylistService } from '../playlist-service';
import { EpgService } from '../epg-service';
import { ReminderService } from '../reminder-service';
import {
  catalogParentalRequest,
  isSeriesConcealed,
  isVodConcealed,
  liveParentalRequest,
  ParentalControlService,
} from '../parental-control';
import { loadAllSeries, loadAllVodStreams } from '../xtream-catalog';
import { XtreamArchiveService } from '../xtream-archive';
import { catchupNeedsId, hasCatchup } from '../../utils/catchup-url';
import {
  prepareNameSearchItems,
  rankChannels,
  rankPreparedNamesTopK,
  type PreparedNameSearchIndex,
} from '../../utils/channel-search';
import { channelKey } from '../../utils/channel';
import { runInFrameSlices } from '../../utils/frame-slices';
import { collectPrograms, matchPrograms, rankPrograms, type AskProgram } from '../ask-search/execute';
import type { AskFilter } from '../ask-search/ask-query';
import type { TimeWindow } from '../ask-search/time-window';
import type { CompanionChannelRow, CompanionProgramRow, CompanionResults, CompanionTitleRow } from '../../../shared/companion';

export const COMPANION_RESULT_LIMIT = 8;
const PROGRAM_HOURS = 24;
// A loaded catalog stays this long after its last search.
const CATALOG_IDLE_MS = 10 * 60 * 1000;

/** Channels a phone may see: never one parental controls guard. */
export function companionChannels(): Channel[] {
  const channels = PlaylistService.channels;
  if (!ParentalControlService.enabled) return channels;
  return channels.filter(channel => !guardedChannel(channel));
}

export function guardedChannel(channel: Channel): boolean {
  return ParentalControlService.enabled && ParentalControlService.protects(liveParentalRequest(channel));
}

export function nowAiring(channel: Channel, now = Date.now()): Programme | null {
  const id = EpgService.findChannelId(channel);
  if (!id) return null;
  const programme = EpgService.getNowPlaying(id);
  return programme && programme.start.getTime() <= now && programme.stop.getTime() > now ? programme : null;
}

export function channelRow(channel: Channel): CompanionChannelRow {
  return { key: channelKey(channel), name: channel.name, detail: nowAiring(channel)?.title ?? '' };
}

export function programRow(result: AskProgram, now = Date.now()): CompanionProgramRow {
  const { channel, programme } = result;
  const key = channelKey(channel);
  const start = programme.start.getTime();
  return {
    key,
    start,
    stop: programme.stop.getTime(),
    title: programme.title,
    channel: channel.name,
    // On air now: one that already ended is no longer live.
    live: start <= now && programme.stop.getTime() > now,
    reminder: ReminderService.has(key, start),
    ...(programme.stop.getTime() <= now
      ? { aired: true, replay: XtreamArchiveService.isAvailable(channel, start, now, programme.catchupId) } : {}),
  };
}

// An aired program whose catch-up the archive must confirm, once loaded.
export function archiveDecides(channel: Channel, programme: Programme): boolean {
  return !!channel.catchupAccountId && !!channel.catchupStreamId && hasCatchup(channel)
    && (!!programme.catchupId || !catchupNeedsId(channel));
}

export function titleRow(kind: 'movie' | 'series', item: VodItem | SeriesItem): CompanionTitleRow {
  return {
    kind,
    id: kind === 'movie' ? (item as VodItem).streamId : (item as SeriesItem).seriesId,
    name: item.name,
    year: item.year ?? 0,
    genre: item.genre ?? '',
    rating: item.rating,
    // Only a web address: the phone page must not load another scheme.
    poster: /^https?:\/\//i.test(item.poster) ? item.poster : '',
  };
}

export function emptyFilter(keywords: string[]): AskFilter {
  return { types: [], keywords, groups: [], categories: [], genres: [], time: 'any', fromHour: -1, toHour: -1 };
}

/** The programs on these channels airing in the windows, matches first, live first. */
export async function findPrograms(
  channels: Channel[],
  filter: AskFilter,
  windows: TimeWindow[],
  limit: number,
  current: () => boolean,
  genre?: (programme: Programme) => string,
): Promise<AskProgram[] | null> {
  const collector = collectPrograms({
    channels,
    guideId: channel => EpgService.findChannelId(channel),
    programmes: id => EpgService.getProgrammes(id),
    genre,
  }, filter, windows);
  if (!await runInFrameSlices(collector.step, { shouldContinue: current })) return null;
  const matcher = matchPrograms(collector.candidates, filter.keywords);
  if (!await runInFrameSlices(matcher.step, { shouldContinue: current })) return null;
  return rankPrograms(collector.candidates, matcher.matched, filter, Date.now(), limit);
}

export interface CompanionCatalog {
  accountId: string;
  movies: PreparedNameSearchIndex<VodItem>;
  series: PreparedNameSearchIndex<SeriesItem>;
  // The parental rules the lists were filtered by.
  rules: string;
  usedAt: number;
}

function rulesKey(): string {
  return [
    ParentalControlService.enabled ? 1 : 0,
    ParentalControlService.concealing ? 1 : 0,
    ParentalControlService.rulesRevision,
  ].join('|');
}

export function visibleVod(items: VodItem[]): VodItem[] {
  const concealing = ParentalControlService.concealing;
  const enabled = ParentalControlService.enabled;
  return items.filter(item => !(concealing && isVodConcealed(item))
    && !(enabled && ParentalControlService.protects(catalogParentalRequest('vod', { ...item, id: item.streamId }))));
}

export function visibleSeries(items: SeriesItem[]): SeriesItem[] {
  const concealing = ParentalControlService.concealing;
  const enabled = ParentalControlService.enabled;
  return items.filter(item => !(concealing && isSeriesConcealed(item))
    && !(enabled && ParentalControlService.protects(catalogParentalRequest('series', { ...item, id: item.seriesId }))));
}

/**
 * Search for the phone remote, without Search's view: channels, the next
 * day's programs, and the active account's movies and series. Nothing
 * parental controls guard is ever returned.
 */
// Titles a phone was shown, which it may ask to open.
const KNOWN_TITLES = 200;

export class CompanionSearch {
  private catalog: CompanionCatalog | null = null;
  private catalogLoad: Promise<CompanionCatalog | null> | null = null;
  private generation = 0;
  private known = new Map<string, VodItem | SeriesItem>();

  /** A title a phone was shown, by the AI or a search; the oldest go first. */
  remember(kind: 'movie' | 'series', item: VodItem | SeriesItem): void {
    const key = `${kind}:${kind === 'movie' ? (item as VodItem).streamId : (item as SeriesItem).seriesId}`;
    this.known.delete(key);
    this.known.set(key, item);
    if (this.known.size > KNOWN_TITLES) this.known.delete(this.known.keys().next().value as string);
  }

  async search(query: string, account: PlaylistEntry | null): Promise<CompanionResults | null> {
    const text = query.trim();
    if (!text) return { channels: [], programs: [], titles: [] };
    const generation = ++this.generation;
    const current = (): boolean => generation === this.generation;
    const channels = companionChannels();
    const now = Date.now();
    const programs = await findPrograms(
      channels,
      emptyFilter([text]),
      [[now, now + PROGRAM_HOURS * 60 * 60 * 1000]],
      COMPANION_RESULT_LIMIT,
      current,
    );
    if (!programs || !current()) return null;
    const catalog = account ? await this.loadCatalog(account) : null;
    if (!current()) return null;
    const titles: CompanionTitleRow[] = [];
    if (catalog) {
      rankPreparedNamesTopK(catalog.movies, text, COMPANION_RESULT_LIMIT).items.forEach((item) => {
        this.remember('movie', item);
        titles.push(titleRow('movie', item));
      });
      rankPreparedNamesTopK(catalog.series, text, COMPANION_RESULT_LIMIT).items.forEach((item) => {
        this.remember('series', item);
        titles.push(titleRow('series', item));
      });
    }
    return {
      channels: rankChannels(channels, text).slice(0, COMPANION_RESULT_LIMIT).map(channel => channelRow(channel)),
      programs: programs.map(result => programRow(result, now)),
      titles,
    };
  }

  /**
   * A title a phone was shown, still in this account and not guarded by the
   * rules as they stand now: either may have changed since it was shown.
   */
  findTitle(kind: 'movie' | 'series', id: string, accountId: string): VodItem | SeriesItem | null {
    const item = this.known.get(`${kind}:${id}`);
    if (!item || item.accountId !== accountId) return null;
    const visible = kind === 'movie' ? visibleVod([item as VodItem]) : visibleSeries([item as SeriesItem]);
    return visible.length ? item : null;
  }

  /** The account's visible movies and series, loaded once and kept while in use. */
  async loadCatalog(account: PlaylistEntry): Promise<CompanionCatalog | null> {
    const now = Date.now();
    const held = this.catalog;
    if (held && (held.accountId !== account.id || held.rules !== rulesKey() || now - held.usedAt > CATALOG_IDLE_MS)) {
      this.catalog = null;
    }
    if (this.catalog) {
      this.catalog.usedAt = now;
      return this.catalog;
    }
    if (!this.catalogLoad) {
      const rules = rulesKey();
      let failed = false;
      const settle = <T>(list: Promise<T[]>): Promise<T[]> => list.catch((): T[] => {
        failed = true;
        return [];
      });
      const load = Promise.all([
        settle(loadAllVodStreams(account)),
        settle(loadAllSeries(account)),
      ]).then(([movies, series]): CompanionCatalog => {
        const loaded: CompanionCatalog = {
          accountId: account.id,
          movies: prepareNameSearchItems(visibleVod(movies)),
          series: prepareNameSearchItems(visibleSeries(series)),
          rules,
          usedAt: Date.now(),
        };
        if (this.catalogLoad === load) this.catalogLoad = null;
        // A list that failed to load is tried again by the next search.
        if (!failed) this.catalog = loaded;
        return loaded;
      });
      this.catalogLoad = load;
    }
    const loaded = await this.catalogLoad;
    return loaded && loaded.accountId === account.id ? loaded : null;
  }

  release(): void {
    this.generation++;
    this.catalog = null;
    this.known.clear();
  }
}
