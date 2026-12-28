import { compressText, expandText } from '../utils/text-block';
import {
  CACHE_FORMAT,
  cacheRecordTimestamp,
  CATALOG_STORE,
  EPG_STORE,
  PLAYLIST_STORE,
} from '../services/idb-schema';
import { foldSearchText } from '../utils/channel-search';
import { isPackedEpg, pagedCount, readProgrammeBlock, unpackEpg, type PackedEpg } from '../services/epg-cache-codec';
import { normalizeGuideName } from '../services/epg-channel-match';
import { baseName, leadingTagLength } from '../utils/compact-name';
import { writeTitleKeyHashes } from '../utils/title-key';
import { SearchCacheError, type CachedRecord } from './search-cache-reader';
import type { SearchCacheRecord, SearchIndexCandidate, SearchPostedGuide, SearchCachedProgrammes } from './tasks';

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
  pages?: { blocks: string[]; ends: number[] };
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
  /** Single source shared by every channel, instead of repeated playlistIds text. */
  commonPlaylistId?: string;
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
  private buffer: Uint32Array;
  private readonly positions = new Map<string, number>();
  private count = 0;
  private last: string | null = null;
  private lastPosition = 0;

  constructor(capacity: number) {
    this.buffer = new Uint32Array(capacity);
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
    if (this.count === this.buffer.length) this.buffer = grown(this.buffer, this.count + 1);
    this.buffer[this.count++] = this.lastPosition;
  }

  places(): Uint32Array {
    return trimmed(this.buffer, this.count);
  }
}

function grown(view: Uint32Array, needed: number): Uint32Array {
  const next = new Uint32Array(Math.max(needed, Math.ceil(view.length * 1.5), 64));
  next.set(view);
  return next;
}

function trimmed(view: Uint32Array, length: number): Uint32Array {
  return view.length === length ? view : view.slice(0, length);
}

// Folded values join a bounded run at a time, so the build never holds
// every value as a string of its own.
export const SOURCE_TEXT_BATCH = 2048;

class ColumnText {
  private readonly chunks: string[] = [];
  private pending: string[] = [];
  private ends: Uint32Array;
  private count = 0;
  private end = 0;

  readonly pages?: SourceIndex['pages'];

  constructor(capacity: number, paged = false) {
    if (paged) this.pages = { blocks: [], ends: [] };
    this.ends = new Uint32Array(capacity);
  }

  reserve(capacity: number): void {
    if (this.ends.length < capacity) this.ends = grown(this.ends, capacity);
  }

  push(value: string): void {
    if (this.count === this.ends.length) this.ends = grown(this.ends, this.count + 1);
    this.end += value.length;
    this.ends[this.count++] = this.end;
    this.pending.push(value);
    if (this.pages) {
      const start = this.pages.ends[this.pages.ends.length - 1] ?? 0;
      if (this.end - start >= 65536 || this.pending.length >= SOURCE_TEXT_BATCH) this.flushPage();
    } else if (this.pending.length === SOURCE_TEXT_BATCH) {
      this.chunks.push(this.pending.join(''));
      this.pending = [];
    }
  }

  private flushPage(): void {
    this.pages!.blocks.push(compressText(this.pending.join('')));
    this.pages!.ends.push(this.end);
    this.pending = [];
  }

  finish(): { text: string; ends: Uint32Array } {
    if (this.pages && this.pending.length) this.flushPage();
    if (this.pending.length) this.chunks.push(this.pending.join(''));
    this.pending = [];
    return { text: this.chunks.join(''), ends: trimmed(this.ends, this.count) };
  }
}

// This index lives for one session. Only its folded fields are needed.
export class PostedGuideBuilder {
  private readonly out: ColumnText;
  count = 0;

  constructor(private readonly guide: SearchPostedGuide, total: number) {
    this.out = new ColumnText(total * 3, true);
  }

  append(documents: string[][]): void {
    for (const fields of documents) {
      for (const field of fields) this.out.push(foldSearchText(field));
      this.count++;
    }
  }

