import type { Channel, Reminder } from '../types';
import { CONFIG } from '../config';
import { StorageService } from './storage-service';
import { PlaylistService } from './playlist-service';
import { EpgService } from './epg-service';
import {
  channelIdentityIndex, channelKey, primaryChannelKey, reminderBelongsTo, reminderChannelIndex, reminderChannelKey,
} from '../utils/channel';
import { truncate } from '../utils/text';
import { t } from '../i18n';
import { createLogger } from '../utils/logger';
import { isSourceEnabled } from '../utils/playlist';
import { isLunaAvailable, lunaRequest } from './luna';
import { ParentalControlService, liveParentalRequest } from './parental-control';
import {
  parseReminderChannelKey,
  REMINDER_ALERT_METHOD,
  REMINDER_COPY_VERSION,
  type ReminderAlertRequest,
} from '../../shared/reminder';

const log = createLogger('Reminder');

function activityName(chKey: string, startMs: number): string {
  return `iptvReminder-${chKey}-${startMs}`;
}

// The last count logged, so a repeated prune stays quiet.
let loggedDormant = 0;

function reminderTarget(item: Pick<Reminder, 'channelKey' | 'playlistIds' | 'epgSourceUrl'>): Channel | null {
  const channels = PlaylistService.getUnconcealedChannels();
  const index = reminderChannelIndex(channels, item, true);
  if (index >= 0) return channels[index];
  if (!item.epgSourceUrl) return null;
  // A formerly shared stream can split into two addresses with the same key.
  const candidates = channelIdentityIndex(channels).duplicates.get(item.channelKey);
  if (!candidates) return null;
  let match: Channel | null = null;
  for (const i of candidates) {
    const ch = channels[i];
    if (!reminderBelongsTo(item, ch) || EpgService.getSourceUrl(ch) !== item.epgSourceUrl) continue;
    if (match) return null;
    match = ch;
  }
  return match;
}

// A system alarm can outlive its local reminder. Never guess between token variants.
function launchChannel(raw: unknown): Channel | null {
  const key = parseReminderChannelKey(raw);
  if (!key) return null;
  const stable = /^[0-9a-f]{8}$/.test(key) ? StorageService.migratedAlarmKey(key) : key;
  if (stable) return reminderTarget({ channelKey: stable });
  const alarms = StorageService.getReminders().filter(item => item.channelKey === key);
  if (!alarms.length) return reminderTarget({ channelKey: key });
  const match = reminderTarget(alarms[0]);
  return alarms.every((item, i) => i === 0 || reminderTarget(item) === match) ? match : null;
}

function matchesReminder(item: Reminder, key: string, start: number): boolean {
  if (item.startMs !== start) return false;
  const channels = PlaylistService.getUnconcealedChannels();
  if (!item.playlistIds?.length && item.channelKey === key) return true;
  const resolved = reminderChannelKey(channels, item);
  return resolved !== null && (key === item.channelKey || primaryChannelKey(channels, key) === resolved);
}

// Prefer the stored alarm over a different channel that now shares its URL key.
function findReminder(list: Reminder[], key: string, start: number): Reminder | undefined {
  const exact = list.find(item => item.channelKey === key && item.startMs === start);
  if (exact) return matchesReminder(exact, key, start) ? exact : undefined;
  return list.find(item => matchesReminder(item, key, start));
}

class ReminderServiceImpl {
  private _devMode = false;
  private scheduledConcealed = new Map<string, boolean>();
  private changeListeners: Array<() => void> = [];
  private _revision = 0;

  setDevMode(v: boolean): void { this._devMode = v; }

  get devMode(): boolean { return this._devMode; }

  // Changes whenever the stored reminders do.
  get revision(): number { return this._revision; }

  onChange(listener: () => void): () => void {
    this.changeListeners.push(listener);
    return () => {
      this.changeListeners = this.changeListeners.filter(item => item !== listener);
    };
  }

  private save(list: Reminder[]): void {
    StorageService.setReminders(list);
    this._revision++;
  }

