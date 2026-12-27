import type { Channel, ChannelCustomization, ChannelOverride, GroupOverride } from '../types';
import { alternateChannelKeys, channelKey } from '../utils/channel';
import { createLogger } from '../utils/logger';
import { CONFIG } from '../config';
import { StorageService } from './storage-service';

const log = createLogger('ChannelCustom');

function emptyRecord(): ChannelCustomization {
  return {
    version: CONFIG.CHANNEL_CUSTOMIZATION_VERSION,
    overrides: {},
    order: [],
    groupOrder: [],
    groupOverrides: {},
    customGroups: [],
  };
}

/**
 * Local channel customization: reorder, hide, rename, regroup, and correct EPG
 * matching or timing without touching the source playlists.
 *
 * Everything is keyed by `channelKey(ch)` (per stream) and by a
 * group key (the source group name, or a user-created one), so a provider
 * reordering or renaming channels never re-points a customization.
 */
class ChannelCustomizationServiceImpl {
  private data: ChannelCustomization | null = null;
  private readonly inherited = new Map<string, readonly string[]>();
  private batchDepth = 0;
  private batchDirty = false;
  // The record's tidyDismissed as a set, built on the first lookup.
  private dismissed: Set<string> | null = null;
  // Moves and removals replace the order array, so each snapshot can share one rank index.
  private readonly groupRanks = new WeakMap<string[], Map<string, number>>();

  private get record(): ChannelCustomization {
    if (!this.data) this.data = StorageService.getChannelCustomization() ?? emptyRecord();
    return this.data;
  }

  private persist(): void {
    if (this.batchDepth > 0) {
      this.batchDirty = true;
      return;
    }
    if (this.data) StorageService.setChannelCustomization(this.data);
  }