  finish(): { index: SourceIndex; runs: SearchCachedProgrammes } {
    const { counts, channels, schedules } = this.guide;
    const ids = Array.from(counts, (_, i) => String(i));
    const index: SourceIndex = {
      key: '', prefix: '', sourceStore: EPG_STORE, sourceKey: '', sourceTimestamp: 0,
      format: SEARCH_INDEX_FORMAT, length: this.count, fields: 3, runIds: ids, runCounts: counts,
      ...this.out.finish(), pages: this.out.pages,
    };
    const runs: SearchCachedProgrammes = {
      records: [], runRecords: new Uint32Array(channels.length), runChannels: channels,
      runIds: Array.from(schedules, i => ids[i]), runCounts: Uint32Array.from(schedules, i => counts[i]),
      samples: { indices: [], documents: [] },
    };
    return { index, runs };
  }
}

function listOf(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new SearchCacheError('record_invalid');
  return value;
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

interface GuideColumns {
  length: number;
  runIds: string[];
  runCounts: Uint32Array;
  channelIds: string[];
  channelNames: string[];
  starts: Uint32Array;
  stops: Uint32Array;
  categories: Uint32Array;
  categoryNames: string[];
  titleKeys: Uint32Array;
}

// The columns of one programme, in the order the unpacked guide's build reads them.
class ProgrammeColumns {
  readonly categories: ValueTable;
  starts: Uint32Array;
  stops: Uint32Array;
  // Two hashes per programme, left 0 for one with a category of its own.
  titleKeys: Uint32Array;
  count = 0;

  constructor(capacity: number, private readonly out: ColumnText) {
    this.categories = new ValueTable(capacity);
    this.starts = new Uint32Array(capacity);
    this.stops = new Uint32Array(capacity);
    this.titleKeys = new Uint32Array(capacity * 2);
    out.reserve(capacity * FIELDS[EPG_STORE]);
  }

  add(titleValue: unknown, descriptionValue: unknown, categoryValue: unknown, start: number, stop: number): void {
    const at = this.count;
    if (at === this.starts.length) {
      this.starts = grown(this.starts, at + 1);
      this.stops = grown(this.stops, at + 1);
      this.titleKeys = grown(this.titleKeys, this.starts.length * 2);
    }
    const category = text(categoryValue);
    const title = text(titleValue);
    if (!category.trim()) writeTitleKeyHashes(title, this.titleKeys, at * 2);
    this.out.push(foldSearchText(title));
    this.out.push(foldSearchText(category));
    this.out.push(foldSearchText(text(descriptionValue)));
    this.categories.add(category.trim());
    this.starts[at] = start;
    this.stops[at] = stop;
    this.count++;
  }

  finish(): Pick<GuideColumns, 'starts' | 'stops' | 'categories' | 'categoryNames' | 'titleKeys'> {
    return {
      starts: trimmed(this.starts, this.count),
      stops: trimmed(this.stops, this.count),
      categories: this.categories.places(),
      categoryNames: this.categories.names,
      titleKeys: trimmed(this.titleKeys, this.count * 2),
    };
  }
}

function guideChannelColumns(guideChannels: Fields): Pick<GuideColumns, 'channelIds' | 'channelNames'> {
  const channelIds: string[] = [];
  const channelNames: string[] = [];
  for (const id in guideChannels) {
    if (!hasOwn(guideChannels, id)) continue;
    const guideChannel = fieldsOf(guideChannels[id]);
    const aliases = Array.isArray(guideChannel.aliases) ? guideChannel.aliases.map(text) : [];
    channelIds.push(id);
    channelNames.push([text(guideChannel.name)].concat(aliases).join(NAME_SEPARATOR));
  }
  return { channelIds, channelNames };
}

function guideColumns(data: unknown, out: ColumnText): GuideColumns {
  const programmes = fieldsOf(data && (data as Fields).programmes);
  const runIds: string[] = [];
  const runCounts: number[] = [];
  let total = 0;
  for (const id in programmes) {
    if (hasOwn(programmes, id)) total += listOf(programmes[id]).length;
  }
  const columns = new ProgrammeColumns(total, out);
  for (const id in programmes) {
    if (!hasOwn(programmes, id)) continue;
    const list = listOf(programmes[id]);
    for (const item of list) {
      const programme = fieldsOf(item);
      columns.add(programme.title, programme.description, programme.category,
        seconds(programme.start), seconds(programme.stop));
    }
    runIds.push(id);
    runCounts.push(list.length);
  }
  return {
    length: columns.count,
    runIds,
    runCounts: new Uint32Array(runCounts),
    ...guideChannelColumns(fieldsOf((data && (data as Fields).channels) ?? {})),
    ...columns.finish(),
  };
}

// The layout `packEpg` writes: a channel is [id, name, icon, aliases | null]
// and a programme [start, stop, title, description, category, icon].
const PACKED_CHANNEL_FIELDS = 4;
const PACKED_PROGRAMME_FIELDS = 6;
// About how many programmes a packed block holds; it only sizes the columns.
const MAX_DATE_MS = 8.64e15;

// A packed time as `seconds(new Date(value))` reads it, without the Date.
function packedSeconds(value: unknown): number {
  if (typeof value !== 'number') return seconds(new Date(value as number));
  return value >= 1 && value <= MAX_DATE_MS ? Math.min(0xffffffff, Math.floor(Math.floor(value) / 1000)) : 0;
}

/**
 * The columns `guideColumns(unpackEpg(packed))` gives, read block by block,
 * so the guide is never unpacked into programmes. Null for a guide whose
 * unpacked copy would not keep each run in place: one with a channel twice,
 * an id the unpacked guide orders or drops, or blocks of another shape.
 */
function packedGuideColumns(packed: PackedEpg, out: ColumnText): GuideColumns | null {
  const { meta, channels, programmes, catchupIds } = packed;
  if (!Array.isArray(channels) || !Array.isArray(programmes)
      || (catchupIds != null && !Array.isArray(catchupIds))
      || (meta && typeof meta === 'object' && (hasOwn(meta, 'channels') || hasOwn(meta, 'programmes')))) {
    return null;
  }
  // Slim copies of the guide channels, keyed as the unpacked guide keys them.
  const guideChannels: Fields = Object.create(null);
  for (const block of channels) {
    const values = JSON.parse(block) as unknown[];
    for (let i = 0; i < values.length; i += PACKED_CHANNEL_FIELDS) {
      const aliases = values[i + 3];
      const channel: Fields = { name: values[i + 1] };
      if (aliases) channel.aliases = aliases;
      guideChannels[values[i] as string] = channel;
    }
  }
  const order: Fields = out.pages ? Object.create(null) : {};
  const runIds: string[] = [];
  const runCounts: number[] = [];
  const countHint = pagedCount(packed);
  const capacity = countHint === undefined ? Math.min(8192, programmes.length * 128) : Math.min(countHint, 1_000_000);
  const columns = new ProgrammeColumns(capacity, out);
  for (const block of programmes) {
    const values = readProgrammeBlock(block);
    for (let i = 0; i < values.length; i += 2) {
      const id = String(values[i]);
      const flat = values[i + 1] as ArrayLike<unknown>;
      let count = 0;
      for (let j = 0; j < flat.length; j += PACKED_PROGRAMME_FIELDS) {
        columns.add(flat[j + 2], flat[j + 3], flat[j + 4], packedSeconds(flat[j]), packedSeconds(flat[j + 1]));
        count++;
      }
      if (out.pages && runIds[runIds.length - 1] === id) {
        runCounts[runCounts.length - 1] += count;
        continue;
      }
      order[id] = runIds.length;
      runIds.push(id);
      runCounts.push(count);
    }
  }
  if (countHint !== undefined && countHint !== columns.count) throw new SearchCacheError('record_invalid');
  // Paged runs are addressed by ID. Numeric IDs can sort differently
  // when each page is enumerated independently.
  let at = 0;
  for (const id in order) {
    if (!hasOwn(order, id)) continue;
    if (!out.pages && id !== runIds[at]) return null;
    at++;
  }
  if (at !== runIds.length) return null;
  // Catch-up ids only add to programmes the index skips; this is the shape
  // their decoding takes without fail.
  for (const block of catchupIds ?? []) {
    const values = JSON.parse(block) as unknown;
    if (!Array.isArray(values)) return null;
    for (let i = 0; i < values.length; i += 2) {
      const ids = values[i + 1] as unknown;
      if (!Array.isArray(ids)) return null;
      for (let k = 0; k < ids.length; k += 2) {
        if (typeof ids[k] !== 'number') return null;
      }
    }
  }
  return {
    length: columns.count,
    runIds,
    runCounts: new Uint32Array(runCounts),
    ...guideChannelColumns(guideChannels),
    ...columns.finish(),
  };
}

// A packed guide the blocks can't index in place, or that fails its build,
// is indexed as before, from its unpacked copy, so the outcome is the same.
function epgColumns(stored: unknown): { columns: GuideColumns; out: ColumnText } {
  if (isPackedEpg(stored)) {
    const out = new ColumnText(0, stored.programmes?.[0]?.[0] === 'z');
    let columns: GuideColumns | null = null;
    try {
      columns = packedGuideColumns(stored, out);
    } catch (error) {
      if (!(error instanceof SearchCacheError || error instanceof SyntaxError || error instanceof TypeError)) throw error;
    }
    if (columns) return { columns, out };
    if (out.pages || stored.programmeCount !== undefined) throw new SearchCacheError('record_invalid');
  }
  const out = new ColumnText(0);
  return { columns: guideColumns(isPackedEpg(stored) ? unpackEpg(stored) : stored, out), out };
}

export function buildSourceIndex(ref: SearchCacheRecord, raw: CachedRecord | null): SourceIndex {
  if (!raw) throw new SearchCacheError('record_missing');
  if (cacheRecordTimestamp(raw) !== ref.timestamp) throw new SearchCacheError('record_changed');
  const stored: unknown = raw.data;
  let out: ColumnText;
  let length: number;
  let guide: GuideColumns | undefined;
  let groups: ValueTable | undefined;
  let tagged: number[] | undefined;
  let taggedBases: string[] | undefined;
  let commonPlaylistId: string | undefined;
  if (ref.store === EPG_STORE) {
    const built = epgColumns(stored);
    guide = built.columns;
    out = built.out;
    length = guide.length;
  } else {
    const data: unknown = isPackedEpg(stored) ? unpackEpg(stored) : stored;
    if (ref.store === PLAYLIST_STORE) {
      const channels = listOf(data && (data as Fields).channels);
      out = new ColumnText(channels.length * FIELDS[PLAYLIST_STORE]);
      groups = new ValueTable(channels.length);
      tagged = [];
      taggedBases = [];
      const first = channels.length ? fieldsOf(channels[0]).playlistIds : null;
      if (Array.isArray(first) && first.length === 1 && typeof first[0] === 'string'
        && channels.every(item => {
          const ids = fieldsOf(item).playlistIds;
          return Array.isArray(ids) && ids.length === 1 && ids[0] === first[0];
        })) commonPlaylistId = first[0];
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
        out.push(folded);
        out.push(foldSearchText(group));
        out.push(typeof channel.id === 'string' ? channel.id : '');
        out.push(lower === folded ? '' : lower);
        out.push(commonPlaylistId === undefined && Array.isArray(channel.playlistIds)
          ? channel.playlistIds.map(text).join(NAME_SEPARATOR) : '');
      }
      length = channels.length;
    } else {
      const items = listOf(data);
      out = new ColumnText(items.length);
      for (const item of items) out.push(foldSearchText(text(fieldsOf(item).name)));
      length = items.length;
    }
  }
  const { text: joined, ends } = out.finish();
  const index: SourceIndex = {
    key: sourceIndexKey(ref),
    prefix: sourceIndexPrefix(ref.store, ref.key),
    sourceStore: ref.store,
    sourceKey: ref.key,
    sourceTimestamp: ref.timestamp,
    format: SEARCH_INDEX_FORMAT,
    length,
    fields: FIELDS[ref.store],
    text: joined,
    ...(out.pages ? { pages: out.pages } : {}),
    ends,
  };
  if (guide) {
    index.runIds = guide.runIds.length === guide.channelIds.length
      && guide.runIds.every((id, i) => id === guide.channelIds[i]) ? guide.channelIds : guide.runIds;
    index.runCounts = guide.runCounts;
    index.channelIds = guide.channelIds;
    index.channelNames = guide.channelNames;
    index.starts = guide.starts;
    index.stops = guide.stops;
    index.categories = guide.categories;
    index.categoryNames = guide.categoryNames;
    index.titleKeys = guide.titleKeys;
  }
  if (groups && tagged && taggedBases) {
    if (commonPlaylistId !== undefined) index.commonPlaylistId = commonPlaylistId;
    index.groups = groups.places();
    index.groupNames = groups.names;
    index.tagged = new Uint32Array(tagged);
    index.taggedBases = taggedBases;
  }
  return index;
}

