import type { AudioTrackOption, Channel, PlaylistEntry, SeriesItem, SubtitleTrackOption, VodItem } from '../../types';
import { LlmService } from '../llm/llm-service';
import { LlmError } from '../llm/client';
import type { JsonSchema, NamedSchema } from '../llm/types';
import { EpgService } from '../epg-service';
import { PlaylistService } from '../playlist-service';
import { StorageService } from '../storage-service';
import { askSchema, capVocabulary, filterFromReply, SEARCH_ASK_FEATURE, type AskFilter, type AskType } from '../ask-search/ask-query';
import { askCatalogCategories, askCategoryIds, type AskCatalogCategories } from '../ask-search/catalog-source';
import { interleave, wantsType, type AskProgram } from '../ask-search/execute';
import { askWeekday, askWindows, type TimeWindow } from '../ask-search/time-window';
import { foldSearchText } from '../../utils/channel-search';
import { baseName, compactChannelName, compactName, halfWidth } from '../../utils/compact-name';
import { channelExactStreamKey, channelKey, favoriteKey } from '../../utils/channel';
import { createLogger } from '../../utils/logger';
import { CONFIG } from '../../config';
import {
  channelRow,
  COMPANION_RESULT_LIMIT,
  emptyFilter,
  guardedChannel,
  nowAiring,
  programId,
  programRow,
  titleRow,
  companionSnapshot,
  sameSnapshot,
  type CompanionSearch,
  type CompanionSnapshot,
  type CompanionTitles,
  firstChannel,
} from './companion-search';
import type {
  CompanionChannelRow, CompanionCommand, CompanionProgramRow, CompanionReply, CompanionResults, CompanionTitleRow,
} from '../../../shared/companion';
import type { VolumeAction, VolumeStatus } from '../../../shared/volume';
import { guardedPlaying, playingCatchup, playingItem, type PlayingSummary, type SeekState } from './companion-state';

const log = createLogger('CompanionAsk');

export const COMPANION_ASK_FEATURE = SEARCH_ASK_FEATURE;
const PROMPT_VERSION = 1;
const PICK_PROMPT_VERSION = 1;
export const ACTIONS = [
  'search', 'remind', 'play', 'recent', 'info', 'audio', 'subtitles', 'subtitles_off', 'pause', 'resume',
  'channel_up', 'channel_down', 'volume_up', 'volume_down', 'mute', 'unmute',
  'open_guide', 'open_settings', 'favorite_add', 'favorite_remove', 'next_episode', 'previous_episode', 'record',
  'seek_forward', 'seek_back', 'start_over', 'go_live', 'watchlist_add', 'watchlist_remove', 'replay', 'unsupported',
] as const;
export type CompanionAction = typeof ACTIONS[number];
const TRACK_LIMIT = 12;
const CHANNEL_NUMBER_LIMIT = 99999;
// A seek that says no length moves this far; none moves further than the limit.
const SEEK_STEP_SECONDS = 30;
const SEEK_LIMIT_SECONDS = 6 * 60 * 60;
// A movie or a catch-up just started has its length this soon, usually.
const SEEK_LOAD_WAIT_MS = 3000;
const SEEK_LOAD_POLL_MS = 250;
// Past any live edge: a seek there lands on the edge.
const LIVE_EDGE = Number.MAX_SAFE_INTEGER;
const PICK_CANDIDATES = 24;
const REASON_LENGTH = 140;
// Program searches without a time look this far ahead: the remote is about what's on soon.
const DEFAULT_PROGRAM_HOURS = 48;
const REMIND_DAYS = 7;
// Catch-up archives rarely reach further back.
const REPLAY_DAYS = 7;
const REPLAY_CHANNELS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_LIMIT = 20;
const UP_NEXT = 2;
// Programmes asked for past a recording's list, for those already on air it drops.
const RECORD_SPARE = 8;
const UNAVAILABLE: CompanionReply = { ok: false, error: 'unavailable' };
const ASK_CATALOG_WAIT = CONFIG.SEARCH.COMPANION_ASK_CATALOG_WAIT_MS;
const VOLUME_STEP: Record<'volume_up' | 'volume_down' | 'mute' | 'unmute', VolumeAction> = {
  volume_up: 'up', volume_down: 'down', mute: 'mute', unmute: 'unmute',
};

interface TitleEntry {
  kind: 'movie' | 'series';
  item: VodItem | SeriesItem;
}

const LANGUAGES: Record<string, string> = {
  en: 'English', de: 'German', es: 'Spanish', fr: 'French', it: 'Italian', pl: 'Polish',
  'pt-BR': 'Brazilian Portuguese', ru: 'Russian', tr: 'Turkish', uk: 'Ukrainian', 'zh-CN': 'Simplified Chinese',
};

const SYSTEM_PROMPT = [
  'You turn what a TV viewer types or says on their phone into one action on their IPTV TV app.',
  'The user message is JSON {"request":"...","playing":"live|catchup|vod|none","audio":[...],"subtitles":[...],'
    + '"types":[...],"groups":[...],"categories":[...],"genres":[...],"names_language":"..."}: the request, what plays '
    + 'now, its numbered audio and subtitle tracks, the kinds of results that exist, the names in the viewer\'s lists, '
    + 'and the language most channel and program names are written in. groups are channel groups, categories are '
    + 'movie and series categories, genres are program guide categories. A list or names_language may be missing.',
  'action, one of:',
  '- "audio" switches the audio track and "subtitles" turns subtitles on or switches them, with track the number of '
    + 'the matching entry; "subtitles_off" turns subtitles off.',
  '- "pause" and "resume" control what plays.',
  '- "recent" goes back to the channel watched before or one watched recently, described by keywords and groups '
    + '("previous channel", "go back").',
  '- "channel_up" and "channel_down" step to the next or the earlier channel in the list ("next channel", '
    + '"channel up", "channel down").',
  '- "volume_up", "volume_down", "mute", and "unmute" change the TV\'s sound.',
  '- "open_guide" and "open_settings" open the TV guide or the app\'s settings.',
  '- "favorite_add" and "favorite_remove" add a channel to favorites or remove it, the channel named in keywords or '
    + 'by its number in channel, with keywords [] for the one playing ("this channel"); a movie or series to add to '
    + 'favorites or remove from them is "watchlist_add" or "watchlist_remove" instead.',
  '- "next_episode" and "previous_episode" step through the series playing.',
  '- "record" asks to record a program, named in keywords and time, or on a channel named or numbered, with '
    + 'keywords [] for the one playing ("record this").',
  '- "seek_forward" and "seek_back" skip ahead or back in what plays, by seconds; "start_over" plays it from the '
    + 'start; "go_live" returns to the live broadcast ("back to live").',
  '- "watchlist_add" and "watchlist_remove" add a movie or series to the watchlist ("watch later") or remove it, the '
    + 'title named in keywords, with keywords [] for the one playing.',
  '- "replay" plays a program that already aired, as catch-up, named in keywords and time ("yesterday\'s news").',
  '- "unsupported" is a request to the TV that none of these actions does, such as turning it off or switching the '
    + 'input.',
  '- "info" asks only what the TV itself plays now, how long it runs, or what comes next on it ("what\'s this", '
    + '"how long is left", "what\'s next"); a request that names a channel, program, genre, or time ("what\'s on '
    + 'Bravo 4", "what sports are on tonight") is "search" instead.',
  '- "remind" finds a program and sets a reminder for it.',
  '- "play" finds a channel, program, movie, or series and starts it now.',
  '- "search" is any other request to find something.',
  'track: -1 unless action is audio or subtitles.',
  'seconds: for seek_forward and seek_back, how far the request says, in seconds ("30 seconds" 30, "5 minutes" '
    + '300); 0 when it does not say, and for any other action.',
  'channel: the number when the request switches to a channel by its place in the list, as in "channel 5", '
    + '"go to 5", "number 5", "5 台", or an ordinal such as "the first channel" (1); a request that only switches to '
    + 'it is action "play", one that favorites or records it keeps that action. -1 when the number is part of a '
    + 'channel\'s name ("Alpha-5", "Bravo 4"), when "play" or "watch" is followed by a number alone, which is a '
    + 'title ("play 4096"), and for an episode, a time, a count, or any other request.',
  'types: the kinds the request asks for (program is a TV guide listing); [] when it does not say.',
  'keywords: words a matching title, channel, or description would contain, as the request writes them, plus their '
    + 'common spellings in other languages, and for a name with a number in it, that name with the number in digits '
    + '("Alpha five" gives "Alpha5"). When names_language is given and differs from the request\'s, also give the '
    + 'words in names_language, and a channel\'s name as it is usually listed in that language. A channel\'s own name '
    + 'always goes in keywords whole, as written, even where its words are also group names; a short or familiar '
    + 'name for a channel goes with the full name it is commonly listed under. A topic no listed group, category, or '
    + 'genre covers, such as sports, news, or cooking, goes in keywords as several words its program titles contain, '
    + 'from the general to the specific (for sports: the sports, leagues, and championships). [] when the request '
    + 'names only a kind, a listed group, category, or genre, a language, a country, or a time.',
  'groups, categories, genres: names copied exactly from the given lists that match the request\'s topic, language, '
    + 'or country; [] when none clearly matches.',
  'time: when a program airs; "any" when the request gives no time. from_hour, to_hour: the hours 0-24 the request '
    + 'names, else -1.',
  'Never invent names or titles.',
].join('\n');