  // Runs once the schedules match the stored list, so a failing listener
  // can never leave an alarm behind.
  private notifyChange(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch {
        log.warn('Reminder listener failed', 'event=reminder.listener.failed');
      }
    }
  }

  list(): Reminder[] {
    return StorageService.getReminders();
  }

  listManageable(now = Date.now()): Reminder[] {
    this.prune(now);
    return this.list()
      .filter(r => now < r.startMs && reminderChannelKey(PlaylistService.channels, r) !== null)
      .sort((a, b) => a.startMs - b.startMs);
  }

  has(chKey: string, startMs: number): boolean {
    return this.list().some(r => matchesReminder(r, chKey, startMs));
  }

  add(reminder: Reminder): void {
    if (this.has(reminder.channelKey, reminder.startMs)) return;
    const list = this.list();
    list.push(reminder);
    this.save(list);
    log.info(
      'Reminder added',
      'event=reminder.added',
      new Date(reminder.startMs).toISOString(),
    );
    this.schedule(reminder);
    this.notifyChange();
  }

  remove(chKey: string, startMs: number): void {
    const list = this.list();
    const removed = findReminder(list, chKey, startMs);
    if (!removed) return;
    this.save(list.filter(r => r !== removed));
    this.cancelSchedule(removed.channelKey, startMs);
    this.notifyChange();
    log.info('Reminder removed', 'event=reminder.removed', 'count=1');
  }

  clearAll(): void {
    const reminders = this.list();
    this.save([]);
    for (const reminder of reminders) {
      this.cancelSchedule(reminder.channelKey, reminder.startMs);
    }
    this.notifyChange();
    if (reminders.length) {
      log.info(
        'Reminders cleared',
        'event=reminder.cleared',
        `count=${String(reminders.length)}`,
      );
    }
  }

  markAnswered(chKey: string, startMs: number): void {
    const list = this.list();
    const r = findReminder(list, chKey, startMs);
    if (!r) return;
    r.answered = true;
    this.save(list);
    this.notifyChange();
  }

  resolveChannelIndex(channelKey: string, playlistIds?: readonly string[]): number {
    return reminderChannelIndex(PlaylistService.channels, { channelKey, playlistIds }, true);
  }

  resolveReminder(item: Reminder): Channel | null {
    return reminderTarget(item);
  }

  // Parental concealment hides a channel without removing it, so its
  // reminders and alarms must survive.
  private concealedByParental(reminder: Reminder): boolean {
    const channel = reminderTarget(reminder);
    if (channel) return ParentalControlService.concealedWhenLocked(liveParentalRequest(channel));
    return this.channelExists(reminder);
  }

  // Reschedules reminders whose system notification must switch between the
  // real names and the generic locked text after locks or hide mode change.
  refreshParentalCopy(now = Date.now()): void {
    for (const reminder of this.list()) {
      if (reminder.answered || reminder.startMs <= now || reminder.stopMs <= now) continue;
      const name = activityName(reminder.channelKey, reminder.startMs);
      if (!this.channelExists(reminder)) continue;
      if (this.scheduledConcealed.get(name) !== this.concealedByParental(reminder)) {
        this.schedule(reminder);
      }
    }
  }

  private channelExists(item: Reminder): boolean {
    return reminderChannelKey(PlaylistService.getUnconcealedChannels(), item) !== null;
  }

  // A disabled source, an Xtream account the avatar has not selected, or one
  // whose last load failed may bring it back.
  private unavailableForNow(reminder: Reminder): boolean {
    if (PlaylistService.mayRecoverLiveKey(reminder.channelKey)) return true;
    const ids = reminder.playlistIds;
    const loaded = new Set(StorageService.getLoadedPlaylists().map(source => source.id));
    // Older reminders name no source: any source not loaded now may hold it.
    if (!ids?.length) {
      return StorageService.getPlaylists().some(source =>
        isSourceEnabled(source) && !loaded.has(source.id));
    }
    const matching = StorageService.getPlaylists()
      .filter(source => ids.includes(source.id));
    // A loaded manual source cannot stand in for an inactive account's key.
    const owner = matching.find(source => source.source === 'xtream'
      && reminder.channelKey.startsWith('xc:' + encodeURIComponent(source.id) + ':'));
    if (owner) return !loaded.has(owner.id) || PlaylistService.hasFailedSource([owner.id]);
    return matching.length > 0 && matching.every(source =>
      !loaded.has(source.id) || PlaylistService.hasFailedSource([source.id]));
  }

  migrateEpgOffsets(
    previous: Record<string, number>,
    next: Record<string, number>,
    sourceByChannel: Record<string, string>,
    now = Date.now(),
  ): void {
    const reminders = this.list();
    let changed = false;
    const touchedKeys = new Set<string>();
    for (const reminder of reminders) {
      const sourceUrl = reminder.epgSourceUrl ?? sourceByChannel[reminder.channelKey];
      if (!sourceUrl) continue;
      const deltaMs = ((next[sourceUrl] ?? 0) - (previous[sourceUrl] ?? 0)) * 60_000;
      if (!deltaMs) continue;
      this.cancelSchedule(reminder.channelKey, reminder.startMs);
      reminder.startMs += deltaMs;
      reminder.stopMs += deltaMs;
      reminder.epgSourceUrl = sourceUrl;
      touchedKeys.add(`${reminder.channelKey}|${reminder.startMs}`);
      changed = true;
    }
    if (!changed) return;

    const deduped: Reminder[] = [];
    const indexByKey = new Map<string, number>();
    for (const reminder of reminders) {
      const key = `${reminder.channelKey}|${reminder.startMs}`;
      const existingIndex = indexByKey.get(key);
      if (existingIndex === undefined) {
        indexByKey.set(key, deduped.length);
        deduped.push(reminder);
        continue;
      }
      touchedKeys.add(key);
      const existing = deduped[existingIndex];
      if (existing.answered && !reminder.answered) deduped[existingIndex] = reminder;
    }

    this.save(deduped);
    for (const reminder of deduped) {
      const key = `${reminder.channelKey}|${reminder.startMs}`;
      if (!touchedKeys.has(key)) continue;
      if (!reminder.answered && reminder.startMs > now && reminder.stopMs > now) {
        this.schedule(reminder);
      } else {
        this.cancelSchedule(reminder.channelKey, reminder.startMs);
      }
    }
    this.notifyChange();
  }

  /** The launch param names a reminder's channel to tune. */
  launchesChannel(rawLaunchParams: unknown): boolean {
    return parseReminderChannelKey(rawLaunchParams) !== null;
  }

  // Parse a reminderChannelKey out of a launch param (JSON string on cold
  // launch, object on webOSRelaunch) and resolve it to a channel index (-1 if
  // absent, malformed, or the channel is gone).
  resolveLaunchChannel(rawLaunchParams: unknown): number {
    const channel = launchChannel(rawLaunchParams);
    return channel ? PlaylistService.channels.indexOf(channel) : -1;
  }

  // A hidden locked channel isn't in the visible list; a reminder for it
  // still needs it to ask for the PIN.
  concealedChannel(channelKey: string, playlistIds?: readonly string[]): Channel | null {
    if (this.resolveChannelIndex(channelKey, playlistIds) >= 0) return null;
    const channels = PlaylistService.getUnconcealedChannels();
    return channels[reminderChannelIndex(channels, { channelKey, playlistIds }, true)] ?? null;
  }

  resolveConcealedLaunchChannel(rawLaunchParams: unknown): { key: string; channel: Channel } | null {
    const channel = launchChannel(rawLaunchParams);
    return channel && !PlaylistService.channels.includes(channel) ? { key: channelKey(channel), channel } : null;
  }

  // Includes reminders for channels hide mode conceals; they prompt without names.
  dueNow(now = Date.now()): Reminder[] {
    return this.list().filter(r =>
      !r.answered && r.startMs <= now && now < r.stopMs && reminderTarget(r) !== null);
  }

  prune(now = Date.now()): void {
    // A channel still loading is not gone: keep its reminder and schedule.
    const complete = PlaylistService.complete;
    const list = this.list();
    let dormant = 0;
    const kept = list.filter(r => {
      if (now >= r.stopMs) return false;
      if (!complete || this.channelExists(r)) return true;
      if (!this.unavailableForNow(r)) return false;
      dormant++;
      return true;
    });
    // Explains a reminder that neither fires nor is deleted.
    if (complete && dormant !== loggedDormant) {
      loggedDormant = dormant;
      log.info('Reminders wait for their source', 'event=reminder.dormant', `count=${String(dormant)}`);
    }
    if (kept.length !== list.length) {
      this.save(kept);
      for (const r of list) {
        if (!kept.includes(r)) this.cancelSchedule(r.channelKey, r.startMs);
      }
      this.notifyChange();
    }
    for (const r of kept) {
      if (complete && !this.channelExists(r)) {
        this.cancelSchedule(r.channelKey, r.startMs);
      }
    }
  }

  migrated(removed: Reminder[]): void {
    this._revision++;
    for (const item of removed) this.cancelSchedule(item.channelKey, item.startMs);
    this.reschedulePending();
    this.notifyChange();
  }

  reschedulePending(now = Date.now()): void {
    for (const reminder of this.list()) {
      if (!reminder.answered && reminder.startMs > now && reminder.stopMs > now
          && this.channelExists(reminder)) {
        this.schedule(reminder);
      }
    }
  }

  private localTimeString(ms: number): string {
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
      + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  private schedule(reminder: Reminder): void {
    if (!isLunaAvailable()) {
      log.debug('Luna unavailable — reminder is in-app only');
      return;
    }
    const name = activityName(reminder.channelKey, reminder.startMs);
    const concealed = this.concealedByParental(reminder);
    this.scheduledConcealed.set(name, concealed);
    // Cap title/channel so a long name can't overflow the toast/alert.
    const title = concealed ? '' : truncate(reminder.title, CONFIG.REMINDER.TITLE_MAX);
    const channel = concealed ? '' : truncate(reminder.channelName, CONFIG.REMINDER.CHANNEL_MAX);
    // Dev mode: fire an interactive system alert (app open or closed) via the
    // bundled service. Retail: a passive toast (the actionable prompt is in-app).
    const alert: ReminderAlertRequest = {
      copyVersion: REMINDER_COPY_VERSION,
      title,
      channelName: channel,
      channelKey: reminder.channelKey,
      appId: CONFIG.APP_ID,
      alertTitle: t('reminder.title'),
      alertMessage: concealed
        ? t('reminder.lockedMessage')
        : t('reminder.message', { channel, title }),
      watchLabel: t('reminder.watchNow'),
      cancelLabel: t('common.cancel'),
    };
    const callback = this._devMode
      ? { method: `luna://${CONFIG.SERVICE_ID}/${REMINDER_ALERT_METHOD}`, params: alert }
      : {
          method: 'luna://com.webos.notification/createToast',
          params: {
            sourceId: CONFIG.APP_ID,
            message: concealed
              ? t('reminder.lockedToast')
              : t('reminder.toast', { channel, title }),
          },
        };
    try {
      lunaRequest('luna://com.webos.service.activitymanager', {
        method: 'create',
        parameters: {
          activity: {
            name,
            description: t('reminder.title'),
            type: { foreground: true, persist: true },
            schedule: { start: this.localTimeString(reminder.startMs), local: true },
            callback,
          },
          start: true,
          replace: true,
        },
        onSuccess: () => log.info(
          'Reminder activity scheduled',
          'event=reminder.schedule.completed',
        ),
        onFailure: () => log.warn(
          'Reminder activity schedule failed',
          'event=reminder.schedule.failed',
          'reason=request_failed',
        ),
      });
    } catch (e) {
      log.warn(
        'Reminder activity schedule threw',
        'event=reminder.schedule.failed',
        'reason=exception',
        e,
      );
    }
  }

  private cancelSchedule(chKey: string, startMs: number): void {
    if (!isLunaAvailable()) return;
    try {
      lunaRequest('luna://com.webos.service.activitymanager', {
        method: 'cancel',
        parameters: { activityName: activityName(chKey, startMs) },
        onSuccess: () => log.debug(
          'Reminder activity cancelled',
          'event=reminder.cancel.completed',
        ),
        onFailure: () => log.debug(
          'Reminder activity cancel failed',
          'event=reminder.cancel.failed',
          'reason=request_failed',
        ),
      });
    } catch (e) {
      log.warn(
        'Reminder activity cancel threw',
        'event=reminder.cancel.failed',
        'reason=exception',
        e,
      );
    }
  }
}

export const ReminderService = new ReminderServiceImpl();
