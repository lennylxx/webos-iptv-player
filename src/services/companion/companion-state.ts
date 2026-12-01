import type { AudioTrackOption, Channel, SubtitleTrackOption, VodQueueItem } from '../../types';
import { PlaylistService } from '../playlist-service';
import { EpgService } from '../epg-service';
import { StorageService } from '../storage-service';
import { liveParentalRequest, ParentalControlService, vodParentalRequest } from '../parental-control';
import { channelKey } from '../../utils/channel';
import { channelRow, nowAiring } from './companion-search';
import type {
  CompanionChannelRow,
  CompanionPlaying,
  CompanionSection,
  CompanionState,
  CompanionTrack,
} from '../../../shared/companion';

export interface PlayingSummary {
  kind: CompanionPlaying['kind'];
  title: string;
  // An episode's own title.
  detail: string;
  channel: Channel | null;
  // The movie or episode that plays, which parental controls may guard.
  vod?: VodQueueItem | null;
  catchupStart: number | null;
  paused: boolean;
  // Which load of a live stream plays: a timeshift's positions hold only within one.
  session?: number;
}

export interface SeekState {
  position: number;
  start: number;
  end: number;
  // The end is the live edge of a timeshifted channel.
  live: boolean;
  // It plays at that edge, as the TV's LIVE badge says.
  atLive: boolean;
}

// What plays, as a seek's undo names it: another channel, program, or title is not it.
export function playingItem(playing: PlayingSummary): string {
  if (playing.vod) return `vod:${playing.vod.kind}:${playing.vod.accountId}:${playing.vod.itemId}`;
  const key = playing.channel ? channelKey(playing.channel) : '';
  if (playing.kind === 'catchup') return `catchup:${key}:${String(playing.catchupStart)}`;
  return playing.session === undefined ? `live:${key}` : `live:${key}:${String(playing.session)}`;
}

export interface CompanionStateSource {
  section(): CompanionSection | null;
  playing(): PlayingSummary | null;
  audioTracks(): AudioTrackOption[];
  subtitleTracks(): SubtitleTrackOption[];
  hasCatalog(): boolean;
  aiReady(): boolean;
}

const RECENT_LIMIT = 8;
const FAVORITE_LIMIT = 24;

export function guardedChannel(channel: Channel): boolean {
  return ParentalControlService.enabled && ParentalControlService.protects(liveParentalRequest(channel));
}

// Whether what plays is one parental controls guard, so the phone sees it unnamed.
export function guardedPlaying(summary: PlayingSummary): boolean {
  if (summary.channel) return guardedChannel(summary.channel);
  return !!summary.vod && ParentalControlService.enabled && ParentalControlService.protects(vodParentalRequest(summary.vod));
}

function channelsFor(keys: string[], limit: number): CompanionChannelRow[] {
  const rows: CompanionChannelRow[] = [];
  for (const key of keys) {
    if (rows.length >= limit) break;
    const channel = PlaylistService.getByIndex(PlaylistService.indexOfKey(key));
    if (!channel || guardedChannel(channel)) continue;
    rows.push(channelRow(channel));
  }
  return rows;
}

function playingDetail(summary: PlayingSummary): string {
  const channel = summary.channel;
  if (summary.kind === 'vod' || !channel) return summary.detail;
  if (summary.kind === 'catchup' && summary.catchupStart !== null) {
    const id = EpgService.findChannelId(channel);
    return (id && EpgService.getProgrammeAtStart(id, summary.catchupStart)?.title) || '';
  }
  return nowAiring(channel)?.title ?? '';
}

function track(option: AudioTrackOption | SubtitleTrackOption): CompanionTrack {
  const sub = option as SubtitleTrackOption;
  // An AI translation carries the same suffix as in the player menu.
  const label = sub.aiCode ? `${option.label} · ✦ AI · ${sub.aiCode}` : option.label;
  return { index: option.index, label, active: option.active, available: option.available !== false };
}

/** What the phone remote shows: no stream URL, account, or guarded channel ever leaves the TV. */
export function buildCompanionState(source: CompanionStateSource): CompanionState {
  const summary = source.playing();
  const guarded = !!summary && guardedPlaying(summary);
  const playing = summary ? {
    kind: summary.kind,
    title: guarded ? '' : summary.title,
    detail: guarded ? '' : playingDetail(summary),
    paused: summary.paused,
  } : null;
  return {
    section: source.section(),
    playing,
    audio: summary ? source.audioTracks().map(track) : [],
    subtitles: summary ? source.subtitleTracks().map(track) : [],
    recent: channelsFor(StorageService.getRecentlyWatchedLive().map(entry => entry.channelKey), RECENT_LIMIT),
    favorites: channelsFor(StorageService.getFavorites(), FAVORITE_LIMIT),
    catalog: source.hasCatalog(),
    ai: source.aiReady(),
  };
}
