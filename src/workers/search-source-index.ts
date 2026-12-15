import {
  CACHE_FORMAT,
  cacheRecordTimestamp,
  CATALOG_STORE,
  EPG_STORE,
  PLAYLIST_STORE,
} from '../services/idb-schema';
import { foldSearchText } from '../utils/channel-search';
import { isPackedEpg, unpackEpg } from '../services/epg-cache-codec';
import { normalizeGuideName } from '../services/epg-channel-match';
import { baseName, leadingTagLength } from '../utils/compact-name';
import { writeTitleKeyHashes } from '../utils/title-key';
import { SearchCacheError, type CachedRecord } from './search-cache-reader';
import type { SearchCacheRecord, SearchIndexCandidate } from './tasks';

// Bump whenever the stored layout or the folding it holds changes.
export const SEARCH_INDEX_FORMAT = CACHE_FORMAT.search;

/**
 * The folded search text of one source cache record, in record order and
 * independent of customization or parental selection. Every value lives in
 * one string; `ends[item * fields + field]` is where that value ends.
 */
export interface SourceIndex {
  key: string;
  prefix: string;
  sourceStore: SearchCacheRecord['store'];
  sourceKey: string;
  sourceTimestamp: number;
  format: number;
  length: number;
  fields: number;
  text: string;
  ends: Uint32Array;
  /** EPG only: each channel id's programme count, in record order. */
  runIds?: string[];
  runCounts?: Uint32Array;
  /** EPG only: every guide channel's id, and its name and aliases joined by NAME_SEPARATOR. */
  channelIds?: string[];
  channelNames?: string[];
  /** EPG only: each programme's start and stop, in seconds, and its trimmed category's place in `categoryNames`. */
  starts?: Uint32Array;
  stops?: Uint32Array;
  categories?: Uint32Array;
  categoryNames?: string[];
  /** EPG only: the two hashes of each uncategorized programme's AI genre key, in turn; 0s for the rest. */
  titleKeys?: Uint32Array;
  /** Playlist only: each channel's source group as written, as a place in `groupNames`. */
  groups?: Uint32Array;
  groupNames?: string[];
  /**
   * Playlist only: the channels whose name has a front tag, ascending, and
   * each one's base name, taken from the name as written: the folded name
   * alone can't tell where its tag ends.
   */
  tagged?: Uint32Array;
  taggedBases?: string[];
}

/**
 * Playlist fields past the two folded search fields, which the worker's
 * guide matching reads: the tvg id, the uncustomized name in lower case
 * ('' when that is the folded name), and the playlist ids joined by
 * NAME_SEPARATOR.
 */
export const PLAYLIST_FIELD = { tvgId: 2, lowerName: 3, playlistIds: 4 } as const;
export const NAME_SEPARATOR = '\u0001';

type Fields = Record<string, unknown>;

const FIELDS: Record<SearchCacheRecord['store'], number> = {
  [PLAYLIST_STORE]: 5,
  [EPG_STORE]: 3,
  [CATALOG_STORE]: 1,
};

export function sourceIndexPrefix(store: string, key: string): string {
  return `${store}|${key}|`;
}

export function sourceIndexKey(ref: SearchCacheRecord): string {
  return `${sourceIndexPrefix(ref.store, ref.key)}${String(ref.timestamp)}|v${String(SEARCH_INDEX_FORMAT)}`;
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new SearchCacheError('record_invalid');
  return value;
}

function fieldsOf(item: unknown): Fields {
  if (!item || typeof item !== 'object') throw new SearchCacheError('record_invalid');
  return item as Fields;
}

// A programme time as seconds; one the record lacks reads as 0.
function seconds(value: unknown): number {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : NaN;
  return isFinite(ms) && ms > 0 ? Math.min(0xffffffff, Math.floor(ms / 1000)) : 0;
}

// Each distinct value once, and every item's place among them. Items of a
// list come in runs of one value, as a group's channels do, which take no lookup.
class ValueTable {
  readonly names: string[] = [];
  readonly places: Uint32Array;
  private readonly positions = new Map<string, number>();
  private count = 0;
  private last: string | null = null;
  private lastPosition = 0;

  constructor(length: number) {
    this.places = new Uint32Array(length);
  }

  add(value: string): void {
    if (value !== this.last) {
      let position = this.positions.get(value);
      if (position === undefined) {
        position = this.names.length;
        this.names.push(value);
        this.positions.set(value, position);
      }
      this.last = value;
      this.lastPosition = position;
    }
    this.places[this.count++] = this.lastPosition;
  }
}

function listOf(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new SearchCacheError('record_invalid');
  return value;
}