const PICK_PROMPT = [
  'You pick what a TV viewer should watch from their own movie and series library.',
  'The user message is JSON {"request":"...","language":"...","count":N,"titles":[...]}: the request, the language '
    + 'to write in, how many to pick, and numbered titles with their year, genre, and rating.',
  'picks: up to count titles that best fit the request, best first, each with index, the title\'s number, and '
    + 'reason, one short sentence in the language given on why it fits, without spoilers.',
  'Pick only from the list. Never invent titles.',
].join('\n');

interface Reply {
  action: CompanionAction;
  track: number;
  seconds: number;
  channel: number;
  types: AskType[];
  keywords: string[];
  groups?: string[];
  categories?: string[];
  genres?: string[];
  time: AskFilter['time'];
  from_hour: number;
  to_hour: number;
}

interface PickReply {
  picks: Array<{ index: number; reason: string }>;
}

export interface CompanionAskHost {
  account(): PlaylistEntry | null;
  playing(): PlayingSummary | null;
  previousChannel(): string | null;
  audioTracks(): AudioTrackOption[];
  selectAudioTrack(index: number): void;
  subtitleTracks(): SubtitleTrackOption[];
  selectSubtitleTrack(index: number): void;
  setPaused(paused: boolean): void;
  // `cid`: the row's entry; `index`: the list place it was offered for, while that entry is still there.
  playChannel(key: string, cid: string, index?: number): CompanionReply;
  playChannelAt(index: number): CompanionReply;
  // Channel up or down, as the TV remote's keys.
  stepChannel(up: boolean): CompanionReply;
  openSection(section: 'epg' | 'settings'): CompanionReply;
  setFavorite(key: string, on: boolean): CompanionReply;
  skipEpisode(next: boolean): CompanionReply;
  // Null where what plays can't be sought; 'loading' before it can say.
  seekState(): SeekState | 'loading' | null;
  seekTo(position: number): CompanionReply;
  // A title the phone was shown (`remember`ed); `full` where the list had no room, `same` where it already was so.
  setWatchlist(kind: 'movie' | 'series', id: string, on: boolean): CompanionReply & { full?: true; same?: true };
  volume(action: VolumeAction | 'status'): Promise<VolumeStatus>;
  // `pid` and `ordinal`: which of the programmes starting then.
  program(key: string, cid: string, start: number, pid: string, ordinal?: number, index?: number): CompanionReply;
  // An aired program as catch-up, once the archive confirms it.
  // `wanted`: whether the phone still waits, asked again after the archive loads.
  replay(
    key: string, cid: string, start: number, pid: string, wanted?: () => Promise<boolean>, ordinal?: number, index?: number,
  ): Promise<CompanionReply>;
  openTitle(kind: 'movie' | 'series', id: string): CompanionReply;
}

export function intentSchema(types: AskType[], vocabulary: { groups: string[]; categories: string[]; genres: string[] }): NamedSchema {
  const search = askSchema(types, vocabulary).schema as { properties: Record<string, JsonSchema> };
  const properties: Record<string, JsonSchema> = {
    action: { type: 'string', enum: ACTIONS.slice() },
    track: { type: 'integer', minimum: -1, maximum: TRACK_LIMIT },
    seconds: { type: 'integer', minimum: 0, maximum: SEEK_LIMIT_SECONDS },
    channel: { type: 'integer', minimum: -1, maximum: CHANNEL_NUMBER_LIMIT },
    ...search.properties,
  };
  return {
    name: 'remote_action',
    schema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
  };
}

function pickSchema(count: number, candidates: number): NamedSchema {
  return {
    name: 'title_picks',
    schema: {
      type: 'object',
      properties: {
        picks: {
          type: 'array',
          maxItems: count,
          items: {
            type: 'object',
            properties: {
              index: { type: 'integer', minimum: 0, maximum: candidates - 1 },
              reason: { type: 'string' },
            },
            required: ['index', 'reason'],
            additionalProperties: false,
          },
        },
      },
      required: ['picks'],
      additionalProperties: false,
    },
  };
}

// A reason is untrusted model text: one plain line, kept short.
export function cleanReason(text: string): string {
  const line = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return line.length > REASON_LENGTH ? `${line.slice(0, REASON_LENGTH - 1)}…` : line;
}

function trackList(tracks: Array<{ label: string }>): string[] {
  return tracks.slice(0, TRACK_LIMIT).map((track, index) => `${String(index)}: ${track.label}`);
}

interface Vocabulary {
  // The language most names are written in where their script tells it, else ''.
  script: string;
  groups: string[];
  genres: string[];
}

/**
 * The phone remote's AI: one request picks an action and, for a search, the
 * same filter AI search uses; the TV then acts on its own lists. Nothing the
 * viewer watched is sent, only the request, the track names, and the list
 * names AI search sends.
 */
export class CompanionAsk {
  constructor(private readonly host: CompanionAskHost, private readonly search: CompanionSearch) {}

  // `wanted` says whether the phone that asked still waits; nothing acts once it has gone.
  async ask(
    request: string,
    locale: string,
    signal: AbortSignal,
    wanted: () => Promise<boolean> = async () => true,
  ): Promise<CompanionReply> {
    const text = request.trim();
    if (!text) return { ok: false, error: 'invalid' };
    const account = this.host.account();
    // What the request began on, before the session opens: a switch of
    // account, list, guide, or rules since leaves nothing of it to act on or publish.
    const snapshot = companionSnapshot(account);
    // The phone remote's search session answers every lookup the request makes.
    return this.search.use(account, () => this.askOn(text, locale, account, snapshot, signal, wanted));
  }

  private async askOn(
    text: string,
    locale: string,
    account: PlaylistEntry | null,
    snapshot: CompanionSnapshot,
    signal: AbortSignal,
    wanted: () => Promise<boolean>,
  ): Promise<CompanionReply> {
    const current = (): boolean => !signal.aborted && sameSnapshot(snapshot, companionSnapshot(this.host.account()));
    try {
      const playing = this.host.playing();
      const audio = playing ? this.host.audioTracks() : [];
      const subtitles = playing ? this.host.subtitleTracks() : [];
      const [found, catalog] = await Promise.all([
        this.search.vocabulary(),
        account ? askCatalogCategories(account, signal) : Promise.resolve(null),
      ]);
      if (!current()) return { ok: false, error: 'cancelled' };
      // Without the worker's index the AI gets no list names, only the request.
      const names: Vocabulary = found ?? { script: '', groups: [], genres: [] };
      const types: AskType[] = account ? ['channel', 'program', 'movie', 'series'] : ['channel', 'program'];
      const lists = capVocabulary({
        groups: names.groups,
        categories: catalog ? catalog.names : [],
        genres: names.genres,
      }, LlmService.contextTokens());
      const message: Record<string, unknown> = {
        request: text,
        playing: playing ? playing.kind : 'none',
        types,
      };
      if (audio.length > 1) message.audio = trackList(audio);
      if (subtitles.length) message.subtitles = trackList(subtitles);
      if (lists.groups.length) message.groups = lists.groups;
      if (lists.categories.length) message.categories = lists.categories;
      if (lists.genres.length) message.genres = lists.genres;
      if (names.script) message.names_language = names.script;
      const outcome = await LlmService.run<Reply>({
        feature: COMPANION_ASK_FEATURE,
        priority: 'foreground',
        system: SYSTEM_PROMPT,
        user: JSON.stringify(message),
        schema: intentSchema(types, lists),
        promptVersion: PROMPT_VERSION,
        maxTokens: 600,
        signal,
      });
      if (!current() || !(await wanted()) || !current()) return { ok: false, error: 'cancelled' };
      const reply = outcome.value;
      const filter = filterFromReply(reply);
      const numbered = reply.action === 'play' || reply.action === 'search'
        ? await this.numbered(reply.channel, filter, text, current, wanted) : null;
      if (!current()) return { ok: false, error: 'cancelled' };
      log.info('Companion AI request', 'event=companion.ask.outcome', `action=${reply.action}`,
        `path=${numbered ? 'number' : 'action'}`, `cached=${outcome.cached ? 1 : 0}`);
      if (numbered) return numbered;
      const placed = reply.action === 'favorite_add' || reply.action === 'favorite_remove' || reply.action === 'record'
        ? await this.placed(reply.channel, filter, text) : undefined;
      const result = await this.act(reply.action, reply.track, filter, {
        text, locale, account, catalog, current, wanted, signal, placed, seconds: reply.seconds,
      });
      return current() ? result : { ok: false, error: 'cancelled' };
    } catch (error) {
      if (!current()) return { ok: false, error: 'cancelled' };
      const reason = error instanceof LlmError ? error.reason : 'error';
      log.warn('Companion AI request failed', 'event=companion.ask.outcome', 'outcome=failed', `reason=${reason}`);
      return { ok: false, error: reason === 'cap' || reason === 'quota' ? 'limit' : 'failed' };
    }
  }

