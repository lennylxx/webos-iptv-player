import type { Action, AudioTrackOption, CatchupInfo, Channel, PlaylistEntry, SeriesItem, SubtitleTrackOption, VodItem } from '../../types';
import type { CompanionReply, CompanionSection, NavSection, RemoteAction, VolumeStatus } from '../../../shared/companion';
import { FetchTextError, fetchWithTimeout } from '../../utils/fetch-helper';
import { createLogger } from '../../utils/logger';
import { serviceBase } from '../service-http';
import { PlaylistService } from '../playlist-service';
import { canStartOver } from '../start-over';
import { EpgService } from '../epg-service';
import { ReminderService } from '../reminder-service';
import { isLunaAvailable, lunaRequest } from '../luna';
import {
  afterChange,
  isVolumeAction,
  parseVolume,
  VOLUME_UNAVAILABLE,
  volumeRequest,
} from '../../../shared/volume';
import { channelExactStreamKey, channelKey } from '../../utils/channel';
import { buildCompanionState, playingItem, type PlayingSummary, type SeekState } from './companion-state';
import { archiveDecides, CompanionSearch, companionChannel, guardedChannel, rowProgramme } from './companion-search';
import { XtreamArchiveService } from '../xtream-archive';
import { StorageService } from '../storage-service';
import { catchupProgramme, findCatchupProgress } from '../../utils/catchup-progress';
import { CompanionAsk } from './companion-intent';
import { companionRequestPath, ROUTES } from '../../../shared/routes';

const log = createLogger('Companion');
const TIMEOUT = 4000;
const PUBLISH_DELAY_MS = 250;
// While a phone is in use, the "now airing" titles it shows are refreshed this often.
const REFRESH_MS = 60 * 1000;
const PHONE_ACTIVE_MS = 10 * 60 * 1000;

// The remote keys a phone may press, as the TV's own remote sends them.
// Each is also an Action the TV's own remote sends.
export const REMOTE_ACTIONS: Array<RemoteAction & Action> = [
  'up', 'down', 'left', 'right', 'select', 'back',
  'red', 'green', 'yellow', 'blue',
  'channel_up', 'channel_down', 'play', 'pause', 'rewind', 'fast_forward',
];

const NAV_SECTIONS: NavSection[] = ['live', 'epg', 'movies', 'series'];

export interface CompanionHost {
  press(action: Action): void;
  // Pauses or resumes what plays, fullscreen or in the live preview.
  setPaused(paused: boolean): void;
  // Something on the TV owns the keys (a prompt, a dropdown, list editing):
  // a phone must not switch views under it.
  busy(): boolean;
  section(): CompanionSection | null;
  openSection(section: NavSection | 'settings'): void;
  playChannel(index: number): void;
  // An aired program as catch-up.
  playCatchup(index: number, catchup: CatchupInfo): void;
  // The player's own channel up or down, wherever the keys are.
  stepChannel(up: boolean): void;
  // Adds the channel to favorites or removes it, as the TV's own key does.
  setFavorite(channel: Channel, on: boolean): void;
  // The player's next or previous episode; false when there is none to go to.
  skipEpisode(next: boolean): boolean;
  // Adds a movie or series to the watchlist or removes it; 'same' where it already was so.
  setWatchlist(account: PlaylistEntry, kind: 'movie' | 'series', item: VodItem | SeriesItem, on: boolean):
    'added' | 'removed' | 'full' | 'same';
  // Where what plays can be sought, and a seek there.
  seekState(): SeekState | 'loading' | null;
  seekTo(position: number): boolean;
  account(): PlaylistEntry | null;
  openMovie(account: PlaylistEntry, item: VodItem): void;
  openSeries(account: PlaylistEntry, item: SeriesItem): void;
  playing(): PlayingSummary | null;
  // The live channel on before the latest switch.
  previousChannel(): string | null;
  audioTracks(): AudioTrackOption[];
  selectAudioTrack(index: number): void;
  subtitleTracks(): SubtitleTrackOption[];
  selectSubtitleTrack(index: number): void;
  aiReady(): boolean;
  reminderToast(set: boolean): void;
}

