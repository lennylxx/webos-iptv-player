import type { AudioTrackOption, Channel, PlaylistEntry, SeriesItem, SubtitleTrackOption, VodItem } from '../../types';
import { LlmService } from '../llm/llm-service';
import { LlmError } from '../llm/client';
import type { JsonSchema, NamedSchema } from '../llm/types';
import { EpgService } from '../epg-service';
import { PlaylistService } from '../playlist-service';
import { StorageService } from '../storage-service';
import { ProgramGenres, programGenreName } from '../program-genres';
import { ParentalControlService } from '../parental-control';
import { askSchema, capVocabulary, filterFromReply, SEARCH_ASK_FEATURE, type AskFilter, type AskType } from '../ask-search/ask-query';
import { askCatalogCategories, askMovies, askSeries, type AskCatalogCategories } from '../ask-search/catalog-source';
import { askChannels, interleave, namesByCount, rankNames, wantsType, type AskProgram } from '../ask-search/execute';
import { askWeekday, askWindows, type TimeWindow } from '../ask-search/time-window';
import { foldSearchText, rankByName, rankChannels, rankPreparedNamesTopK } from '../../utils/channel-search';
import { channelKey } from '../../utils/channel';
import { cleanSearchTitle } from '../subtitle-search/title-cleanup';
import { runInFrameSlices } from '../../utils/frame-slices';
import { createLogger } from '../../utils/logger';
import {
  channelRow,
  companionChannels,
  COMPANION_RESULT_LIMIT,
  findPrograms,
  guardedChannel,
  nowAiring,
  programRow,
  titleRow,
  visibleSeries,
  visibleVod,
  type CompanionCatalog,
  type CompanionSearch,
} from './companion-search';
import type { CompanionChannelRow, CompanionProgramRow, CompanionReply, CompanionResults, CompanionTitleRow } from '../../../shared/companion';
import type { VolumeAction, VolumeStatus } from '../../../shared/volume';
import { guardedPlaying, playingItem, type PlayingSummary, type SeekState } from './companion-state';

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
const VOLUME_STEP: Record<'volume_up' | 'volume_down' | 'mute' | 'unmute', VolumeAction> = {
  volume_up: 'up', volume_down: 'down', mute: 'mute', unmute: 'unmute',
};

interface TitleEntry {
  kind: 'movie' | 'series';
  item: VodItem | SeriesItem;
}

