// The phone remote's wire format between the TV app, the bundled service,
// and the phone page, and how long the service holds each request.
import type { VolumeAction, VolumeStatus } from './volume';

export type { VolumeAction, VolumeStatus };

// The TV remote's keys a phone may press.
export type RemoteAction =
  | 'up' | 'down' | 'left' | 'right' | 'select' | 'back'
  | 'red' | 'green' | 'yellow' | 'blue'
  | 'channel_up' | 'channel_down' | 'play' | 'pause' | 'rewind' | 'fast_forward';

export type NavSection = 'live' | 'epg' | 'movies' | 'series';

export type CompanionSection = NavSection | 'settings' | 'search';

export type CompanionCommand =
  | { type: 'hello' }
  | { type: 'key'; action: RemoteAction }
  | { type: 'play-pause' }
  | { type: 'section'; section: NavSection }
  | { type: 'audio-track'; index: number }
  // -1 turns subtitles off.
  | { type: 'subtitle-track'; index: number }
  // cid: the row's entry, so one gone since is refused rather than another
  // sharing its key played. index: the list place a row stands for, where its
  // stream sits more than once.
  | { type: 'play-channel'; key: string; cid: string; index?: number }
  // A future program toggles its reminder; one started since tunes in.
  // pid: the row's program, so a guide that since put another at that start
  // is refused; ordinal: which of the programs starting then, where several
  // are alike. index: as for play-channel.
  | { type: 'program'; key: string; cid: string; start: number; pid: string; ordinal?: number; index?: number }
  | { type: 'unremind'; key: string; start: number }
  // An aired program plays as catch-up, from where it was left.
  | { type: 'replay'; key: string; cid: string; start: number; pid: string; ordinal?: number; index?: number }
  | { type: 'favorite'; key: string; on: boolean }
  // Only a title that phone was shown, in the same account, and still unguarded.
  | { type: 'watchlist'; kind: 'movie' | 'series'; id: string; on: boolean }
  // item: what played when the seek was offered; a seek is refused once another plays.
  | { type: 'seek'; position: number; item: string }
  | { type: 'open-title'; kind: 'movie' | 'series'; id: string }
  | { type: 'search'; query: string }
  | { type: 'ask'; text: string; locale: string }
  | { type: 'volume'; action: VolumeAction | 'status' };

export interface CompanionTrack {
  index: number;
  label: string;
  active: boolean;
  available: boolean;
}

export interface CompanionPlaying {
  kind: 'live' | 'catchup' | 'vod';
  // Empty for a channel parental controls guard.
  title: string;
  detail: string;
  paused: boolean;
}

export interface CompanionChannelRow {
  key: string;
  // Which list entry this is, sent back as is: entries sharing a key may
  // differ by account or token.
  cid: string;
  name: string;
  // What airs now, or ''.
  detail: string;
  // The list place this row stands for, when it was offered for one.
  index?: number;
}

export interface CompanionState {
  section: CompanionSection | null;
  playing: CompanionPlaying | null;
  audio: CompanionTrack[];
  subtitles: CompanionTrack[];
  recent: CompanionChannelRow[];
  favorites: CompanionChannelRow[];
  // Movies and Series exist: an Xtream account is active.
  catalog: boolean;
  // The phone may send AI requests.
  ai: boolean;
}

export interface CompanionProgramRow {
  key: string;
  // Its channel's list entry, as a channel row's.
  cid: string;
  // Which program this is, sent back as is to act on it.
  pid: string;
  start: number;
  stop: number;
  title: string;
  channel: string;
  live: boolean;
  reminder: boolean;
  // It has aired, as the TV's clock says, and whether catch-up plays it.
  aired?: boolean;
  replay?: boolean;
  // Which of the channel's programs starting then, where several do.
  ordinal?: number;
  // The list place of its channel, where its stream sits more than once.
  index?: number;
}

export interface CompanionTitleRow {
  kind: 'movie' | 'series';
  id: string;
  name: string;
  year: number;
  genre: string;
  rating: string;
  poster: string;
}

export interface CompanionResults {
  channels: CompanionChannelRow[];
  programs: CompanionProgramRow[];
  titles: CompanionTitleRow[];
}


// What an AI request did on the TV.
export interface CompanionDone {
  // info: what plays now, told by the TV from its own lists.
  // unsupported: the AI read a request no action does.
  // pick: what a favorite or watchlist request named only loosely, listed to name one exactly.
  // record: a recording was asked for, which the TV can't do; reminders are offered.
  kind: 'audio' | 'subtitles' | 'subtitles-off' | 'playback' | 'tune' | 'title' | 'reminder' | 'info' | 'volume'
    | 'section' | 'favorite' | 'episode' | 'record' | 'seek' | 'unseekable' | 'at-start' | 'at-end'
    | 'watchlist' | 'watchlist-full' | 'pick' | 'replay' | 'no-replay' | 'unsupported';
  title: string;
  detail: string;
  // A reminder's program start, or the airing program's for info.
  start?: number;
  // The airing program's end, for info.
  stop?: number;
  // For info, what kind of thing plays, said even where its name is not; for
  // a seek back to live from a catch-up, that it now plays live.
  playing?: 'live' | 'catchup' | 'movie' | 'episode' | 'none';
  // The section a section reply opened.
  section?: 'epg' | 'settings';
  // Whether a favorite or watchlist reply added the channel or title or
  // removed it, and whether it already was so.
  on?: boolean;
  already?: boolean;
  // Which way an episode reply stepped.
  step?: 'next' | 'previous';
  // Where a seek reply went: by `seconds` (negative is back), to the start, or to live.
  seek?: 'by' | 'start' | 'live';
  seconds?: number;
  undo?: CompanionCommand;
}

export type CompanionError =
  | 'invalid' | 'idle' | 'unavailable' | 'busy' | 'missing' | 'ended' | 'superseded'
  | 'ai-off' | 'cancelled' | 'limit' | 'failed'
  // From the service, not the TV.
  | 'timeout' | 'stopped';

export interface CompanionReply {
  ok: boolean;
  error?: CompanionError;
  results?: CompanionResults;
  // An AI pick's reason, by `${kind}:${id}`.
  reasons?: Record<string, string>;
  done?: CompanionDone;
  reminder?: boolean;
  volume?: VolumeStatus;
  // A watchlist add that found the watchlist full, and so did nothing.
  full?: boolean;
}

export interface StateSnapshot {
  version: number;
  state: CompanionState | null;
}

// The service answers a relayed command, an AI request, or a state wait
// within these; the phone allows a little longer before it gives up.
export const COMMAND_TIMEOUT_MS = 20000;
export const ASK_TIMEOUT_MS = 60000;
export const STATE_WAIT_MS = 25000;