// A command as it arrives: the service checked only its shape.
export interface IncomingCommand {
  type: string;
  [field: string]: unknown;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function integer(value: unknown): number | null {
  return typeof value === 'number' && Math.floor(value) === value ? value : null;
}

function audioCall(method: string, parameters: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    if (!isLunaAvailable()) {
      resolve(null);
      return;
    }
    lunaRequest('luna://com.webos.audio', {
      method,
      parameters,
      onSuccess: response => resolve(response as unknown as Record<string, unknown>),
      onFailure: () => resolve(null),
    });
  });
}

/** Volume and mute through the app's own identity, when the service's was refused. */
export async function appVolume(action: string): Promise<VolumeStatus> {
  const read = async (): Promise<VolumeStatus> => {
    const status = await audioCall('getVolume', {});
    return status ? parseVolume(status) : VOLUME_UNAVAILABLE;
  };
  if (action === 'status') return read();
  if (!isVolumeAction(action)) return VOLUME_UNAVAILABLE;
  const press = volumeRequest(action);
  if (!await audioCall(press.method, press.payload)) return VOLUME_UNAVAILABLE;
  return afterChange(action, await read());
}

/**
 * The TV's side of the phone remote. The service pushes `companion-request`;
 * this takes the queued commands over loopback, acts on each through the
 * host, and posts the reply the phone waits for. It also publishes the
 * state snapshot the phone shows, after every change that could alter it.
 */
export class CompanionClient {
  readonly search = new CompanionSearch();
  private publishTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  // The snapshot the service holds, so an unchanged one is not sent again.
  private published = '';
  private phoneActiveUntil = 0;
  private fetching = false;
  private fetchAgain = false;
  private readonly ai: CompanionAsk;
  private askController: AbortController | null = null;

  constructor(private readonly host: CompanionHost) {
    this.ai = new CompanionAsk({
      account: () => host.account(),
      playing: () => host.playing(),
      previousChannel: () => host.previousChannel(),
      audioTracks: () => host.audioTracks(),
      selectAudioTrack: index => host.selectAudioTrack(index),
      subtitleTracks: () => host.subtitleTracks(),
      selectSubtitleTrack: index => host.selectSubtitleTrack(index),
      setPaused: paused => host.setPaused(paused),
      playChannel: (key, cid, index) => this.playRow(key, cid, index),
      playChannelAt: index => this.playChannelAt(index),
      stepChannel: up => this.stepChannel(up),
      openSection: section => this.openSection(section),
      setFavorite: (key, on) => this.setFavorite(key, on),
      skipEpisode: next => this.skipEpisode(next),
      seekState: () => host.seekState(),
      setWatchlist: (kind, id, on) => this.setWatchlist(kind, id, on),
      seekTo: position => this.seekTo(position, null),
      volume: action => appVolume(action),
      program: (key, cid, start, pid, ordinal, index) => this.program(key, cid, start, pid, ordinal, index),
      replay: (key, cid, start, pid, wanted, ordinal, index) => this.replay(key, cid, start, pid, wanted, ordinal, index),
      openTitle: (kind, id) => this.openTitle(kind, id),
    }, this.search);
  }