// Each title by its compacted name as listed, and as it reads without a
// provider's tags, year, and quality: built once per catalog, which is kept
// until its account or rules change.
interface TitleNames {
  listed: Map<string, TitleEntry[]>;
  cleaned: Map<string, TitleEntry[]>;
}
const TITLE_NAMES = new WeakMap<CompanionCatalog, TitleNames>();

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
  playChannel(key: string): CompanionReply;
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
  program(key: string, start: number): CompanionReply;
  // An aired program as catch-up, once the archive confirms it.
  // `wanted`: whether the phone still waits, asked again after the archive loads.
  replay(key: string, start: number, wanted?: () => Promise<boolean>): Promise<CompanionReply>;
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
  key: string;
  // The language most names are written in where their script tells it, else ''.
  script: string;
  // The channel list the names came from: a new list is a new vocabulary.
  list: Channel[];
  channels: Channel[];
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
  private vocabulary: Vocabulary | null = null;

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
    const current = (): boolean => !signal.aborted;
    try {
      const account = this.host.account();
      const playing = this.host.playing();
      const audio = playing ? this.host.audioTracks() : [];
      const subtitles = playing ? this.host.subtitleTracks() : [];
      const [names, catalog] = await Promise.all([
        this.names(current),
        account ? askCatalogCategories(account, signal) : Promise.resolve(null),
      ]);
      if (!names || !current()) return { ok: false, error: 'cancelled' };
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
        ? this.numbered(reply.channel, filter, text) : null;
      log.info('Companion AI request', 'event=companion.ask.outcome', `action=${reply.action}`,
        `path=${numbered ? 'number' : 'action'}`, `cached=${outcome.cached ? 1 : 0}`);
      if (numbered) return numbered;
      const placed = reply.action === 'favorite_add' || reply.action === 'favorite_remove' || reply.action === 'record'
        ? this.placed(reply.channel, filter, text) : undefined;
      return await this.act(reply.action, reply.track, filter, {
        text, locale, account, catalog, names, current, wanted, signal, placed, seconds: reply.seconds,
      });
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
        return this.recent(filter);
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
        if (!status.available) return { ok: true, done: { kind: 'unsupported', title: '', detail: '' } };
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
        return this.info();
      default:
        return this.find(action, filter, context);
    }
  }

  // What plays now, and on a live channel what comes next, from the TV's own
  // lists; the AI only recognized the question. A guarded channel, movie, or
  // episode stays unnamed, as in the remote's state.
  private info(): CompanionReply {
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
    const airing = playing.kind === 'catchup' && playing.catchupStart !== null
      ? (id ? EpgService.getProgrammeAtStart(id, playing.catchupStart) : null)
      : nowAiring(channel, now);
    const done: CompanionReply['done'] = { kind: 'info', title: channel.name, detail: airing ? airing.title : '', playing: kind };
    if (airing) {
      done.start = airing.start.getTime();
      done.stop = airing.stop.getTime();
    }
    // The guide's own order may not be by time; its index is.
    const next = playing.kind === 'live' && id ? EpgService
      .getProgrammesStartingInRange(id, airing ? airing.stop.getTime() : now, Infinity)
      .slice(0, UP_NEXT)
      .map(programme => programRow({ channel, channelIndex: PlaylistService.indexOf(channel), programme }, now)) : [];
    return { ok: true, done, results: { channels: [], programs: next, titles: [] } };
  }

  // The channel the request names exactly or numbers, else the one playing.
  // A favorite stays, so a name found only loosely ("sports" in "Alpha
  // Sports") is listed, not taken, even where it finds one channel. Never a
  // guarded channel, and never the one playing for a request that names something.
  private favorite(on: boolean, filter: AskFilter, context: ActContext): CompanionReply {
    let channel = this.namedChannel(filter, context);
    if (!channel && filter.keywords.length) {
      const ranked = interleave(filter.keywords.map(keyword => rankByName(context.names.channels, keyword)),
        COMPANION_RESULT_LIMIT);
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
      if (!guardedChannel(playing.channel)) channel = playing.channel;
    }
    if (!channel) return { ok: true, results: empty() };
    const row = channelRow(channel);
    const was = StorageService.getFavorites().indexOf(row.key) >= 0;
    const set = this.host.setFavorite(row.key, on);
    if (!set.ok) return set;
    return { ok: true, done: {
      kind: 'favorite', title: row.name, detail: '', on,
      // Already so: there is nothing to undo.
      ...(was !== on ? { undo: { type: 'favorite', key: row.key, on: was } } : { already: true }),
    } };
  }

  // The channel a request names exactly, else the one its number places.
  private namedChannel(filter: AskFilter, context: ActContext): Channel | null {
    const row = filter.keywords.length ? exactChannel(filter.keywords.map(compactName).filter(Boolean), []) : undefined;
    if (row) return PlaylistService.getByIndex(PlaylistService.indexOfKey(row.key));
    return context.placed ?? null;
  }

  // The channel at a number the request writes, as `numbered` checks it.
  private placed(number: number, filter: AskFilter, text: string): Channel | null | undefined {
    if (!listNumber(number, filter, text)) return undefined;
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
    let channel = this.namedChannel(filter, context);
    if (!channel && !filter.keywords.length && context.placed === undefined) {
      const playing = this.host.playing();
      channel = playing && playing.kind === 'live' && playing.channel && !guardedPlaying(playing) ? playing.channel : null;
    }
    const id = channel ? EpgService.findChannelId(channel) : null;
    if (!channel || !id) return listed([]);
    const on = channel;
    const windows = askWindows(time, filter.fromHour, filter.toHour, now);
    const programmes = windows
      ? windows.reduce((all, [from, to]) => all.concat(EpgService.getProgrammesStartingInRange(id, Math.max(from, now), to)),
        [] as ReturnType<typeof EpgService.getProgrammesStartingInRange>)
      : EpgService.getProgrammesStartingInRange(id, now, Infinity);
    return listed(programmes
      .filter(programme => programme.start.getTime() > now)
      .slice(0, windows ? COMPANION_RESULT_LIMIT : UP_NEXT)
      .map(programme => programRow({ channel: on, channelIndex: PlaylistService.indexOf(on), programme }, now)));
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
      const { rows } = await this.titles(account, filter, context, movies, series);
      if (!context.current()) return { ok: false, error: 'cancelled' };
      return rows.length
        ? { ...pick, results: { channels: [], programs: [], titles: rows.slice(0, COMPANION_RESULT_LIMIT) } }
        : { ok: true, results: empty() };
    }
    if (filter.keywords.length) {
      const loaded = await this.search.loadCatalog(account);
      if (!context.current()) return { ok: false, error: 'cancelled' };
      if (!loaded) return { ok: true, results: empty() };
      const names = await this.titleNames(loaded, context.current);
      if (!names) return { ok: false, error: 'cancelled' };
      // A title named as listed, else as it reads without the tags, year, and
      // quality providers add ("|EN| Alpha (2010) 4K"). One only: several (a
      // movie and a series, one per quality, or two titles asked for) are the
      // viewer's to pick.
      const lookup = (map: Map<string, TitleEntry[]>): TitleEntry[] => {
        const seen: Record<string, TitleEntry> = {};
        const found: TitleEntry[] = [];
        for (const keyword of filter.keywords.map(compactName).filter(Boolean)) {
          for (const entry of map.get(keyword) ?? []) {
            const key = `${entry.kind}:${titleId(entry)}`;
            if ((entry.kind === 'movie' ? movies : series) && !seen[key]) {
              seen[key] = entry;
              found.push(entry);
            }
          }
        }
        return found;
      };
      let found = lookup(names.listed);
      if (!found.length) found = lookup(names.cleaned);
      // Removing: of those, the one on the watchlist.
      if (!on) {
        const listed = found.filter(entry => StorageService.isWatchlisted(
          account.id, entry.kind === 'movie' ? 'vod' : 'series', titleId(entry)));
        if (listed.length) found = listed;
      }
      if (found.length === 1) target = found[0];
      if (!target) {
        const { rows } = await this.titles(account, filter, context, movies, series);
        if (!context.current()) return { ok: false, error: 'cancelled' };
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
      const loaded = await this.search.loadCatalog(account);
      if (!context.current()) return { ok: false, error: 'cancelled' };
      const kind = vod && vod.kind === 'vod' ? 'movie' as const : 'series' as const;
      const item = loaded ? (kind === 'movie'
        ? loaded.movies.items.find(entry => entry.streamId === id)
        : loaded.series.items.find(entry => entry.seriesId === id)) : undefined;
      // A list that failed to load finds nothing this time.
      if (!item && (!loaded || !(kind === 'movie' ? loaded.movies : loaded.series).items.length)) {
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

  private async titleNames(catalog: CompanionCatalog, current: () => boolean): Promise<TitleNames | null> {
    const held = TITLE_NAMES.get(catalog);
    if (held) return held;
    const names: TitleNames = { listed: new Map(), cleaned: new Map() };
    const add = (map: Map<string, TitleEntry[]>, name: string, entry: TitleEntry): void => {
      if (!name) return;
      const list = map.get(name);
      if (list) list.push(entry);
      else map.set(name, [entry]);
    };
    const all: TitleEntry[] = [
      ...catalog.movies.items.map(item => ({ kind: 'movie' as const, item: item as VodItem | SeriesItem })),
      ...catalog.series.items.map(item => ({ kind: 'series' as const, item: item as VodItem | SeriesItem })),
    ];
    let index = 0;
    const done = await runInFrameSlices(() => {
      if (index >= all.length) return true;
      const entry = all[index++];
      add(names.listed, compactName(entry.item.name), entry);
      add(names.cleaned, compactName(cleanSearchTitle(entry.item.name).title), entry);
      return false;
    }, { shouldContinue: current });
    if (!done) return null;
    TITLE_NAMES.set(catalog, names);
    return names;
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
    if (channel && playing.kind === 'catchup' && after?.kind === 'live' && playing.catchupStart !== null) {
      return { ok: true, done: {
        kind: 'seek', title: '', detail: '', seek: 'live',
        undo: { type: 'replay', key: channelRow(channel).key, start: playing.catchupStart },
      } };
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
      undo: leftLive && channel
        ? { type: 'play-channel', key: channelRow(channel).key }
        : { type: 'seek', position: state.atLive ? LIVE_EDGE : state.position, item: playingItem(playing) },
    } };
  }

  // Back to the live broadcast: a timeshift to its edge, a catch-up to its
  // channel live, and anything else to the live channel watched last.
  private async goLive(filter: AskFilter, context: ActContext): Promise<CompanionReply> {
    const playing = this.host.playing();
    if (playing && playing.kind === 'catchup' && playing.channel) {
      const row = channelRow(playing.channel);
      const tuned = this.host.playChannel(row.key);
      // A guarded channel is no channel the phone may tune.
      if (!tuned.ok && tuned.error === 'missing') return { ok: true, done: { kind: 'unsupported', title: '', detail: '' } };
      if (!tuned.ok) return tuned;
      const named = !guardedPlaying(playing);
      return { ok: true, done: { kind: 'seek', title: named ? row.name : '', detail: '', seek: 'live', playing: 'live' } };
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
          undo: { type: 'seek', position: state.position, item: playingItem(playing) },
        } };
      }
      return { ok: true, done: { kind: 'seek', title: '', detail: '', seek: 'live' } };
    }
    return this.recent({ ...filter, keywords: [], groups: [] });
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
  private recent(filter: AskFilter): CompanionReply {
    const listed = companionChannels();
    const allowed = new Set(listed.map(channel => channelKey(channel)));
    const current = this.host.playing()?.channel;
    const recent: Channel[] = [];
    // The channel on before the latest switch comes first, as the TV remote's
    // previous channel, though it played too briefly to join the history.
    // While live plays, the one before it; else the last live one.
    const previous = this.host.previousChannel();
    const keys = (previous ? [previous] : []).concat(StorageService.getRecentlyWatchedLive().map(entry => entry.channelKey));
    for (const key of keys) {
      if (recent.length >= RECENT_LIMIT) break;
      const channel = PlaylistService.getByIndex(PlaylistService.indexOfKey(key));
      if (!channel || !allowed.has(key) || recent.indexOf(channel) >= 0) continue;
      if (current && channelKey(current) === key) continue;
      recent.push(channel);
    }
    let candidates = recent;
    if (filter.groups.length) candidates = candidates.filter(channel => filter.groups.indexOf(channel.group.trim()) >= 0);
    // A word that names neither a recent channel nor any channel exactly
    // ("live", which some other name may hold) names none to go back to.
    const keywords = filter.keywords.filter(keyword => rankChannels(recent, keyword).length > 0
      || !!exactChannel([compactName(keyword)].filter(Boolean), []));
    if (keywords.length) {
      const ranked = interleave(keywords.map(keyword => rankChannels(candidates, keyword)), recent.length);
      if (ranked.length) candidates = candidates.filter(channel => ranked.indexOf(channel) >= 0);
      else if (!filter.groups.length) candidates = [];
    }
    const channel = candidates[0];
    if (!channel) return { ok: true, results: empty() };
    const row = channelRow(channel);
    const tuned = this.host.playChannel(row.key);
    if (!tuned.ok) return tuned;
    return { ok: true, done: { kind: 'tune', title: row.name, detail: row.detail } };
  }

  // The channel the remote's digits would tune: its place in the list, as
  // the player's banner numbers it. The AI's number is untrusted: one the
  // request doesn't write, a number that is a title ("4096") or part of a
  // channel's name ("Alpha-5"), or no unguarded channel there, goes the
  // normal way (null), so a guarded place reads as an empty one.
  private numbered(number: number, filter: AskFilter, text: string): CompanionReply | null {
    if (!listNumber(number, filter, text)) return null;
    const plain = halfWidth(text);
    const written = String(number);
    // The request itself may name a channel with the number ("play Bravo 4")
    // where the AI read only a number. Where another channel sits at that
    // number, the viewer picks between the two. A guarded name reads as no
    // name, so how the request goes never tells it is there.
    const said = compactName(plain);
    let spoken: { channel: Channel; length: number } | null = null;
    for (const item of companionChannels()) {
      const name = compactName(item.name);
      if (name.length <= written.length || name.indexOf(written) < 0 || said.indexOf(name) < 0) continue;
      if (!spoken || name.length > spoken.length) spoken = { channel: item, length: name.length };
    }
    const placed = PlaylistService.getByIndex(number - 1);
    const open = placed && !guardedChannel(placed) ? placed : null;
    if (spoken) {
      const row = channelRow(spoken.channel);
      if (open && channelKey(open) !== row.key) {
        return { ok: true, results: { channels: [row, { ...channelRow(open), index: number - 1 }], programs: [], titles: [] } };
      }
      const tuned = this.host.playChannel(row.key);
      if (!tuned.ok) return tuned;
      return { ok: true, done: { kind: 'tune', title: row.name, detail: row.detail } };
    }
    if (!open) return null;
    const row = channelRow(open);
    const tuned = this.host.playChannelAt(number - 1);
    if (!tuned.ok) return tuned;
    return { ok: true, done: { kind: 'tune', title: row.name, detail: row.detail } };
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
    const channels = context.names.channels;
    const results = empty();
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
      const named = askChannels(channels, filter, COMPANION_RESULT_LIMIT);
      const ranked = named ?? interleave(filter.keywords.map(keyword => rankChannels(channels, keyword)),
        COMPANION_RESULT_LIMIT);
      results.channels = ranked.map(channel => channelRow(channel));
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
      const named = filter.keywords.map((keyword) => {
        const row = exactChannel([compactName(keyword)].filter(Boolean), []);
        return { keyword, row: row && compactName(row.name) === compactName(keyword) ? row : undefined };
      });
      const placed = context.placed ? [channelKey(context.placed)] : [];
      const keys = named.map(entry => entry.row?.key).filter((key): key is string => !!key).concat(placed);
      onChannels = keys.filter((key, index) => keys.indexOf(key) === index)
        .map(key => PlaylistService.getByIndex(PlaylistService.indexOfKey(key)))
        .filter((channel): channel is Channel => !!channel);
      if (onChannels.length) titleWords = named.filter(entry => !entry.row).map(entry => entry.keyword);
      const collect = async (spans: TimeWindow[]): Promise<AskProgram[] | null> => {
        if (!spans.length) return [];
        if (!onChannels.length) return findPrograms(channels, filter, spans, limit, context.current, programGenreName);
        // Ranked as any search, on those channels alone; their groups are no question.
        const scoped: AskFilter = { ...filter, keywords: titleWords, groups: [] };
        const found = await findPrograms(onChannels, scoped, spans, limit, context.current, programGenreName);
        if (!found || !titleWords.length) return found;
        // A program the request names has a title word, also inside a title
        // that runs words together ("国际足球赛场"), which is no word start; a
        // genre alone fills the list with others, so the titles decide.
        const words = titleWords.map(foldSearchText);
        const titled = (list: AskProgram[]): AskProgram[] => list.filter(({ programme }) =>
          words.some(word => foldSearchText(programme.title).indexOf(word) >= 0));
        if (titled(found).length) return found;
        const all = await findPrograms(onChannels, { ...scoped, keywords: [] }, spans, limit,
          context.current, programGenreName);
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
    }

    let reasons: Record<string, string> | null = null;
    const account = context.account;
    if (account && (wants('movie') || wants('series'))) {
      const { rows: titles, named } = await this.titles(account, filter, context, wants('movie'), wants('series'));
      if (!context.current()) return { ok: false, error: 'cancelled' };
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

    // Finding may have taken a while (a catalog, a second model call); act
    // only for a phone that still waits.
    if ((action === 'remind' || action === 'play' || action === 'replay') && !(await context.wanted())) {
      return { ok: false, error: 'cancelled' };
    }

    if (action === 'remind' && !unnamed) {
      const next = results.programs.find(program => !program.live && program.start > now);
      if (next) {
        const set = next.reminder ? { ok: true, reminder: true } : this.host.program(next.key, next.start);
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
        const any = await findPrograms(channels, filter, windows, limit, context.current, programGenreName);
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
        const played = await this.host.replay(chosen.key, chosen.start, still);
        const same = (program: CompanionProgramRow): boolean => program.key === chosen.key && program.start === chosen.start;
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
      const wanted = filter.keywords.map(compactName).filter(Boolean);
      const title = results.titles[0];
      // A channel the request names exactly comes first, then a program on air
      // it names; both beat a title. A channel or program found only by a loose
      // match comes last, and only with no title.
      // A loose search may miss a name written another way ("Alpha五"), so the
      // whole list is checked for one the request names exactly.
      const exact = exactChannel(wanted, results.channels);
      const onAir = (program: CompanionProgramRow): CompanionChannelRow => ({ key: program.key, name: program.channel, detail: program.title });
      const namedLive = results.programs.find(program => program.live && (!filter.keywords.length || named(program.title)));
      // A loose match is listed, not tuned: it may be a neighbor of what was
      // asked for ("Alpha East" for "Alpha West").
      // A loose search that finds one channel and no title found what was asked for.
      const only = !exact && !namedLive && !title && filter.keywords.length && results.channels.length === 1
        ? results.channels[0] : undefined;
      const channel = exact ?? (namedLive ? onAir(namedLive) : undefined) ?? only;
      if (channel) {
        const tuned = this.host.playChannel(channel.key);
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
    account: PlaylistEntry,
    filter: AskFilter,
    context: ActContext,
    movies: boolean,
    series: boolean,
  ): Promise<{ rows: CompanionTitleRow[]; named: boolean }> {
    // named: the keywords named the titles, so their rank is the answer.
    const limit = PICK_CANDIDATES;
    const catalog = context.catalog;
    if (catalog && filter.categories.length) {
      const [vod, shows] = await Promise.all([
        movies ? askMovies(account, catalog, filter.categories, null, context.signal) : Promise.resolve([] as VodItem[]),
        series ? askSeries(account, catalog, filter.categories, null, context.signal) : Promise.resolve([] as SeriesItem[]),
      ]);
      const rows: CompanionTitleRow[][] = [
        rankNames(visibleVod(vod), filter.keywords, true, limit).map(item => this.titleRow('movie', item)),
        rankNames(visibleSeries(shows), filter.keywords, true, limit).map(item => this.titleRow('series', item)),
      ];
      return { rows: interleave(rows, limit), named: false };
    }
    // Asked for movies or series and nothing narrower: the best rated, newest
    // first, for the AI to pick from with the request in mind.
    const asked = filter.types.indexOf('movie') >= 0 || filter.types.indexOf('series') >= 0;
    if (!filter.keywords.length && !asked) return { rows: [], named: false };
    const loaded = await this.search.loadCatalog(account);
    if (!loaded) return { rows: [], named: false };
    const best = (): CompanionTitleRow[] => {
      // One pass keeping the best `limit`, ratings read once: a catalog can be large.
      const top = <T extends VodItem | SeriesItem>(items: T[]): T[] => {
        const kept: Array<{ item: T; rating: number; year: number }> = [];
        for (const item of items) {
          const entry = { item, rating: parseFloat(item.rating) || 0, year: item.year ?? 0 };
          let at = kept.length;
          while (at > 0 && (kept[at - 1].rating < entry.rating
            || (kept[at - 1].rating === entry.rating && kept[at - 1].year < entry.year))) at -= 1;
          if (at < limit) {
            kept.splice(at, 0, entry);
            if (kept.length > limit) kept.pop();
          }
        }
        return kept.map(entry => entry.item);
      };
      return interleave([
        movies ? top(loaded.movies.items).map(item => this.titleRow('movie', item)) : [],
        series ? top(loaded.series.items).map(item => this.titleRow('series', item)) : [],
      ], limit);
    };
    if (!filter.keywords.length) return { rows: best(), named: false };
    const lists: CompanionTitleRow[][] = [];
    for (const keyword of filter.keywords) {
      if (movies) {
        lists.push(rankPreparedNamesTopK(loaded.movies, keyword, limit, true).items.map(item => this.titleRow('movie', item)));
      }
      if (series) {
        lists.push(rankPreparedNamesTopK(loaded.series, keyword, limit, true).items.map(item => this.titleRow('series', item)));
      }
    }
    const found = interleave(lists, limit, row => `${row.kind}:${row.id}`);
    // Words that name no title ("2020", "top rated") leave the pick to the AI,
    // which sees each title's year and rating.
    return found.length || !asked ? { rows: found, named: true } : { rows: best(), named: false };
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

  // Channel groups and guide genres a phone request may be matched to; never
  // a guarded channel's. Kept while the channels, guide, and rules stay.
  private async names(current: () => boolean): Promise<Vocabulary | null> {
    const key = [
      EpgService.guideRevision,
      EpgService.mappingRevision,
      ProgramGenres.revision,
      ParentalControlService.rulesRevision,
      ParentalControlService.enabled ? 1 : 0,
    ].join('|');
    const list = PlaylistService.channels;
    if (this.vocabulary && this.vocabulary.key === key && this.vocabulary.list === list) return this.vocabulary;
    const channels = companionChannels();
    const genres: string[] = [];
    const listed = new Set<string>();
    let index = 0;
    const done = await runInFrameSlices(() => {
      if (index >= channels.length) return true;
      const id = EpgService.findChannelId(channels[index++]);
      if (!id || listed.has(id)) return false;
      listed.add(id);
      for (const programme of EpgService.getProgrammes(id) ?? []) {
        const genre = programGenreName(programme);
        if (genre) genres.push(genre);
      }
      return false;
    }, { shouldContinue: current });
    if (!done) return null;
    this.vocabulary = {
      key,
      script: namesLanguage(channels.map(channel => channel.name)),
      list,
      channels,
      groups: namesByCount(channels.map(channel => channel.group)),
      genres: namesByCount(genres),
    };
    return this.vocabulary;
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
  names: Vocabulary;
  current: () => boolean;
  // Whether the phone that asked still waits.
  wanted: () => Promise<boolean>;
  signal: AbortSignal;
}

// Whether the AI's number is a place in the list the request writes: not
// one the request doesn't write, a title ("play 4096"), or part of a
// channel's name ("Alpha-5").
function listNumber(number: number, filter: AskFilter, text: string): boolean {
  if (number <= 0) return false;
  const digits = halfWidth(text).match(/\d+/g);
  // With no digits, as in "五台", the number is in words.
  if (digits && digits.map(Number).indexOf(number) < 0) return false;
  const written = String(number);
  // A keyword in digits that is the number alone is a title ("play 4096");
  // the same number in words ("五") is how the request said the number.
  if (filter.keywords.some(keyword => /\d/.test(halfWidth(keyword)) && compactName(keyword) === written)) return false;
  const named = filter.keywords.map(compactName).filter(keyword => keyword !== written && keyword.indexOf(written) >= 0);
  return !(named.length && companionChannels().some((item) => {
    const name = compactName(item.name);
    // A short name ("E") inside "channel5" is no channel the number names.
    return !!name && named.some(keyword => name.indexOf(keyword) >= 0
      || (name.indexOf(written) >= 0 && keyword.indexOf(name) >= 0));
  }));
}

function titleId(entry: TitleEntry): string {
  return entry.kind === 'movie' ? (entry.item as VodItem).streamId : (entry.item as SeriesItem).seriesId;
}

function exactChannel(wanted: string[], searched: CompanionChannelRow[]): CompanionChannelRow | undefined {
  if (!wanted.length) return undefined;
  const first = searched.find(row => compactName(row.name) === wanted[0]);
  if (first) return first;
  // Each name compacted once, the searched rows ahead of the rest of the
  // list, so the AI's first keyword with a channel wins.
  const has = (map: object, name: string): boolean => Object.prototype.hasOwnProperty.call(map, name);
  const rows: Record<string, CompanionChannelRow> = {};
  for (const row of searched) {
    const name = compactName(row.name);
    if (name && !has(rows, name)) rows[name] = row;
  }
  const listed: Record<string, Channel> = {};
  for (const item of companionChannels()) {
    const name = compactName(item.name);
    if (name && !has(rows, name) && !has(listed, name)) listed[name] = item;
  }
  for (const name of wanted) {
    if (has(rows, name)) return rows[name];
    // Made a row only once chosen: a row looks up what airs.
    if (has(listed, name)) return channelRow(listed[name]);
  }
  // The one channel whose name is the one asked for with a country tag or a
  // picture quality around it ("XX: Sports 1 HD", "|XX| Sports 1").
  const bases: Record<string, Array<CompanionChannelRow | Channel>> = {};
  const addBase = (raw: string, entry: CompanionChannelRow | Channel): void => {
    const name = baseName(raw);
    if (!name) return;
    const list = bases[name] || (bases[name] = []);
    if (list.every(other => compactName(other.name) !== compactName(raw))) list.push(entry);
  };
  for (const name of Object.keys(rows)) addBase(rows[name].name, rows[name]);
  for (const name of Object.keys(listed)) addBase(listed[name].name, listed[name]);
  for (const name of wanted) {
    const found = bases[baseName(name)] || [];
    if (found.length === 1) return 'url' in found[0] ? channelRow(found[0] as Channel) : found[0] as CompanionChannelRow;
  }
  return undefined;
}

const QUALITY_TAIL = /(hd|fhd|uhd|sd|4k|8k|hdr|高清|超清|标清|超高清)$/;
// A short country or source tag at the front: "XX:", "XX |", "|XX|", "[XX]", "XX -".
// Bare, it is a few capitals, so a name like "Alpha: The Show" keeps its front.
const LEADING_TAG = /^\s*(\|[^|]{1,8}\||\[[^\]]{1,8}\]|\([^)]{1,8}\)|[A-Z]{2,4}\d?\s*[:|]|[A-Z]{2,3}\s+-\s)\s*/;

// A channel's name without a front tag or a trailing picture quality, compacted.
function baseName(raw: string): string {
  const name = compactName(halfWidth(raw).replace(LEADING_TAG, '')).replace(/[()[\]（）【】]/g, '');
  const bare = name.replace(QUALITY_TAIL, '');
  return bare || name;
}

// Full-width letters, digits, and marks as their ASCII forms ("Ａｌｐｈａ５").
function halfWidth(text: string): string {
  return text.replace(/[\uff01-\uff5e]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ');
}

// The language a list's names are written in, where most of them use one
// script that tells it; a Latin list tells nothing.
function namesLanguage(names: string[]): string {
  const scripts: Array<[string, RegExp]> = [
    ['Japanese', /[\u3040-\u30ff]/], ['Korean', /[\uac00-\ud7af]/], ['Chinese', /[\u4e00-\u9fff]/],
    ['Russian or Ukrainian', /[\u0400-\u04ff]/], ['Arabic', /[\u0600-\u06ff]/], ['Greek', /[\u0370-\u03ff]/],
    ['Hebrew', /[\u0590-\u05ff]/], ['Thai', /[\u0e00-\u0e7f]/],
  ];
  if (!names.length) return '';
  for (const [language, script] of scripts) {
    if (names.filter(name => script.test(name)).length * 2 > names.length) return language;
  }
  return '';
}

// A name folded, without the spaces and marks it is written with, with
// full-width forms as ASCII and Chinese numerals as digits, so "Alpha5",
// "Alpha-5", "Ａｌｐｈａ５", and "Alpha五" meet.
function compactName(name: string): string {
  return foldSearchText(halfWidth(name)).replace(/[\s\-_.·・:|/]+/g, '').replace(/[零〇一二两三四五六七八九十]+/g, chineseNumber);
}

const CHINESE_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

// "五" 5, "十五" 15, "二十" 20, "二十五" 25; digits alone read in turn ("二〇").
function chineseNumber(text: string): string {
  const ten = text.indexOf('十');
  if (ten < 0 || text.indexOf('十', ten + 1) >= 0) {
    return text.split('').map(digit => (digit in CHINESE_DIGITS ? String(CHINESE_DIGITS[digit]) : digit)).join('');
  }
  const tens = ten === 0 ? 1 : CHINESE_DIGITS[text.slice(0, ten)];
  const ones = ten === text.length - 1 ? 0 : CHINESE_DIGITS[text.slice(ten + 1)];
  return tens === undefined || ones === undefined ? text : String(tens * 10 + ones);
}

function empty(): CompanionResults {
  return { channels: [], programs: [], titles: [] };
}
