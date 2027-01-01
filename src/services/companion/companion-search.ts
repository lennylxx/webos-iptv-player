import type { Channel, PlaylistEntry, Programme, SeriesItem, VodItem } from '../../types';
import { PlaylistService } from '../playlist-service';
import { EpgService } from '../epg-service';
import { ReminderService } from '../reminder-service';
import { catalogParentalRequest, liveParentalRequest, ParentalControlService } from '../parental-control';
import { XtreamArchiveService } from '../xtream-archive';
import { catchupNeedsId, hasCatchup } from '../../utils/catchup-url';
import { channelExactStreamKey, channelKey } from '../../utils/channel';
import { contentHash } from '../llm/hash';
import { CONFIG } from '../../config';
import type { AskFilter } from '../ask-search/ask-query';
import type { AskProgram } from '../ask-search/execute';
import type { TimeWindow } from '../ask-search/time-window';
import { guideView, rulesEpoch, SearchSession } from '../search/search-engine';
import type { SearchCatalogOp } from '../../workers/tasks';
import type { CompanionChannelRow, CompanionProgramRow, CompanionResults, CompanionTitleRow } from '../../../shared/companion';

export const COMPANION_RESULT_LIMIT = 8;
const PROGRAM_HOURS = 24;
// Titles a phone was shown, which it may ask to open.
const KNOWN_TITLES = 200;

export function guardedChannel(channel: Channel): boolean {
  return ParentalControlService.enabled && ParentalControlService.protects(liveParentalRequest(channel));
}

/** The first channel with this key, found by key rather than by a walk of the list. */
export function firstChannel(key: string, scope?: 'history'): Channel | null {
  const index = PlaylistService.indicesOfKey(key, scope)[0];
  return index === undefined ? null : PlaylistService.getByIndex(index);
}

/** The first channel with this key a phone may see: never one parental controls guard. */
export function companionChannel(key: string): Channel | null {
  for (const index of PlaylistService.indicesOfKey(key)) {
    const channel = PlaylistService.getByIndex(index);
    if (channel && !guardedChannel(channel)) return channel;
  }
  return null;
}

export function guardedTitle(kind: 'movie' | 'series', item: VodItem | SeriesItem): boolean {
  return ParentalControlService.enabled && ParentalControlService.protects(kind === 'movie'
    ? catalogParentalRequest('vod', { ...item, id: (item as VodItem).streamId })
    : catalogParentalRequest('series', { ...item, id: (item as SeriesItem).seriesId }));
}

export function nowAiring(channel: Channel, now = Date.now()): Programme | null {
  const id = EpgService.findChannelId(channel);
  if (!id) return null;
  const programme = EpgService.getNowPlaying(id);
  return programme && programme.start.getTime() <= now && programme.stop.getTime() > now ? programme : null;
}

// The list place of a channel whose stream sits there more than once, so
// the row acts on that very entry, with its own guide.
function repeatedPlace(key: string, channel: Channel, index?: number): { index?: number } {
  if (PlaylistService.indicesOfKey(key).length < 2) return {};
  const place = index !== undefined && PlaylistService.getByIndex(index) === channel ? index : PlaylistService.indexOf(channel);
  return place >= 0 ? { index: place } : {};
}

export function channelRow(channel: Channel): CompanionChannelRow {
  const key = channelKey(channel);
  return {
    key, cid: channelExactStreamKey(channel), name: channel.name, detail: nowAiring(channel)?.title ?? '',
    ...repeatedPlace(key, channel),
  };
}

// Opaque to the phone: a guide that puts another program at the same start
// gives it another id, one that only moves its end keeps it.
export function programId(programme: { title: string; catchupId?: string; start: number }): string {
  return contentHash([programme.title, programme.catchupId ?? '', String(programme.start)]);
}

function guideId(programme: Programme): string {
  return programId({ title: programme.title, catchupId: programme.catchupId, start: programme.start.getTime() });
}

// The programme a row stood for, while the guide still lists it at that
// start: found by its id among those starting then, `ordinal` only telling
// apart ones alike.
export function rowProgramme(channel: Channel, start: number, pid: string, ordinal = 0): Programme | null {
  const id = EpgService.findChannelId(channel);
  if (!id) return null;
  let first: Programme | null = null;
  for (let at = 0; ; at++) {
    const listed = EpgService.getProgrammeAtStart(id, start, at);
    if (!listed) return first;
    if (guideId(listed) !== pid) continue;
    if (at === ordinal) return listed;
    if (!first) first = listed;
  }
}

