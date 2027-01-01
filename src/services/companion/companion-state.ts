import type { AudioTrackOption, Channel, SubtitleTrackOption, VodQueueItem } from '../../types';
import { EpgService } from '../epg-service';
import { StorageService } from '../storage-service';
import { liveParentalRequest, ParentalControlService, vodParentalRequest } from '../parental-control';
import { channelKey } from '../../utils/channel';
import { channelRow, firstChannel, nowAiring } from './companion-search';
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
  // The catch-up programme that plays, as its replay named it (ms), and the
  // entry it started from, whose parental groups guard it, and its XMLTV
  // catch-up id, which tells apart programmes alike in all else (TV-side only).
  catchup?: { title: string; start: number; stop: number; channel?: Channel; catchupId?: string } | null;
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
  if (summary.catchup?.channel && guardedChannel(summary.catchup.channel)) return true;
  if (summary.channel) return guardedChannel(summary.channel);
  return !!summary.vod && ParentalControlService.enabled && ParentalControlService.protects(vodParentalRequest(summary.vod));
}

function channelsFor(keys: string[], limit: number, scope?: 'history'): CompanionChannelRow[] {
  const rows: CompanionChannelRow[] = [];
  for (const key of keys) {
    if (rows.length >= limit) break;
    const channel = firstChannel(key, scope);
    if (!channel || guardedChannel(channel)) continue;
    rows.push(channelRow(channel));
  }
  return rows;
}

/**
 * The catch-up programme that plays: the replay's own, since programmes
 * that start together tell apart only by it; else the guide's at its start.
 */
export function playingCatchup(summary: PlayingSummary): { title: string; start: number; stop: number } | null {
  if (summary.catchup?.title) {
    const { title, start, stop } = summary.catchup;
    return { title, start, stop };
  }
  const channel = summary.channel;
  if (!channel || summary.catchupStart === null) return null;
  const id = EpgService.findChannelId(channel);
  const programme = id ? EpgService.getProgrammeAtStart(id, summary.catchupStart) : null;
  return programme ? { title: programme.title, start: programme.start.getTime(), stop: programme.stop.getTime() } : null;
}

function playingDetail(summary: PlayingSummary): string {
  const channel = summary.channel;
  if (summary.kind === 'vod' || !channel) return summary.detail;
  if (summary.kind === 'catchup' && summary.catchupStart !== null) return playingCatchup(summary)?.title ?? '';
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
    recent: channelsFor(StorageService.getRecentlyWatchedLive().map(entry => entry.channelKey), RECENT_LIMIT, 'history'),
    favorites: channelsFor(StorageService.getFavorites(), FAVORITE_LIMIT),
    catalog: source.hasCatalog(),
    ai: source.aiReady(),
  };
}