export function buildSourceIndex(ref: SearchCacheRecord, raw: CachedRecord | null): SourceIndex {
  if (!raw) throw new SearchCacheError('record_missing');
  if (cacheRecordTimestamp(raw) !== ref.timestamp) throw new SearchCacheError('record_changed');
  const stored: unknown = raw.data;
  const data: unknown = isPackedEpg(stored) ? unpackEpg(stored) : stored;
  const values: string[] = [];
  let length = 0;
  let runIds: string[] | undefined;
  let runCounts: number[] | undefined;
  let channelIds: string[] | undefined;
  let channelNames: string[] | undefined;
  let groups: ValueTable | undefined;
  let tagged: number[] | undefined;
  let taggedBases: string[] | undefined;
  let categories: ValueTable | undefined;
  let starts: Uint32Array | undefined;
  let stops: Uint32Array | undefined;
  let titleKeys: Uint32Array | undefined;
  if (ref.store === PLAYLIST_STORE) {
    const channels = listOf(data && (data as Fields).channels);
    groups = new ValueTable(channels.length);
    tagged = [];
    taggedBases = [];
    for (let at = 0; at < channels.length; at++) {
      const item = channels[at];
      const channel = fieldsOf(item);
      const name = text(channel.sourceName ?? channel.name);
      const group = text(channel.sourceGroup ?? channel.group);
      groups.add(group);
      if (leadingTagLength(name)) {
        tagged.push(at);
        taggedBases.push(baseName(name));
      }
      const folded = foldSearchText(name);
      const lower = normalizeGuideName(name);
      const playlistIds = Array.isArray(channel.playlistIds) ? channel.playlistIds.map(text) : [];
      values.push(
        folded,
        foldSearchText(group),
        typeof channel.id === 'string' ? channel.id : '',
        lower === folded ? '' : lower,
        playlistIds.join(NAME_SEPARATOR),
      );
    }
    length = channels.length;
  } else if (ref.store === EPG_STORE) {
    const programmes = fieldsOf(data && (data as Fields).programmes);
    runIds = [];
    runCounts = [];
    let total = 0;
    for (const id in programmes) {
      if (Object.prototype.hasOwnProperty.call(programmes, id)) total += listOf(programmes[id]).length;
    }
    categories = new ValueTable(total);
    starts = new Uint32Array(total);
    stops = new Uint32Array(total);
    // Two hashes per programme, left 0 for one with a category of its own.
    titleKeys = new Uint32Array(total * 2);
    let at = 0;
    for (const id in programmes) {
      if (!Object.prototype.hasOwnProperty.call(programmes, id)) continue;
      const list = listOf(programmes[id]);
      for (const item of list) {
        const programme = fieldsOf(item);
        const category = text(programme.category);
        const title = text(programme.title);
        if (!category.trim()) writeTitleKeyHashes(title, titleKeys, at * 2);
        values.push(
          foldSearchText(title),
          foldSearchText(category),
          foldSearchText(text(programme.description)),
        );
        categories.add(category.trim());
        starts[at] = seconds(programme.start);
        stops[at] = seconds(programme.stop);
        at++;
      }
      runIds.push(id);
      runCounts.push(list.length);
      length += list.length;
    }
    const guideChannels = fieldsOf((data && (data as Fields).channels) ?? {});
    channelIds = [];
    channelNames = [];
    for (const id in guideChannels) {
      if (!Object.prototype.hasOwnProperty.call(guideChannels, id)) continue;
      const guideChannel = fieldsOf(guideChannels[id]);
      const aliases = Array.isArray(guideChannel.aliases) ? guideChannel.aliases.map(text) : [];
      channelIds.push(id);
      channelNames.push([text(guideChannel.name)].concat(aliases).join(NAME_SEPARATOR));
    }
  } else {
    const items = listOf(data);
    for (const item of items) values.push(foldSearchText(text(fieldsOf(item).name)));
    length = items.length;
  }
  const ends = new Uint32Array(values.length);
  let end = 0;
  for (let i = 0; i < values.length; i++) {
    end += values[i].length;
    ends[i] = end;
  }
  const index: SourceIndex = {
    key: sourceIndexKey(ref),
    prefix: sourceIndexPrefix(ref.store, ref.key),
    sourceStore: ref.store,
    sourceKey: ref.key,
    sourceTimestamp: ref.timestamp,
    format: SEARCH_INDEX_FORMAT,
    length,
    fields: FIELDS[ref.store],
    text: values.join(''),
    ends,
  };
  if (runIds && runCounts && channelIds && channelNames && categories && starts && stops && titleKeys) {
    index.runIds = runIds;
    index.runCounts = new Uint32Array(runCounts);
    index.channelIds = channelIds;
    index.channelNames = channelNames;
    index.starts = starts;
    index.stops = stops;
    index.categories = categories.places;
    index.categoryNames = categories.names;
    index.titleKeys = titleKeys;
  }
  if (groups && tagged && taggedBases) {
    index.groups = groups.places;
    index.groupNames = groups.names;
    index.tagged = new Uint32Array(tagged);
    index.taggedBases = taggedBases;
  }
  return index;
}