  private async act(
    action: CompanionAction,
    track: number,
    filter: AskFilter,
    context: ActContext,
  ): Promise<CompanionReply> {
    const playing = this.host.playing();
    switch (action) {
      case 'audio': {
        const tracks = playing ? this.host.audioTracks() : [];
        const chosen = tracks[track];
        const before = tracks.find(item => item.active);
        if (!chosen || chosen.available === false) return { ok: true, results: empty() };
        this.host.selectAudioTrack(chosen.index);
        return { ok: true, done: {
          kind: 'audio', title: chosen.label, detail: '',
          ...(before ? { undo: { type: 'audio-track', index: before.index } } : {}),
        } };
      }
      case 'subtitles':
      case 'subtitles_off': {
        const tracks = playing ? this.host.subtitleTracks() : [];
        const before = tracks.find(item => item.active);
        const chosen = action === 'subtitles' ? tracks[track] : null;
        if (action === 'subtitles' && (!chosen || chosen.available === false)) return { ok: true, results: empty() };
        if (!playing) return { ok: true, results: empty() };
        this.host.selectSubtitleTrack(chosen ? chosen.index : -1);
        return { ok: true, done: {
          kind: chosen ? 'subtitles' : 'subtitles-off', title: chosen ? chosen.label : '', detail: '',
          undo: { type: 'subtitle-track', index: before ? before.index : -1 },
        } };
      }
      case 'pause':
      case 'resume':
        if (!playing) return { ok: true, results: empty() };
        this.host.setPaused(action === 'pause');
        return { ok: true, done: {
          kind: 'playback',
          // A guarded channel, movie, or episode stays unnamed, as in the remote's state.
          title: guardedPlaying(playing) ? '' : playing.title,
          detail: '',
        } };
      case 'recent':
        return this.recent(filter, context);
      case 'channel_up':
      case 'channel_down': {
        const stepped = this.host.stepChannel(action === 'channel_up');
        if (!stepped.ok && stepped.error === 'idle') {
          return { ok: true, done: { kind: 'info', title: '', detail: '', playing: 'none' } };
        }
        if (!stepped.ok && stepped.error === 'unavailable') {
          return { ok: true, done: { kind: 'unsupported', title: '', detail: '' } };
        }
        // The TV busy says so; a step that went nowhere found nothing to go to.
        if (!stepped.ok) return stepped.error === 'busy' ? stepped : { ok: true, results: empty() };
        const now = this.host.playing();
        const named = now && now.channel && !guardedPlaying(now) ? channelRow(now.channel) : null;
        return { ok: true, done: { kind: 'tune', title: named ? named.name : '', detail: named ? named.detail : '' } };
      }
      case 'volume_up':
      case 'volume_down':
      case 'mute':
      case 'unmute': {
        // A TV that keeps its sound to itself can't be asked; one that can and
        // didn't answer this time can be asked again.
        const status = await this.host.volume('status');
        if (!context.current()) return { ok: false, error: 'cancelled' };
        if (!status.available) return { ok: true, done: { kind: 'unsupported', title: '', detail: '' } };
        if (!(await context.wanted()) || !context.current()) return { ok: false, error: 'cancelled' };
        const volume = await this.host.volume(VOLUME_STEP[action]);
        if (!volume.available) return { ok: false, error: 'unavailable' };
        return { ok: true, done: { kind: 'volume', title: '', detail: '' }, volume };
      }
      case 'open_guide':
      case 'open_settings': {
        const section = action === 'open_guide' ? 'epg' : 'settings';
        const opened = this.host.openSection(section);
        if (!opened.ok) return opened;
        return { ok: true, done: { kind: 'section', title: '', detail: '', section } };
      }
      case 'favorite_add':
      case 'favorite_remove':
        return this.favorite(action === 'favorite_add', filter, context);
      case 'next_episode':
      case 'previous_episode': {
        const next = action === 'next_episode';
        const skipped = this.host.skipEpisode(next);
        if (!skipped.ok && skipped.error === 'idle') {
          return { ok: true, done: { kind: 'info', title: '', detail: '', playing: 'none' } };
        }
        if (!skipped.ok && skipped.error === 'busy') return skipped;
        // A movie or a channel has no episodes, and the last none after it.
        if (!skipped.ok) return { ok: true, done: { kind: 'unsupported', title: '', detail: '' } };
        const now = this.host.playing();
        const named = now && !guardedPlaying(now);
        return { ok: true, done: {
          kind: 'episode', title: named ? now.title : '', detail: named ? now.detail : '', step: next ? 'next' : 'previous',
        } };
      }
      case 'record':
        return this.record(filter, context);
      case 'seek_forward':
      case 'seek_back':
      case 'start_over':
        return this.seek(action, context);
      case 'go_live':
        return this.goLive(filter, context);
      case 'watchlist_add':
      case 'watchlist_remove':
        return this.watchlist(action === 'watchlist_add', filter, context);
      case 'unsupported': {
        const done: CompanionReply['done'] = { kind: 'unsupported', title: '', detail: '' };
        // Words that name something ("yesterday's news") still find it below the note.
        if (!filter.keywords.length) return { ok: true, done };
        const found = await this.find('search', filter, context);
        return found.ok ? { ...found, done } : found;
      }
      case 'info':
        // A request naming what to look for is a search, whatever the AI read;
        // "now" alone is what the TV plays.
        if (filter.keywords.length || filter.groups.length || filter.categories.length || filter.genres.length
          || (filter.time !== 'any' && filter.time !== 'now') || filter.fromHour >= 0 || filter.toHour >= 0) {
          return this.find('search', filter, context);
        }
        return this.info(context);
      default:
        return this.find(action, filter, context);
    }
  }

  // What plays now, and on a live channel what comes next, from the TV's own
  // lists; the AI only recognized the question. A guarded channel, movie, or
  // episode stays unnamed, as in the remote's state.
  private async info(context: ActContext): Promise<CompanionReply> {
    const playing = this.host.playing();
    if (!playing) return { ok: true, done: { kind: 'info', title: '', detail: '', playing: 'none' } };
    const kind = playing.kind !== 'vod' ? playing.kind : playing.vod && playing.vod.kind === 'episode' ? 'episode' : 'movie';
    if (guardedPlaying(playing)) return { ok: true, done: { kind: 'info', title: '', detail: '', playing: kind } };
    const channel = playing.channel;
    if (playing.kind === 'vod' || !channel) {
      return { ok: true, done: { kind: 'info', title: playing.title, detail: playing.detail, playing: kind } };
    }
    const id = EpgService.findChannelId(channel);
    const now = Date.now();
    const catchup = playing.kind === 'catchup' && playing.catchupStart !== null;
    const aired = catchup ? null : nowAiring(channel, now);
    const airing = catchup ? playingCatchup(playing)
      : aired ? { title: aired.title, start: aired.start.getTime(), stop: aired.stop.getTime() } : null;
    const done: CompanionReply['done'] = { kind: 'info', title: channel.name, detail: airing ? airing.title : '', playing: kind };
    if (airing) {
      done.start = airing.start;
      done.stop = airing.stop;
    }
    // By start, as the guide's time index lists it, whatever the feed's order.
    const next = playing.kind === 'live' && id
      ? await this.search.programs(emptyFilter([]), [[airing ? airing.stop : now, Infinity]], UP_NEXT, [channel], true)
      : [];
    if (!context.current()) return { ok: false, error: 'cancelled' };
    return {
      ok: true,
      done,
      results: { channels: [], programs: (next ?? []).map(result => programRow(result, now)), titles: [] },
    };
  }