// Store short field lengths in one or two bytes. Queries still use absolute
// offsets for constant-time slices after a cache hit.
function storedWidth(ends: Uint32Array): number {
  if (ends.length < SOURCE_TEXT_BATCH) return 4;
  let width = 1;
  let last = 0;
  for (const end of ends) {
    if (end - last > 0xffff) return 4;
    if (end - last > 0xff) width = 2;
    last = end;
  }
  return width;
}

function storeOffsets(ends: Uint32Array): Uint8Array | Uint16Array | Uint32Array {
  const width = storedWidth(ends);
  if (width === 4) return ends;
  const lengths = width === 1 ? new Uint8Array(ends.length) : new Uint16Array(ends.length);
  let last = 0;
  for (let i = 0; i < ends.length; i++) {
    lengths[i] = ends[i] - last;
    last = ends[i];
  }
  return lengths;
}

function readOffsets(raw: unknown, count: number, size: number): Uint32Array | null {
  if (!(raw instanceof Uint32Array || raw instanceof Uint16Array || raw instanceof Uint8Array)
    || raw.length !== count) return null;
  if (raw instanceof Uint32Array) return (count ? raw[count - 1] : 0) === size ? raw : null;
  const ends = new Uint32Array(count);
  let end = 0;
  for (let i = 0; i < count; i++) {
    end += raw[i];
    ends[i] = end;
  }
  return end === size ? ends : null;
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
      || !Number.isSafeInteger(index.length) || index.length < 0) {
    return null;
  }
  let size = index.text.length;
  if (index.pages) {
    const { blocks, ends } = index.pages;
    if (ref.store !== EPG_STORE || size || !Array.isArray(blocks) || !Array.isArray(ends)
      || blocks.length !== ends.length) return null;
    for (let i = 0; i < blocks.length; i++) {
      if (typeof blocks[i] !== 'string' || !Number.isSafeInteger(ends[i]) || ends[i] < size) return null;
      size = ends[i];
    }
  }
  const ends = readOffsets(raw.ends, index.length * fields, size);
  if (!ends) return null;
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
    if ((index.commonPlaylistId !== undefined && typeof index.commonPlaylistId !== 'string')
        || !(groups instanceof Uint32Array) || groups.length !== index.length || !Array.isArray(groupNames)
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
    ...(index.pages ? { pages: index.pages } : {}),
    ends,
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
      commonPlaylistId: index.commonPlaylistId,
      groups: index.groups,
      groupNames: index.groupNames,
      tagged: index.tagged,
      taggedBases: index.taggedBases,
    } : {}),
  };
}