  /** Runs many changes and saves them once: each save rewrites the whole record. */
  batch(fn: () => void): void {
    this.batchDepth++;
    try {
      fn();
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0 && this.batchDirty) {
        this.batchDirty = false;
        this.persist();
      }
    }
  }

  /** Drop the memoized record so the next read comes from storage. */
  reload(): void {
    this.inherited.clear();
    this.data = null;
    this.dismissed = null;
  }

  /** False when nothing has been customized — the untouched-install fast path. */
  get customized(): boolean {
    const d = this.record;
    return d.order.length > 0
      || d.groupOrder.length > 0
      || d.customGroups.length > 0
      || Object.keys(d.overrides).length > 0
      || Object.keys(d.groupOverrides).length > 0;
  }

  reset(): void {
    this.data = emptyRecord();
    this.dismissed = null;
    StorageService.clearChannelCustomization();
    log.info('Customization reset');
  }

  // --- Per-channel state

  overrideFor(key: string): ChannelOverride | null {
    const overrides = this.record.overrides;
    const others = this.inherited.get(key);
    if (!others) return overrides[key] ?? null;
    let result = overrides[key];
    for (const other of others) {
      if (overrides[other]) result = { ...overrides[other], ...result };
    }
    return result ?? null;
  }

  /** Every saved guide mapping as [channel key, guide channel key]. */
  epgMappings(): Array<[string, string]> {
    const mappings: Array<[string, string]> = [];
    for (const key in this.record.overrides) {
      const id = this.record.overrides[key].epgChannelId;
      if (id) mappings.push([key, id]);
    }
    return mappings;
  }

  /** Each channel key's own guide shift, in minutes, where it has one. */
  epgOffsets(): Array<[string, number]> {
    const offsets: Array<[string, number]> = [];
    for (const key in this.record.overrides) {
      const minutes = this.record.overrides[key].epgOffsetDeltaMinutes;
      if (minutes) offsets.push([key, minutes]);
    }
    return offsets;
  }

  epgChannelIds(): string[] {
    const ids: string[] = [];
    for (const key in this.record.overrides) {
      const id = this.record.overrides[key].epgChannelId;
      if (id) ids.push(id);
    }
    return ids;
  }

  /**
   * The same, restricted to the given channel keys. Mappings stay sparse, so
   * this still walks the overrides rather than the channel list.
   */
  epgChannelIdsFor(keys: ReadonlySet<string>): string[] {
    const ids: string[] = [];
    for (const key in this.record.overrides) {
      const id = this.record.overrides[key].epgChannelId;
      if (id && keys.has(key)) ids.push(id);
    }
    return ids;
  }

  /** The keys of the channels hidden one by one; they stay few. */
  hiddenChannelKeys(): string[] {
    return Object.keys(this.record.overrides).filter(key => this.record.overrides[key].hidden === true);
  }

  /** The keys of the groups hidden as a whole. */
  hiddenGroupKeys(): string[] {
    return Object.keys(this.record.groupOverrides).filter(key => this.record.groupOverrides[key].hidden === true);
  }

  isHidden(key: string): boolean {
    return this.overrideFor(key)?.hidden === true;
  }

  /** True when the channel is hidden itself or sits in a hidden group. */
  isChannelHidden(ch: Channel): boolean {
    return this.isHidden(channelKey(ch)) || this.isGroupHidden(groupKeyOf(ch));
  }

  setHidden(key: string, hidden: boolean): void {
    this.setField(key, 'hidden', hidden || undefined);
  }

  toggleHidden(key: string): boolean {
    const hidden = !this.isHidden(key);
    this.setHidden(key, hidden);
    return hidden;
  }

  /** An empty name clears the rename and restores the source name. */
  rename(key: string, name: string): void {
    this.setField(key, 'name', name.trim() || undefined);
  }

  /** An empty group key clears the assignment and restores the source group. */
  setGroup(key: string, groupKey: string): void {
    const trimmed = groupKey.trim();
    this.setField(key, 'group', trimmed || undefined);
    if (trimmed) this.addCustomGroup(trimmed);
  }

  /** An empty id restores automatic EPG matching. */
  setEpgChannel(key: string, epgChannelId: string): void {
    const trimmed = epgChannelId.trim();
    const previous = this.overrideFor(key)?.epgChannelId ?? '';
    this.setField(key, 'epgChannelId', trimmed || undefined);
    if (trimmed === previous) return;
    log.info(
      trimmed ? 'EPG mapping set' : 'EPG mapping cleared',
      `event=epg.mapping.${trimmed ? 'set' : 'cleared'}`,
    );
  }

  /** A null or zero delta restores the correction configured for the EPG source. */
  setEpgOffsetDelta(key: string, minutes: number | null): void {
    const limit = CONFIG.EPG.OFFSET_MAX_MINUTES * 2;
    this.setField(key, 'epgOffsetDeltaMinutes', minutes && Number.isFinite(minutes)
      ? Math.max(-limit, Math.min(limit, Math.round(minutes))) : undefined);
  }

  /** Clear every customization of one channel. */
  resetChannel(key: string): void {
    const keys = new Set([key, ...(this.inherited.get(key) ?? [])]);
    for (const other of keys) delete this.record.overrides[other];
    this.record.order = this.record.order.filter(k => !keys.has(k));
    this.persist();
  }

  // --- Group state

  isGroupHidden(groupKey: string): boolean {
    return ownEntry(this.record.groupOverrides, groupKey)?.hidden === true;
  }

  groupLabel(groupKey: string): string {
    return ownEntry(this.record.groupOverrides, groupKey)?.name || groupKey;
  }

  toggleGroupHidden(groupKey: string): boolean {
    const hidden = !this.isGroupHidden(groupKey);
    this.mutateGroup(groupKey, (ov) => { ov.hidden = hidden; });
    return hidden;
  }

  renameGroup(groupKey: string, name: string): void {
    const trimmed = name.trim();
    this.mutateGroup(groupKey, (ov) => {
      if (trimmed && trimmed !== groupKey) ov.name = trimmed;
      else delete ov.name;
    });
  }

  get hasCustomOrder(): boolean {
    return this.record.order.length > 0;
  }

  get customGroups(): string[] {
    return this.record.customGroups.slice();
  }

  addCustomGroup(name: string): void {
    const trimmed = name.trim();
    if (!trimmed || this.record.customGroups.includes(trimmed)) return;
    this.record.customGroups.push(trimmed);
    this.persist();
  }

  /** Drops a user-created group no channel is moved into; false when one is. */
  removeCustomGroupIfUnused(name: string): boolean {
    const d = this.record;
    const at = d.customGroups.indexOf(name);
    if (at < 0) return false;
    for (const key in d.overrides) {
      if (d.overrides[key].group === name) return false;
    }
    d.customGroups.splice(at, 1);
    d.groupOrder = d.groupOrder.filter(key => key !== name);
    this.persist();
    return true;
  }

  /** Rank of a group key in the custom order; unlisted groups keep discovery order. */
  groupRank(groupKey: string, discoveryIndex: number): number {
    const order = this.record.groupOrder;
    if (!order.length) return discoveryIndex;
    let ranks = this.groupRanks.get(order);
    if (!ranks) {
      ranks = new Map<string, number>();
      for (let i = 0; i < order.length; i++) {
        if (!ranks.has(order[i])) ranks.set(order[i], i);
      }
      this.groupRanks.set(order, ranks);
    }
    return ranks.get(groupKey) ?? order.length + discoveryIndex;
  }

  // --- Tidy-up suggestions

  tidyDismissed(id: string): boolean {
    return this.dismissedSet().has(id);
  }

  private dismissedSet(): Set<string> {
    return this.dismissed ?? (this.dismissed = new Set(this.record.tidyDismissed ?? []));
  }

  setTidyDismissed(ids: string[], dismissed: boolean): void {
    const changed = new Set(ids);
    const kept = (this.record.tidyDismissed ?? []).filter(id => !changed.has(id));
    if (dismissed) kept.push(...ids);
    // The oldest go first; a playlist rarely keeps that many suggestions.
    const list = kept.slice(Math.max(0, kept.length - CONFIG.CHANNEL_TIDY_DISMISSED_LIMIT));
    if (list.length) this.record.tidyDismissed = list;
    else delete this.record.tidyDismissed;
    this.dismissed = null;
    this.persist();
  }

  // --- Reordering
  //
  // `order` is a snapshot list written on the first move: it holds the effective
  // order at that moment. Anything not listed keeps its relative source order
  // after the customized block, so channels appearing in a later refresh never
  // displace what the user arranged.

  moveChannel(effectiveOrder: string[], key: string, targetKey: string, after: boolean): void {
    this.record.order = reorder(effectiveOrder, key, targetKey, after);
    this.persist();
  }

  moveGroup(effectiveOrder: string[], groupKey: string, targetKey: string, after: boolean): void {
    this.record.groupOrder = reorder(effectiveOrder, groupKey, targetKey, after);
    this.persist();
  }

  // --- Application

  /**
   * Apply the customization to parsed channels, returning the visible list in
   * effective order. Mutates each channel's display fields in place and keeps
   * the source values on `sourceName` / `sourceGroup`, so repeated calls are
   * idempotent and clearing an override restores the source value. When given,
   * `sourceIndices` (at least `channels.length` long) receives each returned
   * channel's index in `channels`. `keepSourceOrder` skips the custom order,
   * for a batch of a list still arriving.
   */
  applyTo(
    channels: Channel[],
    includeHidden = false,
    sourceIndices?: Uint32Array,
    keepSourceOrder = false,
  ): Channel[] {
    const d = this.record;
    const sorted = d.order.length > 0 && !keepSourceOrder;
    if (!keepSourceOrder) this.inherited.clear();
    const rank = new Map<string, number>();
    for (let i = 0; i < d.order.length; i++) rank.set(d.order[i], i);

    // An uncustomized playlist needs no channel keys, no ranks, and no sort;
    // at 200k channels each of those is a visible stall on a TV.
    const keyed = d.order.length > 0 || hasOwnEntries(d.overrides);
    const groupOverrides = hasOwnEntries(d.groupOverrides) ? d.groupOverrides : null;
    if (!keyed && !groupOverrides && channels.every(ch =>
      ch.sourceName === undefined && ch.sourceGroup === undefined && ch.groupKey === undefined)) {
      if (sourceIndices) {
        for (let i = 0; i < channels.length; i++) sourceIndices[i] = i;
      }
      return channels.slice();
    }
    const kept: { ch: Channel; rank: number; index: number }[] = [];
    const visible: Channel[] = [];
    for (let i = 0; i < channels.length; i++) {
      const ch = channels[i];
      const key = keyed ? channelKey(ch) : '';
      let position = sorted ? rank.get(key) : undefined;
      if (keyed) {
        const others = alternateChannelKeys(ch, key);
        if (others.length) {
          this.inherited.set(key, others);
          if (sorted) for (const other of others) position = position ?? rank.get(other);
        }
      }
      const ov = keyed ? this.overrideFor(key) : undefined;

      const srcName = ch.sourceName ?? ch.name;
      const srcGroup = ch.sourceGroup ?? ch.group;
      const gKey = ov?.group ?? srcGroup;
      const gov = groupOverrides ? ownEntry(groupOverrides, gKey) : undefined;
      const label = gov?.name || gKey;

      ch.name = ov?.name || srcName;
      // Deleting an absent property still costs a runtime call per channel.
      if (ch.name !== srcName) ch.sourceName = srcName;
      else if (ch.sourceName !== undefined) delete ch.sourceName;
      ch.group = label;
      if (label !== srcGroup) ch.sourceGroup = srcGroup;
      else if (ch.sourceGroup !== undefined) delete ch.sourceGroup;
      if (label !== gKey) ch.groupKey = gKey;
      else if (ch.groupKey !== undefined) delete ch.groupKey;

      const hidden = ov?.hidden === true || gov?.hidden === true;
      if (hidden && !includeHidden) continue;
      if (!sorted) {
        if (sourceIndices) sourceIndices[visible.length] = i;
        visible.push(ch);
        continue;
      }
      kept.push({ ch, rank: position ?? d.order.length + i, index: i });
    }
    if (!sorted) return visible;

    // Legacy Chromium sort is not stable — the index tiebreak keeps it deterministic.
    kept.sort((a, b) => a.rank - b.rank || a.index - b.index);
    if (!sourceIndices) return kept.map((entry) => entry.ch);
    return kept.map((entry, i) => {
      sourceIndices[i] = entry.index;
      return entry.ch;
    });
  }

  /** Sort group keys into the effective group order. */
  sortGroupKeys(groupKeys: string[]): string[] {
    return groupKeys
      .map((key, index) => ({ key, rank: this.groupRank(key, index), index }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((entry) => entry.key);
  }

  private setField<K extends keyof ChannelOverride>(key: string, field: K, value: ChannelOverride[K]): void {
    if (!key) return;
    const overrides = this.record.overrides;
    const keys = [key, ...(this.inherited.get(key) ?? [])];
    if (value === undefined) {
      for (const other of keys) {
        const ov = overrides[other];
        if (!ov) continue;
        delete ov[field];
        if (isEmpty(ov)) delete overrides[other];
      }
    } else {
      const owner = keys.find(other => overrides[other]?.[field] !== undefined) ?? key;
      (overrides[owner] ??= {})[field] = value;
    }
    this.persist();
  }

  private mutateGroup(groupKey: string, fn: (ov: GroupOverride) => void): void {
    if (!groupKey) return;
    const ov = ownEntry(this.record.groupOverrides, groupKey) ?? {};
    fn(ov);
    if (isEmpty(ov)) delete this.record.groupOverrides[groupKey];
    else this.record.groupOverrides[groupKey] = ov;
    this.persist();
  }
}

// A provider group may be named like an Object.prototype member.
function ownEntry<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function hasOwnEntries(record: object): boolean {
  for (const key in record) {
    if (Object.prototype.hasOwnProperty.call(record, key)) return true;
  }
  return false;
}

function isEmpty(ov: ChannelOverride | GroupOverride): boolean {
  for (const k in ov) {
    const value = (ov as Record<string, unknown>)[k];
    if (value !== undefined && value !== false) return false;
  }
  return true;
}

/** Move `key` next to `targetKey` inside `list`, returning a new snapshot. */
function reorder(list: string[], key: string, targetKey: string, after: boolean): string[] {
  const next = list.filter((k) => k !== key);
  const at = next.indexOf(targetKey);
  if (at < 0) return list.slice();
  next.splice(after ? at + 1 : at, 0, key);
  return next;
}

/** The customization key of a channel's effective group. */
export function groupKeyOf(ch: Channel): string {
  return ch.groupKey ?? ch.group;
}

export const ChannelCustomizationService = new ChannelCustomizationServiceImpl();