  // The channel the request names exactly or numbers, else the one playing.
  // A favorite stays, so a name found only loosely ("sports" in "Alpha
  // Sports") is listed, not taken, even where it finds one channel. Never a
  // guarded channel, and never the one playing for a request that names something.
  private async favorite(on: boolean, filter: AskFilter, context: ActContext): Promise<CompanionReply> {
    let channel = await this.namedChannel(filter, context);
    if (!context.current()) return { ok: false, error: 'cancelled' };
    if (channel === undefined) return UNAVAILABLE;
    if (!channel && filter.keywords.length) {
      const lists = await this.search.rankChannels(filter.keywords, COMPANION_RESULT_LIMIT, true);
      if (!context.current()) return { ok: false, error: 'cancelled' };
      if (!lists) return UNAVAILABLE;
      const ranked = interleave(lists, COMPANION_RESULT_LIMIT);
      if (!ranked.length) return { ok: true, results: empty() };
      // Listed to tune, with the note to name one exactly.
      return {
        ok: true,
        done: { kind: 'pick', title: '', detail: '' },
        results: { channels: ranked.map(item => channelRow(item)), programs: [], titles: [] },
      };
    }
    if (!channel && !filter.keywords.length && !filter.groups.length && !filter.categories.length
      && !filter.genres.length && context.placed === undefined) {
      const playing = this.host.playing();
      if (!playing) return { ok: true, done: { kind: 'info', title: '', detail: '', playing: 'none' } };
      // A movie or an episode is no channel to add.
      if (!playing.channel) return { ok: true, done: { kind: 'unsupported', title: '', detail: '' } };
      if (!guardedPlaying(playing)) channel = playing.channel;
    }
    if (!channel) return { ok: true, results: empty() };
    // The lookups took a while: only a phone that still waits changes favorites.
    if (!(await context.wanted()) || !context.current()) return { ok: false, error: 'cancelled' };
    const row = channelRow(channel);
    const favorites = StorageService.getFavorites();
    const was = favorites.includes(favoriteKey(channel, favorites));
    const set = this.host.setFavorite(row.key, on);
    if (!set.ok) return set;
    return { ok: true, done: {
      kind: 'favorite', title: row.name, detail: '', on,
      // Already so: there is nothing to undo.
      ...(was !== on ? { undo: { type: 'favorite', key: row.key, on: was } } : { already: true }),
    } };
  }

  // The channel a request names exactly, else the one its number places;
  // undefined when the worker can't say which it names.
  private async namedChannel(filter: AskFilter, context: ActContext): Promise<Channel | null | undefined> {
    const channel = filter.keywords.length
      ? await this.search.exactChannel(filter.keywords.map(compactChannelName).filter(Boolean), [])
      : null;
    if (channel === undefined) return undefined;
    return channel ?? context.placed ?? null;
  }

  // The channel at a number the request writes, as `numbered` checks it.
  private async placed(number: number, filter: AskFilter, text: string): Promise<Channel | null | undefined> {
    if (!await this.listNumber(number, filter, text)) return undefined;
    const channel = PlaylistService.getByIndex(number - 1);
    return channel && !guardedChannel(channel) ? channel : null;
  }

  // The TV can't record: the programs asked for are listed, each a reminder
  // away. A request naming only a channel, a number, a time, or nothing gets
  // what comes next on that channel, or on the live one playing.
  private async record(filter: AskFilter, context: ActContext): Promise<CompanionReply> {
    const done: CompanionReply['done'] = { kind: 'record', title: '', detail: '' };
    const now = Date.now();
    const listed = (programs: CompanionProgramRow[]): CompanionReply => ({
      ok: true, done, results: { channels: [], programs, titles: [] },
    });
    // "Now" asks for what plays, which can't be set a reminder for: what comes next.
    const time = filter.time === 'now' ? 'any' : filter.time;
    if (filter.keywords.length || filter.groups.length || filter.genres.length) {
      const found = await this.find('record', { ...filter, types: ['program'], time }, context);
      if (!found.ok) return found;
      const programs = (found.results ?? empty()).programs;
      if (programs.length || !filter.keywords.length) return listed(programs);
    }
    let channel = await this.namedChannel(filter, context);
    if (!context.current()) return { ok: false, error: 'cancelled' };
    if (channel === undefined) return UNAVAILABLE;
    if (!channel && !filter.keywords.length && context.placed === undefined) {
      const playing = this.host.playing();
      channel = playing && playing.kind === 'live' && playing.channel && !guardedPlaying(playing) ? playing.channel : null;
    }
    const id = channel ? EpgService.findChannelId(channel) : null;
    if (!channel || !id) return listed([]);
    const windows = askWindows(time, filter.fromHour, filter.toHour, now);
    const count = windows ? COMPANION_RESULT_LIMIT : UP_NEXT;
    // What starts in each window, window by window, as the guide lists it;
    // one starting right now is on air, so a few more are asked for.
    const found = await this.search.programs(
      emptyFilter([]),
      windows ? windows.map(([from, to]): TimeWindow => [Math.max(from, now), to]) : [[now, Infinity]],
      count + RECORD_SPARE,
      [channel],
      true,
    );
    if (!context.current()) return { ok: false, error: 'cancelled' };
    if (!found) return UNAVAILABLE;
    return listed(found
      .filter(result => result.programme.start.getTime() > now)
      .slice(0, count)
      .map(result => programRow(result, now)));
  }

  // The title the request names exactly, else the movie or series playing.
  // A watchlist entry stays, so a title found only loosely is listed, not
  // taken. Never a guarded title.
  private async watchlist(on: boolean, filter: AskFilter, context: ActContext): Promise<CompanionReply> {
    const unsupported: CompanionReply = { ok: true, done: { kind: 'unsupported', title: '', detail: '' } };
    const pick: CompanionReply = { ok: true, done: { kind: 'pick', title: '', detail: '' } };
    const account = context.account;
    if (!account) return unsupported;
    const movies = wantsType(filter, 'movie', false);
    const series = wantsType(filter, 'series', false);
    let target: { kind: 'movie' | 'series'; item: VodItem | SeriesItem } | null = null;
    // A kind of title ("a comedy") names none to take, nor the one playing.
    if (!filter.keywords.length && (filter.categories.length || filter.groups.length || filter.genres.length)) {
      const { rows, unavailable } = await this.titles(filter, context, movies, series);
      if (!context.current()) return { ok: false, error: 'cancelled' };
      if (unavailable) return UNAVAILABLE;
      return rows.length
        ? { ...pick, results: { channels: [], programs: [], titles: rows.slice(0, COMPANION_RESULT_LIMIT) } }
        : { ok: true, results: empty() };
    }
    if (filter.keywords.length) {
      // A title named as listed, else as it reads without the tags, year, and
      // quality providers add ("|EN| Alpha (2010) 4K"). One only: several (a
      // movie and a series, one per quality, or two titles asked for) are the
      // viewer's to pick.
      const named = await this.search.titles(
        { kind: 'exact', names: filter.keywords.map(compactName).filter(Boolean) }, movies, series, ASK_CATALOG_WAIT,
      );
      if (!context.current()) return { ok: false, error: 'cancelled' };
      if (!named) return UNAVAILABLE;
      const seen: Record<string, true> = {};
      let found: TitleEntry[] = [];
      const add = (kind: 'movie' | 'series', items: Array<VodItem | SeriesItem>): void => {
        for (const item of items) {
          const key = `${kind}:${titleId({ kind, item })}`;
          if (seen[key]) continue;
          seen[key] = true;
          found.push({ kind, item });
        }
      };
      add('movie', named.movies[0] ?? []);
      add('series', named.series[0] ?? []);
      // Removing: of those, the one on the watchlist.
      if (!on) {
        const listed = found.filter(entry => StorageService.isWatchlisted(
          account.id, entry.kind === 'movie' ? 'vod' : 'series', titleId(entry)));
        if (listed.length) found = listed;
      }
      // A list the worker could not answer for, or one missing categories,
      // may hold another match: the one found is no sure pick then.
      const unsure = uncertain(named, movies, series);
      if (found.length === 1 && !unsure) target = found[0];
      if (!target) {
        const { rows, unavailable } = await this.titles(filter, context, movies, series);
        if (!context.current()) return { ok: false, error: 'cancelled' };
        if (unavailable) return UNAVAILABLE;
        if (!rows.length) return { ok: true, results: empty() };
        // Listed to open, with the note to name one exactly.
        return { ...pick, results: { channels: [], programs: [], titles: rows.slice(0, COMPANION_RESULT_LIMIT) } };
      }
    } else {
      const playing = this.host.playing();
      if (!playing) return { ok: true, done: { kind: 'info', title: '', detail: '', playing: 'none' } };
      const vod = playing.vod;
      const owner = vod && vod.kind === 'episode' ? vod.watchlistOwner : null;
      const id = vod && vod.kind === 'vod' ? vod.itemId : owner && owner.kind === 'series' ? owner.itemId : '';
      // A channel, or a guarded title, is none to add.
      if (!id || guardedPlaying(playing) || (vod && vod.accountId !== account.id)) return unsupported;
      const kind = vod && vod.kind === 'vod' ? 'movie' as const : 'series' as const;
      const loaded = await this.search.titles({ kind: 'id', id }, kind === 'movie', kind === 'series', ASK_CATALOG_WAIT);
      if (!context.current()) return { ok: false, error: 'cancelled' };
      const item: VodItem | SeriesItem | undefined = loaded
        ? (kind === 'movie' ? loaded.movies[0]?.[0] : loaded.series[0]?.[0]) : undefined;
      // A list that failed to load can't say.
      if (!loaded) return UNAVAILABLE;
      if (!item && !(kind === 'movie' ? loaded.counts.movies : loaded.counts.series)) {
        return { ok: true, results: empty() };
      }
      if (!item) return unsupported;
      target = { kind, item };
    }
    if (!(await context.wanted()) || !context.current()) return { ok: false, error: 'cancelled' };
    const row = this.titleRow(target.kind, target.item);
    const set = this.host.setWatchlist(row.kind, row.id, on);
    if (!set.ok) return set;
    if (set.full) return { ok: true, done: { kind: 'watchlist-full', title: '', detail: '' } };
    return { ok: true, done: {
      kind: 'watchlist', title: row.name, detail: '', on,
      ...(set.same ? { already: true } : { undo: { type: 'watchlist', kind: row.kind, id: row.id, on: !on } }),
    } };
  }