// Keep one decoded page per active guide. Slices can span page boundaries.
const recent = new WeakMap<SourceIndex, { page: number; text: string }>();

export function sourceText(index: SourceIndex, start: number, end: number): string {
  if (!index.pages) return index.text.slice(start, end);
  if (start >= end) return '';
  const { ends, blocks } = index.pages;
  let lo = 0;
  let hi = ends.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ends[mid] <= start) lo = mid + 1;
    else hi = mid;
  }
  let result = '';
  while (start < end) {
    const base = lo ? ends[lo - 1] : 0;
    let cached = recent.get(index);
    if (cached?.page !== lo) {
      cached = { page: lo, text: expandText(blocks[lo]) };
      recent.set(index, cached);
    }
    result += cached.text.slice(start - base, end - base);
    start = ends[lo++];
  }
  return result;
}

export function sourceIndexValue(index: SourceIndex, item: number, field: number): string {
  if (field === PLAYLIST_FIELD.playlistIds && index.commonPlaylistId !== undefined) return index.commonPlaylistId;
  const position = item * index.fields + field;
  return sourceText(index, position ? index.ends[position - 1] : 0, index.ends[position]);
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
    ...(index.pages ? { pages: index.pages } : {}),
    ends: storeOffsets(index.ends),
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
    if (index.commonPlaylistId !== undefined) record.commonPlaylistId = index.commonPlaylistId;
    record.groups = index.groups;
    record.groupNames = index.groupNames;
    record.tagged = index.tagged;
    record.taggedBases = index.taggedBases;
  }
  return record;
}

export function sourceIndexCandidate(index: SourceIndex): SearchIndexCandidate {
  let bytes = 256 + index.text.length * 2 + index.ends.length * storedWidth(index.ends);
  for (const block of index.pages?.blocks ?? []) bytes += block.length * 2 + 16;
  if (index.commonPlaylistId !== undefined) bytes += index.commonPlaylistId.length * 2;
  if (index.runIds && index.runCounts) {
    for (const id of index.runIds) bytes += id.length * 2 + 8;
    bytes += index.runCounts.byteLength;
  }
  if (index.channelIds !== index.runIds) {
    for (const value of index.channelIds ?? []) bytes += value.length * 2 + 8;
  }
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