export function programRow(result: AskProgram, now = Date.now()): CompanionProgramRow {
  const { channel, programme } = result;
  const key = channelKey(channel);
  const start = programme.start.getTime();
  return {
    ...repeatedPlace(key, channel, result.channelIndex),
    key,
    cid: channelExactStreamKey(channel),
    pid: guideId(programme),
    start,
    stop: programme.stop.getTime(),
    title: programme.title,
    channel: channel.name,
    // On air now: one that already ended is no longer live.
    live: start <= now && programme.stop.getTime() > now,
    reminder: ReminderService.has(key, start),
    ...(result.ordinal ? { ordinal: result.ordinal } : {}),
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

/**
 * What a phone request's answers depend on: the account, the channel list,
 * the guide, and the parental rules. Work that began on another snapshot
 * publishes nothing.
 */
export interface CompanionSnapshot {
  accountId: string | null;
  channels: Channel[];
  guideRevision: number;
  // The guide's mappings and shifts, which place each programme's times.
  guideView: string;
  rules: string;
}

export function companionSnapshot(account: PlaylistEntry | null): CompanionSnapshot {
  return {
    accountId: account?.id ?? null,
    channels: PlaylistService.channels,
    guideRevision: EpgService.guideRevision,
    guideView: guideView(),
    rules: rulesEpoch(),
  };
}

export function sameSnapshot(left: CompanionSnapshot, right: CompanionSnapshot): boolean {
  return left.accountId === right.accountId && left.channels === right.channels
    && left.guideRevision === right.guideRevision && left.guideView === right.guideView && left.rules === right.rules;
}

// The lists an open ended on, in the session it opened: while they stay,
// the session answers on, as a catalog list still lands, or until the
// retry of a source it lost is due.
interface OpenedOn {
  accountId: string | null;
  session: number;
  channels: Channel[];
  guideRevision: number;
  guideView: string;
  retryAt: number;
}

export interface CompanionTitles {
  movies: VodItem[][];
  series: SeriesItem[][];
  counts: { movies: number; series: number };
  // A list the worker could not answer for, while the other did.
  missing: { movies: boolean; series: boolean };
  // A list some of whose categories failed to load, which may lack a title.
  incomplete: { movies: boolean; series: boolean };
  // A `categories` answer leads with a title a keyword names.
  named: boolean;
}

/** A plain search's answer; 'unavailable' when no source could answer it. */
export type CompanionSearchAnswer = CompanionResults | 'unavailable' | null;

/**
 * Search for the phone remote: its own session of the search engine, which
 * the app worker answers, so this thread holds no index and loads no list.
 * The worker leaves out everything parental controls guard; each hit is
 * checked again here. The session stays a while after its last query.
 */
export class CompanionSearch {
  private readonly engine: SearchSession;
  private generation = 0;
  private known = new Map<string, VodItem | SeriesItem>();
  // Opens waiting for the channels and programmes, and lookups waiting for the catalog.
  private waiters: Array<(settled: boolean) => void> = [];
  private catalogWaiters: Array<() => void> = [];
  private opening: { accountId: string | null; session: number; done: Promise<boolean> } | null = null;
  private opened: OpenedOn | null = null;
  private rules = '';
  private users = 0;
  private lingerTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.engine = new SearchSession({
      expansion: { alternativesFor: () => undefined, settledOn: () => false },
      // Channels and programmes answer at once; the catalog joins when it lands.
      indexChanged: () => {
        const pending = this.engine.pendingIndex;
        if (!pending || (!pending.channels && !pending.programmes)) this.settle(true);
        if (!pending || !pending.catalog) this.catalogLanded();
      },
      catalogSettled: () => this.catalogLanded(),
      catalogRefreshed: () => Promise.resolve(),
      programmesRefreshed: () => Promise.resolve(),
      channelsRefreshed: () => undefined,
      // The next query opens the session again on the lists as they are.
      reopen: () => {
        this.close();
        return Promise.resolve();
      },
      released: () => undefined,
    }, 'companion', { pageFallback: false, parental: 'protect' });
  }

  /** A title a phone was shown, by the AI or a search; the oldest go first. */
  remember(kind: 'movie' | 'series', item: VodItem | SeriesItem): void {
    const key = `${kind}:${kind === 'movie' ? (item as VodItem).streamId : (item as SeriesItem).seriesId}`;
    this.known.delete(key);
    this.known.set(key, item);
    if (this.known.size > KNOWN_TITLES) this.known.delete(this.known.keys().next().value as string);
  }

  /**
   * Runs `work` on the session opened on `account`, which it keeps until the
   * linger after the last such run; `work` gets whether the worker indexed
   * its channels and programmes.
   */
  async use<T>(account: PlaylistEntry | null, work: (ready: boolean) => Promise<T>): Promise<T> {
    this.users++;
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
    try {
      return await work(await this.open(account));
    } finally {
      if (--this.users === 0) {
        this.lingerTimer = setTimeout(() => {
          this.lingerTimer = null;
          if (!this.users) this.close();
        }, CONFIG.SEARCH.COMPANION_LINGER_MS);
      }
    }
  }

  async search(query: string, account: PlaylistEntry | null): Promise<CompanionSearchAnswer> {
    const text = query.trim();
    if (!text) return { channels: [], programs: [], titles: [] };
    const generation = ++this.generation;
    // Lists or rules that changed while it ran: once more, on them as they are now.
    for (let attempt = 0; attempt < 2; attempt++) {
      const answer = await this.searchOnce(text, account, generation);
      if (answer !== 'changed') return answer;
    }
    return null;
  }

  private searchOnce(
    text: string,
    account: PlaylistEntry | null,
    generation: number,
  ): Promise<CompanionSearchAnswer | 'changed'> {
    const current = (): boolean => generation === this.generation;
    // Taken before the session opens, as an AI request's is.
    const snapshot = companionSnapshot(account);
    return this.use(account, async (): Promise<CompanionSearchAnswer | 'changed'> => {
      if (!current()) return null;
      const now = Date.now();
      // Titles wait a little for a catalog still landing; channels and programmes don't.
      const catalog = account ? this.catalogReady(CONFIG.SEARCH.COMPANION_CATALOG_WAIT_MS, true, true) : Promise.resolve(false);
      const [found, programs, titles] = await Promise.all([
        this.engine.queryOnce({
          query: text,
          limit: COMPANION_RESULT_LIMIT,
          includeCatalog: false,
          includeProgrammes: false,
          // Typo matches join as long as any channel is left unmatched, as rankChannels ranks.
          fuzzyFill: Number.MAX_SAFE_INTEGER,
          // Plain search takes the built-in synonyms and spellings, never AI alternatives.
          settled: true,
          guarded: true,
        }),
        this.programs(emptyFilter([text]), [[now, now + PROGRAM_HOURS * 60 * 60 * 1000]], COMPANION_RESULT_LIMIT),
        catalog.then(ready => (ready ? this.engine.queryOnce({
          query: text,
          limit: COMPANION_RESULT_LIMIT,
          includeCatalog: true,
          includeProgrammes: false,
          settled: true,
          guarded: true,
        }) : null)),
      ]);
      if (!current()) return null;
      if (!sameSnapshot(snapshot, companionSnapshot(account))) return 'changed';
      if (!found && !programs && !titles) return 'unavailable';
      const rows: CompanionTitleRow[] = [];
      for (const item of titles?.movies ?? []) {
        if (guardedTitle('movie', item)) continue;
        this.remember('movie', item);
        rows.push(titleRow('movie', item));
      }
      for (const item of titles?.series ?? []) {
        if (guardedTitle('series', item)) continue;
        this.remember('series', item);
        rows.push(titleRow('series', item));
      }
      return {
        channels: (found?.channels ?? []).filter(channel => !guardedChannel(channel)).map(channel => channelRow(channel)),
        programs: (programs ?? []).filter(result => !guardedChannel(result.channel)).map(result => programRow(result, now)),
        titles: rows,
      };
    });
  }

  /**
   * A title a phone was shown, still in this account and not guarded by the
   * rules as they stand now: either may have changed since it was shown.
   */
  findTitle(kind: 'movie' | 'series', id: string, accountId: string): VodItem | SeriesItem | null {
    const item = this.known.get(`${kind}:${id}`);
    if (!item || item.accountId !== accountId) return null;
    return guardedTitle(kind, item) ? null : item;
  }

  /**
   * The groups, guide genres, and names' language of the channels a phone
   * may see; the genres are empty while the worker holds no guide.
   */
  vocabulary(): Promise<{ groups: string[]; genres: string[]; script: string; genresKnown: boolean } | null> {
    return this.engine.vocabulary(true);
  }

  /**
   * The programs on the channels (all a phone may see) airing in the
   * windows, matches first, live first; null when the worker can't say.
   * `startsIn`: those starting in each window instead, by start, as the
   * guide lists what comes next.
   */
  async programs(
    filter: AskFilter,
    windows: TimeWindow[],
    limit: number,
    channels?: Channel[],
    startsIn = false,
  ): Promise<AskProgram[] | null> {
    const indices = channels?.map(channel => PlaylistService.indexOf(channel)).filter(index => index >= 0);
    const found = await this.engine.programmes({
      windows,
      keywords: filter.keywords,
      groups: filter.groups,
      genres: filter.genres,
      ...(indices ? { channels: indices } : {}),
      ...(startsIn ? { startsIn: true } : {}),
      limit,
      now: Date.now(),
    }, true);
    return found && found.filter(result => !guardedChannel(result.channel));
  }

  /**
   * Each AI keyword's channels, by name, group, and source name, or by name
   * alone; among `among` alone when given. Null when the worker can't say.
   */
  async rankChannels(queries: string[], limit: number, byName = false, among?: Channel[]): Promise<Channel[][] | null> {
    const subset = among?.map(channel => PlaylistService.indexOf(channel)).filter(index => index >= 0);
    // An AI keyword matches whole words and word starts, never a typo.
    const found = await this.engine.channelsOp({
      kind: 'rank', queries, limit, strict: true, byName, ...(subset ? { subset } : {}),
    }, true);
    return found?.lists ? found.lists.map(list => this.channels(list)) : null;
  }

  /** The channels in the groups, keyword matches first; null when the worker can't say. */
  async groupChannels(groups: string[], keywords: string[], limit: number): Promise<Channel[] | null> {
    const found = await this.engine.channelsOp({ kind: 'groups', groups, keywords, limit }, true);
    return found?.lists ? this.channels(found.lists[0] ?? []) : null;
  }

  /** The channel compacted names name exactly, the searched ones first; undefined when the worker can't say. */
  async exactChannel(wanted: string[], searched: CompanionChannelRow[]): Promise<Channel | null | undefined> {
    if (!wanted.length) return null;
    const indices: number[] = [];
    for (const row of searched) {
      const at = row.index === undefined ? null : PlaylistService.getByIndex(row.index);
      // A row offered for a list place stands for that entry alone.
      if (at && channelKey(at) === row.key) indices.push(row.index!);
      else indices.push(...PlaylistService.indicesOfKey(row.key));
    }
    const found = await this.engine.channelsOp({ kind: 'exact', wanted, searched: indices }, true);
    return found ? this.channels([found.channel ?? -1])[0] ?? null : undefined;
  }

  /** The longest name of a channel the request says, with the number in it; undefined when the worker can't say. */
  async spokenChannel(said: string, written: string): Promise<Channel | null | undefined> {
    const found = await this.engine.channelsOp({ kind: 'spoken', said, written }, true);
    return found ? this.channels([found.channel ?? -1])[0] ?? null : undefined;
  }

  /**
   * Whether a channel's name holds a keyword with the number, or holds the
   * number inside a keyword; null when the worker can't say.
   */
  async numberInName(keywords: string[], written: string): Promise<boolean | null> {
    if (!keywords.length) return false;
    const found = await this.engine.channelsOp({ kind: 'numbered', keywords, written }, true);
    return found ? !!found.found : null;
  }

  /**
   * Movies and series from the catalog the worker holds, once it has landed
   * or `waitMs` passed; null when it can answer for neither.
   */
  async titles(op: SearchCatalogOp, movies: boolean, series: boolean, waitMs: number): Promise<CompanionTitles | null> {
    if (!await this.catalogReady(waitMs, movies, series)) return null;
    const found = await this.engine.catalogOp(op, movies, series);
    if (!found) return null;
    const matched = found.matched;
    const named = !!matched && ((found.movies[0] ?? []).slice(0, matched.movies).some(item => !guardedTitle('movie', item))
      || (found.series[0] ?? []).slice(0, matched.series).some(item => !guardedTitle('series', item)));
    return {
      named,
      movies: found.movies.map(list => list.filter(item => !guardedTitle('movie', item))),
      series: found.series.map(list => list.filter(item => !guardedTitle('series', item))),
      counts: found.counts,
      missing: found.missing ?? { movies: false, series: false },
      incomplete: found.incomplete ?? { movies: false, series: false },
    };
  }

  /** The account changed: its catalog download stops and the worker lets the session go. */
  accountChanged(): void {
    this.generation++;
    this.invalidate();
  }

  /** The lists or the rules changed under the session: the next query indexes them again. */
  invalidate(): void {
    this.opened = null;
    this.opening = null;
    this.engine.invalidateCatalog();
    this.settle(false);
    this.catalogLanded();
  }

  /** The phone remote stopped: nothing is held for it any more. */
  release(): void {
    this.generation++;
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
    this.close();
    this.known.clear();
  }

  private channels(indices: number[]): Channel[] {
    const channels: Channel[] = [];
    for (const index of indices) {
      const channel = this.engine.channelAt(index);
      if (channel && !guardedChannel(channel)) channels.push(channel);
    }
    return channels;
  }

  // The worker drops the session and the page holds no worker for it.
  private close(): void {
    this.opened = null;
    this.opening = null;
    this.engine.abandon();
    this.settle(false);
    this.catalogLanded();
  }

  private settle(settled: boolean): void {
    for (const waiter of this.waiters.splice(0)) waiter(settled);
  }

  private catalogLanded(): void {
    for (const waiter of this.catalogWaiters.splice(0)) waiter();
  }

  // Whether a requested catalog list is in, waiting at most `waitMs` for
  // every requested one: at the deadline, whichever landed answers.
  private catalogReady(waitMs: number, movies: boolean, series: boolean): Promise<boolean> {
    const engine = this.engine;
    const landed = (): boolean => engine.active
      && !(movies && engine.catalogKindPending('movies')) && !(series && engine.catalogKindPending('series'));
    const ready = (): boolean => engine.active
      && ((movies && engine.catalogKindReady('movies') === true) || (series && engine.catalogKindReady('series') === true));
    if (landed() || !engine.active) return Promise.resolve(ready());
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(done, waitMs);
      function done(): void {
        clearTimeout(timer);
        resolve(landed());
      }
      const waiter = (): void => {
        if (landed() || !engine.active) done();
        else this.catalogWaiters.push(waiter);
      };
      this.catalogWaiters.push(waiter);
    }).then(() => ready());
  }

  // Opens, or reuses, the session on the account; true once its channels
  // and programmes have reached the worker, whether or not each was indexed.
  private open(account: PlaylistEntry | null): Promise<boolean> {
    const engine = this.engine;
    const accountId = account?.id ?? null;
    const rules = rulesEpoch();
    if (rules !== this.rules) {
      // What the worker filtered by is no longer what the rules guard, nor
      // the catalog a session let go of while idle kept loaded.
      this.rules = rules;
      this.invalidate();
    }
    // An open still under way, in the session it started, serves this request too.
    const opening = this.opening;
    if (opening && opening.accountId === accountId && engine.active && engine.session === opening.session) {
      return opening.done;
    }
    const opened = this.opened;
    if (engine.active && (engine.account?.id ?? null) === accountId && engine.heldByWorker()
      && opened && opened.session === engine.session && opened.accountId === accountId
      && opened.channels === PlaylistService.channels && opened.guideRevision === EpgService.guideRevision
      && opened.guideView === guideView()) {
      const pending = engine.pendingIndex;
      // Channels and programmes answer while a catalog list still lands,
      // unless one settled without an index whose retry is due.
      if (pending && !pending.channels && !pending.programmes
        && (!engine.workerLost || Date.now() < opened.retryAt)) return Promise.resolve(true);
      // A source that settled without an index waits for its retry.
      if (engine.workerLost && !pending && Date.now() < opened.retryAt) return Promise.resolve(true);
    }
    this.settle(false);
    // Every reuse checks the worker that holds the index, and lets a stale
    // catalog refresh.
    if (engine.prepare(account)) {
      engine.reuse();
      return Promise.resolve(true);
    }
    const channels = PlaylistService.channels;
    const guideRevision = EpgService.guideRevision;
    const view = guideView();
    let session = -1;
    const done = new Promise<boolean>(resolve => this.waiters.push(resolve)).then((settled) => {
      if (this.opening?.done === done) this.opening = null;
      if (settled) {
        this.opened = {
          accountId,
          session,
          channels,
          guideRevision,
          guideView: view,
          retryAt: Date.now() + CONFIG.SEARCH.INDEX_RETRY_DELAY_MS,
        };
      }
      return settled;
    });
    const started = engine.start('');
    session = engine.session;
    this.opening = { accountId, session, done };
    void started;
    return done;
  }
}