  // A skip within what plays, or back to its start, with an undo to where it was.
  private async seek(action: 'seek_forward' | 'seek_back' | 'start_over', context: ActContext): Promise<CompanionReply> {
    const state = await this.loadedSeekState(context);
    if (state === 'cancelled') return { ok: false, error: 'cancelled' };
    const playing = this.host.playing();
    if (!playing) return { ok: true, done: { kind: 'info', title: '', detail: '', playing: 'none' } };
    // Still loading after a wait: the phone may ask again.
    if (state === 'loading') return { ok: false, error: 'unavailable' };
    if (!state) return { ok: true, done: { kind: 'unseekable', title: '', detail: '' } };
    const asked = Math.min(SEEK_LIMIT_SECONDS, Math.max(0, Math.round(context.seconds ?? 0))) || SEEK_STEP_SECONDS;
    if (action === 'seek_forward' && state.atLive) return { ok: true, done: { kind: 'seek', title: '', detail: '', seek: 'live' } };
    // A timeshift starts over at the start of the program on air, as far back
    // as it holds; its media times are its own, but how far behind live is not.
    let start = state.start;
    if (action === 'start_over' && state.live) {
      const airing = playing.channel ? nowAiring(playing.channel, Date.now()) : null;
      if (!airing) return { ok: true, done: { kind: 'unseekable', title: '', detail: '' } };
      start = Math.max(state.start, state.end - (Date.now() - airing.start.getTime()) / 1000);
    }
    // Clamped inside what plays, never the other way: at a live edge the
    // position may sit past the latest point a seek lands on.
    const target = action === 'start_over' ? start : action === 'seek_forward'
      ? Math.max(state.position, Math.min(state.end, state.position + asked))
      : Math.min(state.position, Math.max(state.start, state.position - asked));
    const moved = Math.round(target - state.position);
    // Already at the end it was sent to: a timeshift at its live edge is live.
    if (action !== 'start_over' && !moved) {
      return { ok: true, done: action === 'seek_forward' && state.live
        ? { kind: 'seek', title: '', detail: '', seek: 'live' }
        : { kind: action === 'seek_forward' ? 'at-end' : 'at-start', title: '', detail: '' } };
    }
    const sought = this.host.seekTo(target);
    if (!sought.ok) return sought;
    // A seek before a live channel's timeshift plays its archive instead, so
    // the undo tunes the channel live again; one up to now in a catch-up of
    // the program on air goes live, and the undo replays it from where it was.
    const after = this.host.playing();
    const channel = playing.channel;
    // An undo names what played, which the phone may not learn of a guarded one.
    const named = !guardedPlaying(playing);
    if (channel && playing.kind === 'catchup' && after?.kind === 'live' && playing.catchupStart !== null) {
      const undo = named ? replayUndo(playing) : null;
      return { ok: true, done: { kind: 'seek', title: '', detail: '', seek: 'live', ...(undo ? { undo } : {}) } };
    }
    const leftLive = playing.kind === 'live' && after?.kind === 'catchup';
    // The archive starts at least a little behind now, so say where it did.
    let seconds = moved;
    if (leftLive && after?.catchupStart !== null && after?.catchupStart !== undefined) {
      const landed = this.host.seekState();
      if (landed && landed !== 'loading') seconds = -Math.round((Date.now() - after.catchupStart) / 1000 - landed.position);
    }
    return { ok: true, done: {
      kind: 'seek', title: '', detail: '',
      ...(action === 'start_over' ? { seek: 'start' as const } : { seek: 'by' as const, seconds }),
      // From live, the undo goes back to live, wherever the edge has moved by then.
      ...(named ? { undo: leftLive && channel
        ? tuneCommand(channelRow(channel))
        : { type: 'seek', position: state.atLive ? LIVE_EDGE : state.position, item: playingItem(playing) } } : {}),
    } };
  }

  // Back to the live broadcast: a timeshift to its edge, a catch-up to its
  // channel live, and anything else to the live channel watched last.
  private async goLive(filter: AskFilter, context: ActContext): Promise<CompanionReply> {
    const playing = this.host.playing();
    if (playing && playing.kind === 'catchup' && playing.channel) {
      // A guarded catch-up, wherever a rebind moved its channel, is no channel the phone may tune.
      if (guardedPlaying(playing)) return { ok: true, done: { kind: 'unsupported', title: '', detail: '' } };
      const row = channelRow(playing.channel);
      const tuned = this.tune(row);
      if (!tuned.ok && tuned.error === 'missing') return { ok: true, done: { kind: 'unsupported', title: '', detail: '' } };
      if (!tuned.ok) return tuned;
      return { ok: true, done: { kind: 'seek', title: row.name, detail: '', seek: 'live', playing: 'live' } };
    }
    if (playing && playing.kind === 'live') {
      // A channel that plays a movie file may still be loading it.
      const state = await this.loadedSeekState(context);
      if (state === 'cancelled') return { ok: false, error: 'cancelled' };
      if (state === 'loading') return { ok: false, error: 'unavailable' };
      // A channel that plays a movie file has no live broadcast to return to.
      if (state && !state.live) return { ok: true, done: { kind: 'unsupported', title: '', detail: '' } };
      if (state && !state.atLive && state.end - state.position >= 1) {
        const sought = this.host.seekTo(state.end);
        if (!sought.ok) return sought;
        return { ok: true, done: {
          kind: 'seek', title: '', detail: '', seek: 'live',
          ...(guardedPlaying(playing) ? {} : { undo: { type: 'seek', position: state.position, item: playingItem(playing) } }),
        } };
      }
      return { ok: true, done: { kind: 'seek', title: '', detail: '', seek: 'live' } };
    }
    return this.recent({ ...filter, keywords: [], groups: [] }, context);
  }

  // Where what plays can be sought, once a movie or a catch-up just started
  // has its length, waiting a little for it; 'cancelled' once the phone that
  // asked has gone meanwhile.
  private async loadedSeekState(context: ActContext): Promise<SeekState | 'loading' | 'cancelled' | null> {
    let state = this.host.seekState();
    if (state !== 'loading') return state;
    for (let waited = 0; state === 'loading' && waited < SEEK_LOAD_WAIT_MS; waited += SEEK_LOAD_POLL_MS) {
      await new Promise(resolve => setTimeout(resolve, SEEK_LOAD_POLL_MS));
      if (!context.current()) return 'cancelled';
      state = this.host.seekState();
    }
    return await context.wanted() && context.current() ? state : 'cancelled';
  }

  // A channel watched before, picked here from what the request describes.
  private async recent(filter: AskFilter, context: ActContext): Promise<CompanionReply> {
    const current = this.host.playing()?.channel;
    const recent: Channel[] = [];
    // The channel on before the latest switch comes first, as the TV remote's
    // previous channel, though it played too briefly to join the history.
    // While live plays, the one before it; else the last live one.
    const previous = this.host.previousChannel();
    const keys = (previous ? [previous] : []).concat(StorageService.getRecentlyWatchedLive().map(entry => entry.channelKey));
    for (const key of keys) {
      if (recent.length >= RECENT_LIMIT) break;
      const channel = firstChannel(key, 'history');
      if (!channel || guardedChannel(channel) || recent.indexOf(channel) >= 0) continue;
      if (current && channelKey(current) === channelKey(channel)) continue;
      recent.push(channel);
    }
    let candidates = recent;
    if (filter.groups.length) candidates = candidates.filter(channel => filter.groups.indexOf(channel.group.trim()) >= 0);
    const wanted = filter.keywords.map(compactChannelName).filter(Boolean);
    let exact = wanted.length ? candidates.find(channel => wanted.includes(compactChannelName(channel.name))) : null;
    if (!exact && wanted.length) {
      const bases = filter.keywords.map(baseName).filter(Boolean);
      exact = candidates.find(channel => bases.includes(baseName(channel.name)));
    }
    // A word that names neither a recent channel nor any channel exactly
    // ("live", which some other name may hold) names none to go back to.
    const keywords: string[] = [];
    const limit = Math.max(1, recent.length);
    for (const keyword of exact ? [] : filter.keywords) {
      const ranked = await this.search.rankChannels([keyword], limit, false, recent);
      const listed = await this.search.exactChannel([compactChannelName(keyword)].filter(Boolean), []);
      if (!ranked || listed === undefined) return UNAVAILABLE;
      if (ranked[0].length || listed) keywords.push(keyword);
    }
    if (keywords.length) {
      const lists = await this.search.rankChannels(keywords, limit, false, candidates);
      if (!lists) return UNAVAILABLE;
      const ranked = interleave(lists, recent.length);
      if (ranked.length) candidates = candidates.filter(channel => ranked.indexOf(channel) >= 0);
      else if (!filter.groups.length) candidates = [];
    }
    if (!context.current()) return { ok: false, error: 'cancelled' };
    const channel = exact ?? candidates[0];
    if (!channel) return { ok: true, results: empty() };
    if (!(await context.wanted()) || !context.current()) return { ok: false, error: 'cancelled' };
    const row = channelRow(channel);
    const tuned = this.tune(row);
    if (!tuned.ok) return tuned;
    return { ok: true, done: { kind: 'tune', title: row.name, detail: row.detail } };
  }