  /** Something the phone shows may have changed; publish soon. */
  notify(): void {
    if (this.publishTimer || !this.phoneActive()) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      void this.publish();
    }, PUBLISH_DELAY_MS);
  }

  async publish(force = false): Promise<boolean> {
    const base = serviceBase();
    if (!base) return false;
    const state = buildCompanionState({
      section: () => this.host.section(),
      playing: () => this.host.playing(),
      audioTracks: () => this.host.audioTracks(),
      subtitleTracks: () => this.host.subtitleTracks(),
      hasCatalog: () => !!this.host.account(),
      aiReady: () => this.host.aiReady(),
    });
    const body = JSON.stringify(state);
    // Each publish wakes every phone, and would redraw an open track list under a finger.
    if (!force && body === this.published) return true;
    try {
      const res = await fetchWithTimeout(`${base}${ROUTES.companionState}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body,
      }, TIMEOUT);
      if (!res.ok) log.warn('Companion state publish failed', 'event=companion.state.failed', `status=${res.status}`);
      else this.published = body;
      return res.ok;
    } catch (e) {
      log.debug('Companion state publish failed:', e);
      return false;
    }
  }

  /** The service pushed `companion-request`: take the queue and act on each command. */
  async processRequests(): Promise<void> {
    if (this.fetching) {
      this.fetchAgain = true;
      return;
    }
    this.fetching = true;
    try {
      do {
        this.fetchAgain = false;
        const requests = await this.takeRequests();
        for (const request of requests) void this.handle(request.id, request.command);
      } while (this.fetchAgain);
    } finally {
      this.fetching = false;
    }
  }

  /** The active account changed: the phone remote's search lets the last one go. */
  accountChanged(): void {
    // An AI request under way answers for the account it began on: it stops.
    this.askController?.abort();
    this.search.accountChanged();
  }

  /** Channels, guide, or catalogs were reloaded: the phone remote's search indexes them again. */
  listsChanged(): void {
    this.askController?.abort();
    this.search.invalidate();
  }

  /** The service stopped: nothing is held for a phone any more. */
  stop(): void {
    if (this.publishTimer) clearTimeout(this.publishTimer);
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.publishTimer = null;
    this.refreshTimer = null;
    this.phoneActiveUntil = 0;
    this.published = '';
    this.askController?.abort();
    this.askController = null;
    this.search.release();
  }

  private phoneActive(): boolean {
    return Date.now() < this.phoneActiveUntil;
  }

  private markPhoneActive(): void {
    this.phoneActiveUntil = Date.now() + PHONE_ACTIVE_MS;
    if (this.refreshTimer) return;
    const tick = (): void => {
      this.refreshTimer = null;
      if (!this.phoneActive()) return;
      void this.publish();
      this.refreshTimer = setTimeout(tick, REFRESH_MS);
    };
    this.refreshTimer = setTimeout(tick, REFRESH_MS);
  }

  private async takeRequests(): Promise<Array<{ id: number; command: IncomingCommand }>> {
    const base = serviceBase();
    if (!base) return [];
    try {
      const res = await fetchWithTimeout(`${base}${ROUTES.companionRequests}`, {}, TIMEOUT);
      if (!res.ok) {
        log.warn('Companion requests fetch failed', 'event=companion.requests.failed', `status=${res.status}`);
        return [];
      }
      const list = await res.json() as unknown;
      return Array.isArray(list) ? list.filter((item): item is { id: number; command: IncomingCommand } =>
        !!item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'number'
        && !!(item as { command?: unknown }).command) : [];
    } catch (e) {
      log.warn('Companion requests fetch failed', 'event=companion.requests.failed', 'status=network', e);
      return [];
    }
  }

  private async handle(id: number, command: IncomingCommand): Promise<void> {
    this.markPhoneActive();
    let reply: CompanionReply;
    try {
      reply = await this.execute(command, id);
    } catch (e) {
      log.warn('Companion command failed', 'event=companion.command.failed', `type=${text(command.type)}`,
        'reason=error', e);
      reply = { ok: false, error: 'failed' };
    }
    if (!reply.ok && reply.error !== 'failed') {
      log.info('Companion command refused', 'event=companion.command.failed', `type=${text(command.type)}`,
        `reason=${reply.error ?? 'unknown'}`);
    }
    await this.reply(id, reply);
    this.notify();
  }

  private async reply(id: number, body: CompanionReply): Promise<void> {
    const base = serviceBase();
    if (!base) return;
    try {
      await fetchWithTimeout(`${base}${companionRequestPath(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, TIMEOUT);
    } catch (e) {
      log.debug('Companion reply failed:', e);
    }
  }

  async execute(command: IncomingCommand, id?: number): Promise<CompanionReply> {
    switch (command.type) {
      case 'hello':
        await this.publish(true);
        return { ok: true };
      case 'key': {
        const action = command.action as RemoteAction & Action;
        if (REMOTE_ACTIONS.indexOf(action) < 0) return { ok: false, error: 'invalid' };
        this.host.press(action);
        return { ok: true };
      }
      case 'play-pause': {
        const playing = this.host.playing();
        if (!playing) return { ok: false, error: 'idle' };
        this.host.setPaused(!playing.paused);
        return { ok: true };
      }
      case 'section': {
        const section = command.section as NavSection;
        if (NAV_SECTIONS.indexOf(section) < 0) return { ok: false, error: 'invalid' };
        if ((section === 'movies' || section === 'series') && !this.host.account()) {
          return { ok: false, error: 'unavailable' };
        }
        if (this.host.busy()) return { ok: false, error: 'busy' };
        this.host.openSection(section);
        return { ok: true };
      }
      case 'audio-track': {
        const index = integer(command.index);
        if (index === null || !this.host.playing()) return { ok: false, error: 'invalid' };
        this.host.selectAudioTrack(index);
        return { ok: true };
      }
      case 'subtitle-track': {
        const index = integer(command.index);
        if (index === null || !this.host.playing()) return { ok: false, error: 'invalid' };
        this.host.selectSubtitleTrack(index);
        return { ok: true };
      }
      case 'play-channel': {
        return this.playRow(text(command.key), text(command.cid), integer(command.index) ?? undefined);
      }
      case 'program':
        return this.program(text(command.key), text(command.cid), integer(command.start), text(command.pid),
          integer(command.ordinal) ?? 0, integer(command.index) ?? undefined);
      case 'replay':
        return this.replay(text(command.key), text(command.cid), integer(command.start), text(command.pid),
          id === undefined ? undefined : () => this.stillWaiting(id), integer(command.ordinal) ?? 0,
          integer(command.index) ?? undefined);
      case 'unremind':
        return this.unremind(text(command.key), integer(command.start));
      case 'favorite':
        if (typeof command.on !== 'boolean') return { ok: false, error: 'invalid' };
        return this.setFavorite(text(command.key), command.on);
      case 'watchlist':
        if (typeof command.on !== 'boolean') return { ok: false, error: 'invalid' };
        return this.setWatchlist(command.kind === 'series' ? 'series' : 'movie', text(command.id), command.on);
      case 'seek': {
        const position = typeof command.position === 'number' && isFinite(command.position) ? command.position : null;
        if (position === null) return { ok: false, error: 'invalid' };
        return this.seekTo(position, text(command.item));
      }
      case 'open-title':
        return this.openTitle(command.kind === 'series' ? 'series' : 'movie', text(command.id));
      case 'search': {
        const results = await this.search.search(text(command.query), this.host.account());
        if (results === 'unavailable') return { ok: false, error: 'unavailable' };
        return results ? { ok: true, results } : { ok: false, error: 'superseded' };
      }
      case 'volume':
        return { ok: true, volume: await appVolume(text(command.action)) };
      case 'ask': {
        if (!this.host.aiReady()) return { ok: false, error: 'ai-off' };
        this.askController?.abort();
        const controller = new AbortController();
        this.askController = controller;
        try {
          return await this.ai.ask(text(command.text), text(command.locale), controller.signal,
            () => (id === undefined ? Promise.resolve(true) : this.stillWaiting(id)));
        } finally {
          if (this.askController === controller) this.askController = null;
        }
      }
      default:
        return { ok: false, error: 'invalid' };
    }
  }

  // Whether the phone behind command `id` still waits; when the service can't
  // say, the command goes ahead.
  private async stillWaiting(id: number): Promise<boolean> {
    const base = serviceBase();
    if (!base) return true;
    try {
      await fetchWithTimeout(`${base}${companionRequestPath(id)}`, {}, TIMEOUT);
      return true;
    } catch (e) {
      return !(e instanceof FetchTextError && e.status === 404);
    }
  }

  // The entry a row names, on the list place it was offered for while still there.
  playRow(key: string, cid: string, index?: number): CompanionReply {
    const channel = rowChannel(key, cid, index);
    const place = channel ? PlaylistService.indexOf(channel) : -1;
    if (!channel || place < 0) return { ok: false, error: 'missing' };
    if (this.host.busy()) return { ok: false, error: 'busy' };
    this.host.playChannel(place);
    return { ok: true };
  }

  // The channel at a list position itself, as the remote's digits tune it,
  // even where the same stream sits earlier in the list.
  playChannelAt(index: number): CompanionReply {
    const channel = PlaylistService.getByIndex(index);
    if (!channel || guardedChannel(channel)) return { ok: false, error: 'missing' };
    if (this.host.busy()) return { ok: false, error: 'busy' };
    this.host.playChannel(index);
    return { ok: true };
  }

  // The player steps as its channel keys do, in the list it keeps, whatever
  // view has the TV's keys. A locked channel next asks for the PIN first.
  stepChannel(up: boolean): CompanionReply {
    if (this.host.busy()) return { ok: false, error: 'busy' };
    const playing = this.host.playing();
    if (!playing) return { ok: false, error: 'idle' };
    // A movie or an episode has no channel to step from.
    if (!playing.channel) return { ok: false, error: 'unavailable' };
    const before = channelKey(playing.channel);
    this.host.stepChannel(up);
    const after = this.host.playing();
    if (after && after.channel && channelKey(after.channel) !== before) return { ok: true };
    return { ok: false, error: this.host.busy() ? 'busy' : 'missing' };
  }

  openSection(section: 'epg' | 'settings'): CompanionReply {
    if (this.host.busy()) return { ok: false, error: 'busy' };
    this.host.openSection(section);
    return { ok: true };
  }

  // A channel the phone may see, never a guarded one.
  setFavorite(key: string, on: boolean): CompanionReply {
    const channel = companionChannel(key);
    if (!channel) return { ok: false, error: 'missing' };
    // Editing a list on the TV may be editing favorites.
    if (this.host.busy()) return { ok: false, error: 'busy' };
    this.host.setFavorite(channel, on);
    return { ok: true };
  }

  // The player decides first: counting down to the next episode, nothing
  // plays, yet forward starts it.
  skipEpisode(next: boolean): CompanionReply {
    if (this.host.busy()) return { ok: false, error: 'busy' };
    if (this.host.skipEpisode(next)) return { ok: true };
    const playing = this.host.playing();
    if (!playing) return { ok: false, error: 'idle' };
    if (!playing.vod || playing.vod.kind !== 'episode') return { ok: false, error: 'unavailable' };
    return { ok: false, error: 'missing' };
  }

  // A title the phone was shown, as `openTitle` takes it. `full` where the
  // watchlist had no room, `same` where it already was so.
  setWatchlist(kind: 'movie' | 'series', id: string, on: boolean): CompanionReply & { full?: true; same?: true } {
    const account = this.host.account();
    const item = account ? this.search.findTitle(kind, id, account.id) : null;
    if (!account || !item) return { ok: false, error: 'missing' };
    if (this.host.busy()) return { ok: false, error: 'busy' };
    const result = this.host.setWatchlist(account, kind, item, on);
    return result === 'full' ? { ok: true, full: true } : result === 'same' ? { ok: true, same: true } : { ok: true };
  }

  // A seek within what plays; one offered for something else (`item`) is refused.
  seekTo(position: number, item: string | null): CompanionReply {
    if (this.host.busy()) return { ok: false, error: 'busy' };
    const playing = this.host.playing();
    if (!playing) return { ok: false, error: 'idle' };
    if (item !== null && playingItem(playing) !== item) return { ok: false, error: 'ended' };
    return this.host.seekTo(position) ? { ok: true } : { ok: false, error: 'unavailable' };
  }

  /** An aired program as catch-up, once the archive confirms it, from where it was left. */
  // `pid` and `ordinal`: which of the programmes starting then, as the row offered it.
  async replay(
    key: string,
    cid: string,
    start: number | null,
    pid: string,
    wanted?: () => Promise<boolean>,
    ordinal = 0,
    index?: number,
  ): Promise<CompanionReply> {
    let channel = rowChannel(key, cid, index);
    if (!channel || start === null || ordinal < 0) return { ok: false, error: 'missing' };
    let programme = rowProgramme(channel, start, pid, ordinal);
    if (!programme) return { ok: false, error: 'missing' };
    // A program on air replays only from an archive that can start it over.
    if (programme.stop.getTime() > Date.now() && !canStartOver(channel, programme)) return { ok: false, error: 'invalid' };
    if (archiveDecides(channel, programme)) {
      try {
        await XtreamArchiveService.load(channel);
      } catch (e) {
        log.debug('Archive load failed:', e);
      }
    }
    // Finding the row or loading its archive may have taken a while: act only
    // for a phone that still waits, on the entry and programme the row stood
    // for, if the lists still hold them, a reload having rebuilt them or not.
    if (wanted && !(await wanted())) return { ok: false, error: 'cancelled' };
    channel = rowChannel(key, cid, index);
    programme = channel ? rowProgramme(channel, start, pid, ordinal) : null;
    if (!channel || !programme) return { ok: false, error: 'missing' };
    const now = Date.now();
    // The guide may since have moved its end past now, on air again.
    if (programme.stop.getTime() > now && !canStartOver(channel, programme)) return { ok: false, error: 'invalid' };
    if (!XtreamArchiveService.isAvailable(channel, start, now, programme.catchupId, programme.stop.getTime() > now)) {
      return { ok: false, error: 'unavailable' };
    }
    const place = PlaylistService.indexOf(channel);
    if (place < 0 || guardedChannel(channel)) return { ok: false, error: 'missing' };
    if (this.host.busy()) return { ok: false, error: 'busy' };
    const found = findCatchupProgress(StorageService.getCatchupProgressList(key), catchupProgramme(programme));
    const progress = found && !found.completed ? found : undefined;
    this.host.playCatchup(place, {
      start: Math.floor(start / 1000),
      end: Math.floor(programme.stop.getTime() / 1000),
      title: programme.title,
      description: programme.description,
      icon: programme.icon,
      ...(programme.catchupId ? { catchupId: programme.catchupId } : {}),
      epgSourceUrl: EpgService.getSourceUrl(channel) ?? undefined,
      ...(progress ? { resumeSecs: progress.position } : {}),
    });
    return { ok: true };
  }

  /** Removes a reminder; unlike `program`, never tunes in, even once the program started. */
  unremind(key: string, start: number | null): CompanionReply {
    if (start === null) return { ok: false, error: 'invalid' };
    if (ReminderService.has(key, start)) {
      ReminderService.remove(key, start);
      this.host.reminderToast(false);
    }
    return { ok: true, reminder: false };
  }

  /** A program row: a future one toggles its reminder, the same one started since tunes in. */
  program(key: string, cid: string, start: number | null, pid: string, ordinal = 0, index?: number): CompanionReply {
    const channel = rowChannel(key, cid, index);
    if (!channel || start === null || ordinal < 0) return { ok: false, error: 'missing' };
    const programme = rowProgramme(channel, start, pid, ordinal);
    if (!programme) return { ok: false, error: 'missing' };
    const now = Date.now();
    if (programme.stop.getTime() <= now) return { ok: false, error: 'ended' };
    if (programme.start.getTime() <= now) return this.playChannelAt(PlaylistService.indexOf(channel));
    if (ReminderService.has(key, start)) {
      ReminderService.remove(key, start);
      this.host.reminderToast(false);
      return { ok: true, reminder: false };
    }
    ReminderService.add({
      channelKey: key,
      channelName: channel.name,
      playlistIds: channel.playlistIds.slice(),
      epgSourceUrl: EpgService.getSourceUrl(channel) ?? undefined,
      title: programme.title,
      startMs: start,
      stopMs: programme.stop.getTime(),
    });
    this.host.reminderToast(true);
    return { ok: true, reminder: true };
  }

  openTitle(kind: 'movie' | 'series', id: string): CompanionReply {
    const account = this.host.account();
    const item = account ? this.search.findTitle(kind, id, account.id) : null;
    if (!account || !item) return { ok: false, error: 'missing' };
    if (this.host.busy()) return { ok: false, error: 'busy' };
    if (kind === 'movie') this.host.openMovie(account, item as VodItem);
    else this.host.openSeries(account, item as SeriesItem);
    return { ok: true };
  }
}

// The entry a row stands for: the list place it was offered for while that
// entry is still there, else the entry wherever it moved, never another that
// only shares its key. A row offered while its key named one entry (no
// `index`) keeps to the one entry of that key a token rotated since.
function rowChannel(key: string, cid: string, index: number | undefined): Channel | null {
  const at = index === undefined ? null : PlaylistService.getByIndex(index);
  if (at && channelKey(at) === key && channelExactStreamKey(at) === cid) return guardedChannel(at) ? null : at;
  const shared: Channel[] = [];
  for (const place of PlaylistService.indicesOfKey(key)) {
    const channel = PlaylistService.getByIndex(place);
    if (channel) shared.push(channel);
  }
  for (const channel of shared) {
    if (channelExactStreamKey(channel) === cid && !guardedChannel(channel)) return channel;
  }
  return index === undefined && shared.length === 1 && !guardedChannel(shared[0]) ? shared[0] : null;
}