// A stored index for another record version, format, or of a broken shape
// is treated as absent, so the caller rebuilds it from the source record.
export function parseSourceIndex(ref: SearchCacheRecord, raw: CachedRecord | null): SourceIndex | null {
  if (!raw) return null;
  const index = raw as unknown as SourceIndex;
  const fields = FIELDS[ref.store];
  if (index.key !== sourceIndexKey(ref)
      || index.format !== SEARCH_INDEX_FORMAT
      || index.sourceStore !== ref.store
      || index.sourceKey !== ref.key
      || index.sourceTimestamp !== ref.timestamp
      || index.fields !== fields
      || typeof index.text !== 'string'
      || typeof index.length !== 'number'
      || !(index.ends instanceof Uint32Array)
      || index.ends.length !== index.length * fields
      || (index.ends.length ? index.ends[index.ends.length - 1] : 0) !== index.text.length) {
    return null;
  }
  if (ref.store === EPG_STORE) {
    const { runIds, runCounts, channelIds, channelNames, starts, stops, categories, categoryNames, titleKeys } = index;
    if (!Array.isArray(runIds) || !(runCounts instanceof Uint32Array)
        || runIds.length !== runCounts.length
        || !Array.isArray(channelIds) || !Array.isArray(channelNames)
        || channelIds.length !== channelNames.length
        || !(starts instanceof Uint32Array) || starts.length !== index.length
        || !(stops instanceof Uint32Array) || stops.length !== index.length
        || !(categories instanceof Uint32Array) || categories.length !== index.length
        || !(titleKeys instanceof Uint32Array) || titleKeys.length !== index.length * 2
        || !Array.isArray(categoryNames)) {
      return null;
    }
    let total = 0;
    for (let i = 0; i < runCounts.length; i++) total += runCounts[i];
    if (total !== index.length) return null;
  }
  if (ref.store === PLAYLIST_STORE) {
    const { groups, groupNames, tagged, taggedBases } = index;
    if (!(groups instanceof Uint32Array) || groups.length !== index.length || !Array.isArray(groupNames)
        || !(tagged instanceof Uint32Array) || !Array.isArray(taggedBases) || tagged.length !== taggedBases.length) {
      return null;
    }
  }
  return {
    key: index.key,
    prefix: sourceIndexPrefix(ref.store, ref.key),
    sourceStore: ref.store,
    sourceKey: ref.key,
    sourceTimestamp: ref.timestamp,
    format: SEARCH_INDEX_FORMAT,
    length: index.length,
    fields,
    text: index.text,
    ends: index.ends,
    ...(ref.store === EPG_STORE ? {
      runIds: index.runIds,
      runCounts: index.runCounts,
      channelIds: index.channelIds,
      channelNames: index.channelNames,
      starts: index.starts,
      stops: index.stops,
      categories: index.categories,
      categoryNames: index.categoryNames,
      titleKeys: index.titleKeys,
    } : {}),
    ...(ref.store === PLAYLIST_STORE ? {
      groups: index.groups,
      groupNames: index.groupNames,
      tagged: index.tagged,
      taggedBases: index.taggedBases,
    } : {}),
  };
}

export function sourceIndexValue(index: SourceIndex, item: number, field: number): string {
  const position = item * index.fields + field;
  return index.text.slice(position ? index.ends[position - 1] : 0, index.ends[position]);
}

export function sourceIndexRecord(index: SourceIndex): CachedRecord {
  const record: CachedRecord = {
    key: index.key,
    sourceStore: index.sourceStore,
    sourceKey: index.sourceKey,
    sourceTimestamp: index.sourceTimestamp,
    format: index.format,
    length: index.length,
    fields: index.fields,
    text: index.text,
    ends: index.ends,
  };
  if (index.runIds && index.runCounts) {
    record.runIds = index.runIds;
    record.runCounts = index.runCounts;
    record.channelIds = index.channelIds;
    record.channelNames = index.channelNames;
    record.starts = index.starts;
    record.stops = index.stops;
    record.categories = index.categories;
    record.categoryNames = index.categoryNames;
    record.titleKeys = index.titleKeys;
  }
  if (index.groups) {
    record.groups = index.groups;
    record.groupNames = index.groupNames;
    record.tagged = index.tagged;
    record.taggedBases = index.taggedBases;
  }
  return record;
}

export function sourceIndexCandidate(index: SourceIndex): SearchIndexCandidate {
  let bytes = 256 + index.text.length * 2 + index.ends.byteLength;
  if (index.runIds && index.runCounts) {
    for (const id of index.runIds) bytes += id.length * 2 + 8;
    bytes += index.runCounts.byteLength;
  }
  for (const value of index.channelIds ?? []) bytes += value.length * 2 + 8;
  for (const value of index.channelNames ?? []) bytes += value.length * 2 + 8;
  for (const value of (index.categoryNames ?? []).concat(index.groupNames ?? [], index.taggedBases ?? [])) {
    bytes += value.length * 2 + 8;
  }
  for (const view of [index.starts, index.stops, index.categories, index.titleKeys, index.groups, index.tagged]) {
    if (view) bytes += view.byteLength;
  }
  return { key: index.key, prefix: index.prefix, bytes };
}

/** A playlist entry's base name when its name has a front tag; null for one without. */
export function taggedBaseName(index: SourceIndex, item: number): string | null {
  const tagged = index.tagged;
  if (!tagged || !index.taggedBases) return null;
  let low = 0;
  let high = tagged.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const at = tagged[middle];
    if (at === item) return index.taggedBases[middle];
    if (at < item) low = middle + 1;
    else high = middle - 1;
  }
  return null;
}