  // The channel the remote's digits would tune: its place in the list, as
  // the player's banner numbers it. The AI's number is untrusted: one the
  // request doesn't write, a number that is a title ("4096") or part of a
  // channel's name ("Alpha-5"), or no unguarded channel there, goes the
  // normal way (null), so a guarded place reads as an empty one.
  private async numbered(
    number: number,
    filter: AskFilter,
    text: string,
    current: () => boolean,
    wanted: () => Promise<boolean>,
  ): Promise<CompanionReply | null> {
    if (!await this.listNumber(number, filter, text)) return null;
    const plain = halfWidth(text);
    const written = String(number);
    // The request itself may name a channel with the number ("play Bravo 4")
    // where the AI read only a number. Where another channel sits at that
    // number, the viewer picks between the two. A guarded name reads as no
    // name, so how the request goes never tells it is there.
    const spoken = await this.search.spokenChannel(compactChannelName(plain), written);
    // Which channel the request names can't be told: the number tunes nothing.
    if (spoken === undefined) return null;
    if (!current()) return { ok: false, error: 'cancelled' };
    const placed = PlaylistService.getByIndex(number - 1);
    const open = placed && !guardedChannel(placed) ? placed : null;
    // The lookups may outlast the phone's wait: tune only for one still waiting.
    const still = async (): Promise<boolean> => await wanted() && current();
    if (spoken) {
      const row = channelRow(spoken);
      if (open && channelKey(open) !== row.key) {
        return { ok: true, results: { channels: [row, { ...channelRow(open), index: number - 1 }], programs: [], titles: [] } };
      }
      if (!await still()) return { ok: false, error: 'cancelled' };
      const tuned = this.tune(row);
      if (!tuned.ok) return tuned;
      return { ok: true, done: { kind: 'tune', title: row.name, detail: row.detail } };
    }
    if (!open) return null;
    if (!await still()) return { ok: false, error: 'cancelled' };
    const row = channelRow(open);
    const tuned = this.host.playChannelAt(number - 1);
    if (!tuned.ok) return tuned;
    return { ok: true, done: { kind: 'tune', title: row.name, detail: row.detail } };
  }

  // Whether the AI's number is a place in the list the request writes: not
  // one the request doesn't write, a title ("play 4096"), or part of a
  // channel's name ("Alpha-5").
  private async listNumber(number: number, filter: AskFilter, text: string): Promise<boolean> {
    if (number <= 0) return false;
    const digits = halfWidth(text).match(/\d+/g);
    // With no digits, as in "五台", the number is in words.
    if (digits && digits.map(Number).indexOf(number) < 0) return false;
    const written = String(number);
    // A keyword in digits that is the number alone is a title ("play 4096");
    // the same number in words ("五") is how the request said the number.
    if (filter.keywords.some(keyword => /\d/.test(halfWidth(keyword)) && compactChannelName(keyword) === written)) return false;
    const named = filter.keywords.map(compactChannelName).filter(keyword => keyword !== written && keyword.indexOf(written) >= 0);
    // A worker that can't tell lets no number through: it might be a name's.
    return await this.search.numberInName(named, written) === false;
  }

