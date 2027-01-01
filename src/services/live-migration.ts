// TODO post v1.22.0: Remove this module, legacy key matching, migration
// storage and alarm handoff once we stop supporting both direct upgrades from
// URL-keyed Xtream releases and pending migrations for accounts not yet loaded.
// Keep stable live key binding and manual M3U URL keys.
import type { UserDataState } from './storage-service';
import { catchupSlot } from '../utils/catchup-progress';
const preferenceFields = ['audioPrefs', 'subtitlePrefs', 'subtitleOffsets', 'aspectRatios', 'qualityPicks'] as const;

export type LiveData = Pick<UserDataState, typeof preferenceFields[number]
  | 'channelCustomization' | 'parentalControl' | 'favorites' | 'reminders'
  | 'catchupProgress' | 'channelResume' | 'recentlyWatchedLive'>;

// Only user records participate. A catalog with no matching saved keys costs no writes.
export function migrateLiveData(data: LiveData, moves: ReadonlyMap<string, string>): LiveData {
  const target = (key: string) => moves.get(key) ?? key;
  const unique = (list: string[]) => Array.from(new Set(list.map(target)));
  const next = { ...data, favorites: unique(data.favorites) };
  const reminders = new Map<string, LiveData['reminders'][number]>();
  for (const item of data.reminders) {
    const channelKey = target(item.channelKey);
    const slot = channelKey + '|' + item.startMs;
    const previous = reminders.get(slot);
    if (!previous || (previous.answered && !item.answered)) reminders.set(slot, { ...item, channelKey });
  }
  next.reminders = Array.from(reminders.values());
  const recent = new Map<string, LiveData['recentlyWatchedLive'][number]>();
  for (const item of data.recentlyWatchedLive) {
    const channelKey = target(item.channelKey);
    const previous = recent.get(channelKey);
    if (!previous || previous.updatedAt < item.updatedAt) recent.set(channelKey, { ...item, channelKey });
  }
  next.recentlyWatchedLive = Array.from(recent.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  next.catchupProgress = {};
  for (const key of Object.keys(data.catchupProgress)) {
    const item = data.catchupProgress[key];
    const moved = { ...item, channelKey: target(item.channelKey) };
    const slot = catchupSlot(next.catchupProgress, moved);
    if (!next.catchupProgress[slot] || next.catchupProgress[slot].updatedAt < item.updatedAt) {
      next.catchupProgress[slot] = moved;
    }
  }
  next.channelResume = { ...data.channelResume };
  const custom = data.channelCustomization;
  if (custom) {
    next.channelCustomization = { ...custom, overrides: { ...custom.overrides }, order: unique(custom.order) };
    if (custom.tidyDismissed) {
      next.channelCustomization.tidyDismissed = Array.from(new Set(custom.tidyDismissed.map(id =>
        id.split('|').map(target).join('|'))));
    }
  }
  const parental = data.parentalControl;
  if (parental) next.parentalControl = { ...parental, itemRules: { ...parental.itemRules } };
  for (const [old, stable] of moves) {
    const rules = next.parentalControl?.itemRules;
    const from = 'live-channel|' + encodeURIComponent(old);
    const to = 'live-channel|' + encodeURIComponent(stable);
    if (rules?.[from]) {
      if (rules[to] !== 'protect') rules[to] = rules[from];
      delete rules[from];
    }
    const overrides = next.channelCustomization?.overrides;
    if (overrides?.[old]) {
      overrides[stable] = { ...overrides[old], ...overrides[stable] };
      delete overrides[old];
    }
    const point = next.channelResume[old];
    if (point && (!next.channelResume[stable] || point.updatedAt > next.channelResume[stable].updatedAt)) {
      next.channelResume[stable] = { ...point, channelKey: stable };
    }
    delete next.channelResume[old];
  }
  for (const name of preferenceFields) {
    const values: Record<string, unknown> = { ...data[name] };
    for (const [old, stable] of moves) {
      if (values[old] === undefined) continue;
      values[stable] ??= values[old];
      delete values[old];
    }
    Object.assign(next, { [name]: values });
  }
  return next;
}