  private async find(requested: CompanionAction, filter: AskFilter, context: ActContext): Promise<CompanionReply> {
    const now = Date.now();
    const ahead = askWindows(filter.time, filter.fromHour, filter.toHour, now);
    // Playing what has aired ("play yesterday's news") is a replay.
    const action: CompanionAction = requested === 'play' && ahead && ahead.length && ahead.every(([, to]) => to <= now)
      ? 'replay' : requested;
    // A replay reads a weekday or hours as the latest so far.
    const asked = action === 'replay' ? askWindows(filter.time, filter.fromHour, filter.toHour, now, true) : ahead;
    const timed = !!asked;
    const wants = (type: AskType): boolean => wantsType(filter, type, timed);
    const results = empty();
    // Each kind looked up, and those the worker could not answer: when it
    // answered none of them, the phone hears so rather than nothing found.
    let looked = 0;
    let unanswered = 0;
    const answered = (ok: boolean): void => {
      looked++;
      if (!ok) unanswered++;
    };
    // What the worker can't answer finds nothing; an abandoned request stops.
    let programsUnavailable = false;
    const programsIn = async (
      scoped: AskFilter,
      spans: TimeWindow[],
      on?: Channel[],
    ): Promise<AskProgram[] | null> => {
      const found = await this.search.programs(scoped, spans, limit, on);
      if (!found) programsUnavailable = true;
      return context.current() ? found ?? [] : null;
    };
    // The words a program's title is to have: not a channel's name the request gives.
    let titleWords = filter.keywords;
    // Channels named exactly, whose programs alone are searched.
    let onChannels: Channel[] = [];
    // No program had the title words, so the channel's are listed, not acted on.
    let unnamed = false;
    let windows: TimeWindow[] = [];
    // Every aired candidate a replay may pick from, before the list is cut.
    let aired: CompanionProgramRow[] = [];
    const limit = COMPANION_RESULT_LIMIT * (action === 'record' || action === 'replay' ? 4 : 1);

    if (wants('channel')) {
      let ranked: Channel[] | null;
      if (filter.groups.length) {
        ranked = await this.search.groupChannels(filter.groups, filter.keywords, COMPANION_RESULT_LIMIT);
      } else {
        const lists = await this.search.rankChannels(filter.keywords, COMPANION_RESULT_LIMIT);
        ranked = lists && interleave(lists, COMPANION_RESULT_LIMIT);
      }
      if (!context.current()) return { ok: false, error: 'cancelled' };
      answered(!!ranked);
      results.channels = (ranked ?? []).map(channel => channelRow(channel));
    }

    if (wants('program') && (filter.keywords.length || filter.groups.length || filter.genres.length || timed)) {
      // A recording lists only what a reminder can still be set for, so those
      // on air, which rank first, are dropped before the limit.
      const days = action === 'remind' || action === 'record' ? REMIND_DAYS * 24 : DEFAULT_PROGRAM_HOURS;
      // A replay looks back, as far as archives reach, and only at what aired.
      windows = (asked ?? [action === 'replay'
        ? [now - REPLAY_DAYS * 24 * 60 * 60 * 1000, now] : [now, now + days * 60 * 60 * 1000]])
        .map(([from, to]): TimeWindow => action === 'replay' ? [from, Math.min(to, now)]
          : [action === 'remind' || action === 'record' ? Math.max(from, now) : from, to])
        .filter(([from, to]) => to > from);
      // Channels named exactly ("what's on Alpha and Beta tonight") are where their programs are.
      // Only a channel's whole name: a word that is a name only once a tag or
      // a quality is taken off ("News" for "XX: News HD") stays a title word.
      const named: Array<{ keyword: string; channel: Channel | null }> = [];
      for (const keyword of filter.keywords) {
        const channel = await this.search.exactChannel([compactChannelName(keyword)].filter(Boolean), []);
        if (channel === undefined) programsUnavailable = true;
        named.push({ keyword, channel: channel && compactChannelName(channel.name) === compactChannelName(keyword) ? channel : null });
      }
      if (!context.current()) return { ok: false, error: 'cancelled' };
      const placed = context.placed ? [context.placed] : [];
      const exact = named.map(entry => entry.channel).filter((channel): channel is Channel => !!channel).concat(placed);
      // The very entries found, which a stream listed twice tells apart: each
      // has a guide of its own.
      onChannels = exact.filter((channel, index) => exact.indexOf(channel) === index);
      if (onChannels.length) titleWords = named.filter(entry => !entry.channel).map(entry => entry.keyword);
      const collect = async (spans: TimeWindow[]): Promise<AskProgram[] | null> => {
        if (!spans.length) return [];
        if (!onChannels.length) return programsIn(filter, spans);
        // Ranked as any search, on those channels alone; their groups are no question.
        const scoped: AskFilter = { ...filter, keywords: titleWords, groups: [] };
        const found = await programsIn(scoped, spans, onChannels);
        if (!found || !titleWords.length) return found;
        // A program the request names has a title word, also inside a title
        // that runs words together ("国际足球赛场"), which is no word start; a
        // genre alone fills the list with others, so the titles decide.
        const words = titleWords.map(foldSearchText);
        const titled = (list: AskProgram[]): AskProgram[] => list.filter(({ programme }) =>
          words.some(word => foldSearchText(programme.title).indexOf(word) >= 0));
        if (titled(found).length) return found;
        const all = await programsIn({ ...scoped, keywords: [] }, spans, onChannels);
        if (!all) return null;
        const hits = titled(all);
        unnamed = !hits.length;
        return hits.length ? hits : all;
      };
      let programs = await collect(windows);
      if (!programs) return { ok: false, error: 'cancelled' };
      // One that already aired is nothing the phone can be reminded of, so a
      // search lists it only for a time asked, with catch-up where it has
      // one; a replay takes only those, which the rank lists latest first.
      const keep = (list: AskProgram[]): CompanionProgramRow[] => {
        const rows = list.map(result => programRow(result, now));
        return action === 'replay'
          ? rows.filter(row => row.stop <= now)
          : rows.filter(row => (row.stop > now || (action === 'search' && timed))
            && (action !== 'record' || row.start > now));
      };
      let kept = keep(programs);
      // A day that has reached today with nothing aired yet ("the 8pm news" at
      // 20:30, "Monday's news" on a Monday morning) is the one before: the day
      // before for today or hours, the week before for a weekday or weekend.
      const back = filter.time === 'today' || filter.time === 'tonight' || filter.time === 'yesterday'
        || filter.time === 'any' ? 1 : askWeekday(filter.time) >= 0 || filter.time === 'weekend' ? 7 : 0;
      if (action === 'replay' && back && !kept.length && asked && windows.some(([, to]) => to >= now)) {
        unnamed = false;
        programs = await collect(asked.map(([from, to]): TimeWindow => [from - back * DAY_MS, Math.min(to - back * DAY_MS, now)])
          .filter(([from, to]) => to > from));
        if (!programs) return { ok: false, error: 'cancelled' };
        kept = keep(programs);
      }
      if (action === 'replay') aired = kept;
      results.programs = kept.slice(0, COMPANION_RESULT_LIMIT);
      answered(!programsUnavailable);
    }

    let reasons: Record<string, string> | null = null;
    // Titles were asked for, but a list could not say all it holds: one it
    // could not answer for at all, or one missing categories.
    let titlesUnsure = false;
    let titlesMissing = false;
    // The request's words named a title.
    let titlesNamed = false;
    const account = context.account;
    if (account && (wants('movie') || wants('series'))) {
      const { rows: titles, named, matched, unavailable, unsure, missing } = await this.titles(filter, context, wants('movie'), wants('series'));
      if (!context.current()) return { ok: false, error: 'cancelled' };
      answered(!unavailable);
      titlesUnsure = !!unavailable || !!unsure;
      titlesMissing = !!unavailable || !!missing;
      titlesNamed = (named && titles.length > 0) || !!matched;
      if (titles.length > 1 && named) {
        // Named titles: the keyword rank is the answer.
        results.titles = titles.slice(0, COMPANION_RESULT_LIMIT);
      } else if (titles.length > 1) {
        const picked = await this.pick(context, titles, action === 'play' ? 1 : 3);
        if (!context.current()) return { ok: false, error: 'cancelled' };
        results.titles = picked ? picked.titles : titles.slice(0, COMPANION_RESULT_LIMIT);
        reasons = picked ? picked.reasons : null;
      } else {
        results.titles = titles;
      }
    }

    if (looked && unanswered === looked) return UNAVAILABLE;
    // Finding may have taken a while (a catalog, a second model call); act
    // only for a phone that still waits, on the lists it asked about.
    if ((action === 'remind' || action === 'replay')
      && (!(await context.wanted()) || !context.current())) {
      return { ok: false, error: 'cancelled' };
    }

    if (action === 'remind' && !unnamed) {
      const next = results.programs.find(program => !program.live && program.start > now);
      if (next) {
        const set = next.reminder ? { ok: true, reminder: true }
          : next.index !== undefined ? this.host.program(next.key, next.cid, next.start, next.pid, next.ordinal ?? 0, next.index)
            : this.host.program(next.key, next.cid, next.start, next.pid, next.ordinal ?? 0);
        if (set.ok) {
          next.reminder = true;
          return {
            ok: true,
            done: {
              kind: 'reminder', title: next.title, detail: next.channel, start: next.start,
              undo: { type: 'unremind', key: next.key, start: next.start },
            },
            results: { ...results, programs: results.programs.filter(program => program !== next) },
          };
        }
      }
    }

    if (action === 'replay') {
      // Only a program the request names plays at once; a time or a channel alone lists.
      const titled = (words: string[]) => (program: CompanionProgramRow): boolean => program.stop <= now
        && !!program.replay && words.some(word => foldSearchText(program.title).indexOf(foldSearchText(word)) >= 0);
      let candidates = unnamed ? [] : aired.filter(titled(titleWords));
      // A channel's name may also be a title's word ("News"): any channel's program titled so.
      if (!candidates.length && onChannels.length && !titleWords.length && filter.keywords.length && windows.length) {
        const any = await programsIn(filter, windows);
        if (!any) return { ok: false, error: 'cancelled' };
        candidates = any.map(result => programRow(result, now)).filter(titled(filter.keywords));
      }
      const still = async (): Promise<boolean> => context.current() && await context.wanted() && context.current();
      // Each channel tried may load its archive: a few, then the phone hears.
      const tried: string[] = [];
      let untried = false;
      for (const chosen of candidates) {
        if (tried.indexOf(chosen.key) < 0) {
          if (tried.length >= REPLAY_CHANNELS) {
            untried = true;
            break;
          }
          tried.push(chosen.key);
        }
        const played = chosen.index !== undefined
          ? await this.host.replay(chosen.key, chosen.cid, chosen.start, chosen.pid, still, chosen.ordinal ?? 0, chosen.index)
          : await this.host.replay(chosen.key, chosen.cid, chosen.start, chosen.pid, still, chosen.ordinal ?? 0);
        // Two programs starting together on a channel are two rows, and so
        // are those of two entries of one stream, each with its own guide.
        const same = (program: CompanionProgramRow): boolean => program.key === chosen.key
          && program.index === chosen.index
          && program.start === chosen.start && (program.ordinal ?? 0) === (chosen.ordinal ?? 0);
        if (played.ok) {
          return {
            ok: true,
            done: { kind: 'replay', title: chosen.title, detail: chosen.channel, start: chosen.start },
            results: { ...results, programs: results.programs.filter(program => !same(program)) },
          };
        }
        if (played.error === 'busy' || played.error === 'cancelled') return played;
        // The archive has it not: the next one named.
        results.programs.forEach((program) => { if (same(program)) program.replay = false; });
      }
      // What the request names aired, but catch-up plays none of it, or none
      // aired catch-up plays at all: said so, with what was found.
      const words = titleWords.map(foldSearchText);
      const named = candidates.length > 0 || (!unnamed && words.length > 0 && aired.some(program =>
        words.some(word => foldSearchText(program.title).indexOf(word) >= 0)));
      if (results.programs.length && !untried && (named || !results.programs.some(program => program.replay))) {
        return { ok: true, done: { kind: 'no-replay', title: '', detail: '' }, results };
      }
      return { ok: true, results };
    }

    if (action === 'play') {
      const named = (text: string): boolean => {
        const folded = foldSearchText(text);
        return filter.keywords.some(keyword => folded.indexOf(foldSearchText(keyword)) >= 0);
      };
      // However the name is spaced, marked, or numbered ("Alpha 5", "Alpha-5",
      // "Alpha五"), the AI's first keyword naming a channel wins.
      const wanted = filter.keywords.map(compactChannelName).filter(Boolean);
      // With a list that could not answer, the title found, or none, is no sure pick.
      const title = titlesUnsure ? undefined : results.titles[0];
      // A channel the request names exactly comes first, then a program on air
      // it names; both beat a title. A channel or program found only by a loose
      // match comes last, and only with no title.
      // A loose search may miss a name written another way ("Alpha五"), so the
      // whole list is checked for one the request names exactly.
      const exactly = await this.search.exactChannel(wanted, results.channels);
      if (!context.current()) return { ok: false, error: 'cancelled' };
      // A lookup that could not answer leaves the channel it ranks first unknown: listed, not picked.
      if (exactly === undefined) return { ok: true, results, ...(reasons ? { reasons } : {}) };
      const exact = exactly ? channelRow(exactly) : undefined;
      const onAir = (program: CompanionProgramRow): CompanionChannelRow => ({
        key: program.key, cid: program.cid, name: program.channel, detail: program.title,
        ...(program.index !== undefined ? { index: program.index } : {}),
      });
      const namedLive = results.programs.find(program => program.live && (!filter.keywords.length || named(program.title)));
      // A loose match is listed, not tuned: it may be a neighbor of what was
      // asked for ("Alpha East" for "Alpha West").
      // A loose search that finds one channel and no title found what was asked
      // for; a title list that only misses categories gives no title to beat
      // it, unless the words named one there.
      const only = !exact && !namedLive && !title && !titlesNamed && !titlesMissing && filter.keywords.length
        && results.channels.length === 1
        ? results.channels[0] : undefined;
      const channel = exact ?? (namedLive ? onAir(namedLive) : undefined) ?? only;
      if ((channel || title) && (!(await context.wanted()) || !context.current())) return { ok: false, error: 'cancelled' };
      if (channel) {
        const tuned = this.tune(channel);
        if (tuned.ok) return { ok: true, done: { kind: 'tune', title: channel.name, detail: channel.detail } };
      } else if (title) {
        const opened = this.host.openTitle(title.kind, title.id);
        if (opened.ok) {
          return {
            ok: true,
            done: { kind: 'title', title: title.name, detail: '' },
            results: { ...results, titles: results.titles.slice(1) },
            ...(reasons ? { reasons } : {}),
          };
        }
      }
    }

    return { ok: true, results, ...(reasons ? { reasons } : {}) };
  }

  // The movies and series the filter names: its categories, else its keywords in the whole catalog.
  private async titles(
    filter: AskFilter,
    context: ActContext,
    movies: boolean,
    series: boolean,
  ): Promise<TitleRows> {
    // named: the keywords named the titles, so their rank is the answer.
    const limit = PICK_CANDIDATES;
    const catalog = context.catalog;
    const unavailable = { rows: [], named: false, unavailable: true as const };
    // A list that answered not, or only in part, may hold what was asked for.
    const sure = (found: CompanionTitles): { unsure?: true; missing?: true } => ({
      ...(uncertain(found, movies, series) ? { unsure: true as const } : {}),
      ...((movies && found.missing.movies) || (series && found.missing.series) ? { missing: true as const } : {}),
    });
    const rows = (found: { movies: VodItem[][]; series: SeriesItem[][] }, at: number): CompanionTitleRow[][] => [
      (found.movies[at] ?? []).map(item => this.titleRow('movie', item)),
      (found.series[at] ?? []).map(item => this.titleRow('series', item)),
    ];
    if (catalog && filter.categories.length) {
      const found = await this.search.titles({
        kind: 'categories',
        movies: movies ? askCategoryIds(catalog.movies, filter.categories) : [],
        series: series ? askCategoryIds(catalog.series, filter.categories) : [],
        keywords: filter.keywords,
        limit,
        // Loaded a category at a time, as the phone remote always listed them.
        order: 'category',
      }, movies, series, ASK_CATALOG_WAIT);
      return found
        ? { rows: interleave(rows(found, 0), limit), named: false, ...(found.named ? { matched: true as const } : {}), ...sure(found) }
        : unavailable;
    }
    // Asked for movies or series and nothing narrower: the best rated, newest
    // first, for the AI to pick from with the request in mind.
    const asked = filter.types.indexOf('movie') >= 0 || filter.types.indexOf('series') >= 0;
    if (!filter.keywords.length && !asked) return { rows: [], named: false };
    const best = async (): Promise<TitleRows> => {
      const top = await this.search.titles({ kind: 'top', limit }, movies, series, ASK_CATALOG_WAIT);
      return top ? { rows: interleave(rows(top, 0), limit), named: false, ...sure(top) } : unavailable;
    };
    if (!filter.keywords.length) return best();
    const ranked = await this.search.titles(
      { kind: 'rank', queries: filter.keywords, limit, strict: true }, movies, series, ASK_CATALOG_WAIT,
    );
    if (!ranked) return unavailable;
    if (!context.current()) return { rows: [], named: false };
    const lists: CompanionTitleRow[][] = [];
    filter.keywords.forEach((_keyword, at) => {
      const [movieRows, seriesRows] = rows(ranked, at);
      if (movies) lists.push(movieRows);
      if (series) lists.push(seriesRows);
    });
    const found = interleave(lists, limit, row => `${row.kind}:${row.id}`);
    // Words that name no title ("2020", "top rated") leave the pick to the AI,
    // which sees each title's year and rating.
    return found.length || !asked ? { rows: found, named: true, ...sure(ranked) } : best();
  }

  // A row's channel, on the list place it was offered for where its stream sits twice.
  private tune(row: CompanionChannelRow): CompanionReply {
    return row.index !== undefined ? this.host.playChannel(row.key, row.cid, row.index) : this.host.playChannel(row.key, row.cid);
  }

  // A title the phone may be shown, and so asked to open.
  private titleRow(kind: 'movie' | 'series', item: VodItem | SeriesItem): CompanionTitleRow {
    this.search.remember(kind, item);
    return titleRow(kind, item);
  }

  private async pick(
    context: ActContext,
    titles: CompanionTitleRow[],
    count: number,
  ): Promise<{ titles: CompanionTitleRow[]; reasons: Record<string, string> } | null> {
    const candidates = titles.slice(0, PICK_CANDIDATES);
    try {
      const outcome = await LlmService.run<PickReply>({
        feature: COMPANION_ASK_FEATURE,
        priority: 'foreground',
        system: PICK_PROMPT,
        user: JSON.stringify({
          request: context.text,
          language: LANGUAGES[context.locale] ?? 'English',
          count,
          titles: candidates.map((title, index) => [
            `${String(index)}: ${title.name}`,
            title.year ? String(title.year) : '',
            title.genre,
            title.rating,
          ].filter(Boolean).join(' · ')),
        }),
        schema: pickSchema(count, candidates.length),
        promptVersion: PICK_PROMPT_VERSION,
        maxTokens: 400,
        signal: context.signal,
      });
      const picked: CompanionTitleRow[] = [];
      const reasons: Record<string, string> = {};
      for (const pick of outcome.value.picks) {
        const title = candidates[pick.index];
        if (!title || picked.indexOf(title) >= 0) continue;
        picked.push(title);
        const reason = cleanReason(pick.reason);
        if (reason) reasons[`${title.kind}:${title.id}`] = reason;
        if (picked.length >= count) break;
      }
      return picked.length ? { titles: picked, reasons } : null;
    } catch (error) {
      if (!context.current()) return null;
      log.warn('Companion title pick failed', 'event=companion.ask.pick.failed',
        `reason=${error instanceof LlmError ? error.reason : 'error'}`);
      return null;
    }
  }

}

interface ActContext {
  text: string;
  // How far a seek goes, as the AI read it; 0 where the request didn't say.
  seconds?: number;
  // The channel a number in the request places, null where none may be
  // named there, undefined where the request gave no number.
  placed?: Channel | null;
  locale: string;
  account: PlaylistEntry | null;
  catalog: AskCatalogCategories | null;
  current: () => boolean;
  // Whether the phone that asked still waits.
  wanted: () => Promise<boolean>;
  signal: AbortSignal;
}

interface TitleRows {
  rows: CompanionTitleRow[];
  named: boolean;
  // A category's titles led by one a keyword names.
  matched?: true;
  unavailable?: true;
  // A list answered not, or only in part.
  unsure?: true;
  // A list answered not at all.
  missing?: true;
}

// A wanted list the worker could not answer for, or one missing categories.
// Replays the very catch-up that played, from the entry it started on; none
// when the guide no longer lists it there. Of programs alike starting then,
// the one ending when it did.
function replayUndo(playing: PlayingSummary): CompanionCommand | null {
  const catchup = playing.catchup;
  const channel = catchup?.channel;
  if (!catchup || !channel || catchup.start !== playing.catchupStart) return null;
  const index = PlaylistService.indexOf(channel);
  const id = EpgService.findChannelId(channel);
  if (index < 0 || !id) return null;
  const pid = programId(catchup);
  let found = -1;
  for (let ordinal = 0; ; ordinal++) {
    const listed = EpgService.getProgrammeAtStart(id, catchup.start, ordinal);
    if (!listed) break;
    if (programId({ title: listed.title, catchupId: listed.catchupId, start: catchup.start }) !== pid) continue;
    if (found < 0 || listed.stop.getTime() === catchup.stop) found = ordinal;
    if (listed.stop.getTime() === catchup.stop) break;
  }
  if (found < 0) return null;
  return {
    type: 'replay', key: channelKey(channel), cid: channelExactStreamKey(channel), start: catchup.start, pid,
    ...(found ? { ordinal: found } : {}), index,
  };
}

// The command that tunes a row's entry, on its list place where it has one.
function tuneCommand(row: CompanionChannelRow): CompanionCommand {
  return row.index !== undefined
    ? { type: 'play-channel', key: row.key, cid: row.cid, index: row.index }
    : { type: 'play-channel', key: row.key, cid: row.cid };
}

function uncertain(found: CompanionTitles, movies: boolean, series: boolean): boolean {
  return (movies && (found.missing.movies || found.incomplete.movies))
    || (series && (found.missing.series || found.incomplete.series));
}

function titleId(entry: TitleEntry): string {
  return entry.kind === 'movie' ? (entry.item as VodItem).streamId : (entry.item as SeriesItem).seriesId;
}

function empty(): CompanionResults {
  return { channels: [], programs: [], titles: [] };
}
