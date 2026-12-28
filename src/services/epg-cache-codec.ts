import { compressText, expandText } from '../utils/text-block';
import type { EpgChannel, ParsedEpg, Programme } from '../types';
import { PACKED_EPG_FORMAT } from './idb-schema';
import { CompactProgrammesBuilder, compactProgrammesOf } from './epg-programme-store';
import { sameCachedValue } from './cache-equality';

// A cached guide as one structured clone takes seconds to read on a TV, all
// in one task. Packed as JSON text blocks, the read copies strings only and
// the blocks then parse a few at a time between other work.
// Program catch-up ids ride in a sparse `catchupIds` field.

// Small enough that one block decodes well inside a frame on a TV.
const CHANNELS_PER_BLOCK = 500;
const PROGRAMMES_PER_BLOCK = 500;
const MAX_PAGE_CHARS = 128 * 1024;
const PROGRAMME_FIELDS = 6;
const CATCHUP_IDS_PER_BLOCK = 500;
const META_KEYS = ['channelCatalogComplete', 'sourceName', 'tzOffsetMinutes'] as const;

type EpgMeta = Pick<ParsedEpg, typeof META_KEYS[number]>;

export interface PackedEpg {
  format: typeof PACKED_EPG_FORMAT;
  meta: EpgMeta;
  // [id, name, icon, aliases | null, ...]
  channels: string[];
  // [id, [start, stop, title, description, category, icon, ...], ..., optional base seconds]
  programmes: string[];
  programmeCount?: number;
  // [id, [programIndex, catchupId, ...], ...] for the channels with any;
  // absent when no program has one.
  catchupIds?: string[];
}

export function isPackedEpg(value: unknown): value is PackedEpg {
  return !!value && typeof value === 'object'
    && (value as { format?: unknown }).format === PACKED_EPG_FORMAT;
}

// Earlier paged records have no count. Never size typed arrays from an
// unbounded header, and check the decoded count before publication.
export function pagedCount(packed: PackedEpg): number | undefined {
  const count = packed.programmeCount;
  if (count === undefined) return undefined;
  if (!Number.isSafeInteger(count) || count < 0 || count > packed.programmes.length * PROGRAMMES_PER_BLOCK) {
    throw new TypeError('Invalid guide count');
  }
  return count;
}

type PackedEpgPart = 'channels' | 'programmes' | 'catchupIds';

function packEpgMeta(data: ParsedEpg): EpgMeta {
  const meta: EpgMeta = {};
  for (const key of META_KEYS) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      (meta as Record<string, unknown>)[key] = data[key];
    }
  }
  return meta;
}

interface PackedRuns {
  ids: string[];
  run(id: string): { flat: unknown[]; catchupIds: unknown[] | null };
}

// Each channel's programmes as packing flattens them, in packing order.
function packedRuns(data: ParsedEpg): PackedRuns {
  const compact = compactProgrammesOf(data.programmes);
  return compact
    ? { ids: compact.ids(), run: id => compact.packRun(id) }
    : { ids: Object.keys(data.programmes), run: id => packList(data.programmes[id]) };
}

// A final number cannot be a channel run. Only use relative seconds when
// every timestamp in the block is exactly representable in that unit.
function compactTimes(block: unknown[]): void {
  let base: number | undefined;
  for (let i = 1; i < block.length; i += 2) {
    const run = block[i] as unknown[];
    for (let j = 0; j < run.length; j += PROGRAMME_FIELDS) {
      const start = run[j] as number;
      const stop = run[j + 1] as number;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(stop) || start % 1000 || stop % 1000) return;
      if (base === undefined) base = start / 1000;
    }
  }
  if (base === undefined) return;
  for (let i = 1; i < block.length; i += 2) {
    const run = block[i] as unknown[];
    for (let j = 0; j < run.length; j += PROGRAMME_FIELDS) {
      run[j] = (run[j] as number) / 1000 - base;
      run[j + 1] = (run[j + 1] as number) / 1000 - base;
    }
  }
  block.push(base);
}

export function readProgrammeBlock(text: string): unknown[] {
  const block = JSON.parse(text[0] === 'z' ? expandText(text.slice(1)) : text) as unknown[];
  if (block.length % 2 === 0) return block;
  const base = block.pop();
  if (typeof base !== 'number' || !Number.isSafeInteger(base)) throw new TypeError('Invalid guide time base');
  for (let i = 1; i < block.length; i += 2) {
    const run = block[i] as unknown[];
    if (!Array.isArray(run) || run.length % PROGRAMME_FIELDS) throw new TypeError('Invalid guide run');
    for (let j = 0; j < run.length; j += PROGRAMME_FIELDS) {
      for (let k = j; k <= j + 1; k++) {
        const offset = run[k];
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset)
          || Math.abs(base + offset) > 8_640_000_000_000) throw new TypeError('Invalid guide time offset');
        run[k] = (base + offset) * 1000;
      }
    }
  }
  return block;
}

// A logical run can span physical pages. Sparse catch-up ordinals remain
// relative to the logical run, even when a single description fills a page.
function emitPages(
  block: unknown[], rows: number, emit: (part: PackedEpgPart, text: string) => boolean,
): boolean {
  const base = block.length % 2 ? block.pop() : undefined;
  const write = (values: unknown[], count: number): boolean => {
    if (count <= PROGRAMMES_PER_BLOCK) {
      if (base !== undefined) values.push(base);
      const text = JSON.stringify(values);
      if (base !== undefined) values.pop();
      if (count <= 1 || text.length <= MAX_PAGE_CHARS) return emit('programmes', 'z' + compressText(text));
    }
    const half = Math.floor(count / 2);
    let left = half;
    const before: unknown[] = [];
    const after: unknown[] = [];
    for (let i = 0; i < values.length; i += 2) {
      const id = values[i];
      const flat = values[i + 1] as unknown[];
      const length = flat.length / PROGRAMME_FIELDS;
      if (!left) after.push(id, flat);
      else if (length <= left) before.push(id, flat);
      else {
        before.push(id, flat.slice(0, left * PROGRAMME_FIELDS));
        after.push(id, flat.slice(left * PROGRAMME_FIELDS));
      }
      left = Math.max(0, left - length);
    }
    return write(before, half) && write(after, count - half);
  };
  return write(block, rows);
}

// Produces a guide's packed blocks in order, handing each to `emit`, so a
// caller can compare them one at a time instead of holding them all.
class EpgBlockPacker {
  programmeCount = 0;
  private readonly channelIds: string[];
  private readonly runs: PackedRuns;
  private channelIndex = 0;
  private runIndex = 0;
  private block: unknown[] = [];
  private count = 0;
  private idBlock: unknown[] = [];
  private idCount = 0;
  private stage: 'channels' | 'programmes' | 'done' = 'channels';

  constructor(
    private readonly data: ParsedEpg,
    private readonly emit: (part: PackedEpgPart, text: string) => boolean,
    private readonly paged = compactProgrammesOf(data.programmes)?.paged ?? false,
  ) {
    this.channelIds = Object.keys(data.channels);
    this.runs = packedRuns(data);
  }

  /** Packs until done, until `emit` declines a block, or, after a block, until `pause` says to yield. */
  step(pause: () => boolean): 'done' | 'stopped' | 'paused' {
    if (this.stage === 'channels') {
      const { channels } = this.data;
      while (this.channelIndex < this.channelIds.length) {
        const id = this.channelIds[this.channelIndex++];
        const channel = channels[id];
        this.block.push(id, channel.name, channel.icon, channel.aliases ?? null);
        if (++this.count === CHANNELS_PER_BLOCK) {
          if (!this.flush('channels')) return 'stopped';
          if (pause()) return 'paused';
        }
      }
      if (this.count && !this.flush('channels')) return 'stopped';
      this.stage = 'programmes';
    }
    if (this.stage === 'programmes') {
      while (this.runIndex < this.runs.ids.length) {
        const id = this.runs.ids[this.runIndex++];
        const run = this.runs.run(id);
        const flat = run.flat;
        const ids = run.catchupIds;
        this.block.push(id, flat);
        let emitted = false;
        if (ids) {
          this.idBlock.push(id, ids);
          this.idCount += ids.length / 2;
          if (this.idCount >= CATCHUP_IDS_PER_BLOCK) {
            if (!this.emit('catchupIds', JSON.stringify(this.idBlock))) return 'stopped';
            this.idBlock = [];
            this.idCount = 0;
            emitted = true;
          }
        }
        this.programmeCount += flat.length / PROGRAMME_FIELDS;
        this.count += flat.length / PROGRAMME_FIELDS;
        if (this.count >= PROGRAMMES_PER_BLOCK) {
          if (!this.flush('programmes')) return 'stopped';
          emitted = true;
        }
        if (emitted && pause()) return 'paused';
      }
      if (this.block.length && !this.flush('programmes')) return 'stopped';
      if (this.idBlock.length && !this.emit('catchupIds', JSON.stringify(this.idBlock))) return 'stopped';
      this.stage = 'done';
    }
    return 'done';
  }

  private flush(part: 'channels' | 'programmes'): boolean {
    if (part === 'programmes' && this.count > 1) compactTimes(this.block);
    const accepted = part === 'programmes' && this.paged
      ? emitPages(this.block, this.count, this.emit)
      : this.emit(part, JSON.stringify(this.block));
    this.block = [];
    this.count = 0;
    return accepted;
  }
}

/**
 * Whether two guides pack the same, compared in memory channel by channel
 * and stopping at the first difference; `pause` runs whenever a slice runs
 * past `sliceMs`.
 */
export async function sameEpgData(
  a: ParsedEpg,
  b: ParsedEpg,
  pause: () => Promise<void>,
  sliceMs: number,
  now: () => number = () => performance.now(),
): Promise<boolean> {
  if (!sameCachedValue(packEpgMeta(a), packEpgMeta(b))) return false;
  const channelIds = Object.keys(a.channels);
  if (!sameCachedValue(channelIds, Object.keys(b.channels))) return false;
  for (const id of channelIds) {
    const left = a.channels[id];
    const right = b.channels[id];
    if (left.name !== right.name || left.icon !== right.icon
      || !sameCachedValue(left.aliases ?? null, right.aliases ?? null)) return false;
  }
  const left = packedRuns(a);
  const right = packedRuns(b);
  if (!sameCachedValue(left.ids, right.ids)) return false;
  let sliceStart = now();
  for (const id of left.ids) {
    if (now() - sliceStart >= sliceMs) {
      await pause();
      sliceStart = now();
    }
    const { flat, catchupIds } = left.run(id);
    const other = right.run(id);
    const otherFlat = other.flat;
    if (!sameCachedValue(flat, otherFlat) || !sameCachedValue(catchupIds, other.catchupIds)) return false;
  }
  return true;
}

export function packEpg(data: ParsedEpg, paged?: boolean): PackedEpg {
  const selected = paged === false ? undefined : compactProgrammesOf(data.programmes)?.selectedPages();
  if (selected) return { ...packEpg({ ...data, programmes: {} }, false), ...selected };
  const parts: Record<PackedEpgPart, string[]> = { channels: [], programmes: [], catchupIds: [] };
  const packer = new EpgBlockPacker(data, (part, text) => {
    parts[part].push(text);
    return true;
  }, paged);
  packer.step(() => false);
  return {
    format: PACKED_EPG_FORMAT,
    meta: packEpgMeta(data),
    channels: parts.channels,
    programmes: parts.programmes,
    ...(paged ? { programmeCount: packer.programmeCount } : {}),
    ...(parts.catchupIds.length ? { catchupIds: parts.catchupIds } : {}),
  };
}

/**
 * Whether packing `data` would produce exactly `stored`, compared a block at
 * a time, calling `pause` whenever a slice runs past `sliceMs`. `release`
 * empties each compared block of `stored`, so a caller's own read copy
 * shrinks as the comparison runs.
 */
export async function packedEpgMatches(
  data: ParsedEpg,
  stored: PackedEpg,
  pause: () => Promise<void>,
  sliceMs: number,
  now: () => number = () => performance.now(),
  release = false,
): Promise<boolean> {
  if (!sameCachedValue(packEpgMeta(data), stored.meta)) return false;
  if (compactProgrammesOf(data.programmes)?.paged) return sameCachedValue(packEpg(data), stored);
  const seen: Record<PackedEpgPart, number> = { channels: 0, programmes: 0, catchupIds: 0 };
  const lengths = {
    channels: stored.channels.length,
    programmes: stored.programmes.length,
    catchupIds: stored.catchupIds?.length ?? 0,
  };
  const packer = new EpgBlockPacker(data, (part, text) => {
    const blocks = stored[part];
    const index = seen[part]++;
    if (!blocks || blocks[index] !== text) return false;
    if (release) blocks[index] = '';
    return true;
  });
  let sliceStart = now();
  for (;;) {
    const state = packer.step(() => now() - sliceStart >= sliceMs);
    if (state === 'stopped') return false;
    if (state === 'done') break;
    await pause();
    sliceStart = now();
  }
  return seen.channels === lengths.channels
    && seen.programmes === lengths.programmes
    && seen.catchupIds === lengths.catchupIds;
}

function packList(list: Programme[]): { flat: unknown[]; catchupIds: unknown[] | null } {
  const flat: unknown[] = [];
  let ids: unknown[] | null = null;
  for (let index = 0; index < list.length; index++) {
    const programme = list[index];
    flat.push(
      programme.start.getTime(),
      programme.stop.getTime(),
      programme.title,
      programme.description,
      programme.category,
      programme.icon,
    );
    if (programme.catchupId) (ids ??= []).push(index, programme.catchupId);
  }
  return { flat, catchupIds: ids };
}

function decodeChannels(text: string, into: Record<string, EpgChannel>): void {
  const block = JSON.parse(text) as unknown[];
  for (let i = 0; i < block.length; i += 4) {
    const aliases = block[i + 3] as string[] | null;
    const channel: EpgChannel = { name: block[i + 1] as string, icon: block[i + 2] as string };
    if (aliases) channel.aliases = aliases;
    into[block[i] as string] = channel;
  }
}

function decodeProgrammes(text: string, into: Record<string, Programme[]>): void {
  const block = readProgrammeBlock(text);
  for (let i = 0; i < block.length; i += 2) {
    const flat = block[i + 1] as unknown[];
    const id = block[i] as string;
    const list: Programme[] = text[0] === 'z' && Object.prototype.hasOwnProperty.call(into, id) ? into[id] : [];
    for (let j = 0; j < flat.length; j += PROGRAMME_FIELDS) {
      list.push({
        start: new Date(flat[j] as number),
        stop: new Date(flat[j + 1] as number),
        title: flat[j + 2] as string,
        description: flat[j + 3] as string,
        category: flat[j + 4] as string,
        icon: flat[j + 5] as string,
      });
    }
    into[block[i] as string] = list;
  }
}

function decodeCatchupIds(text: string, into: Record<string, Programme[]>): void {
  const block = JSON.parse(text) as unknown[];
  for (let i = 0; i < block.length; i += 2) {
    const list = into[block[i] as string];
    const ids = block[i + 1] as unknown[];
    if (!list) continue;
    for (let k = 0; k < ids.length; k += 2) {
      const programme = list[ids[k] as number];
      if (programme) programme.catchupId = ids[k + 1] as string;
    }
  }
}

// Times and run positions stay searchable. Inflate the other fields only
// for channels a view actually reads. Keep adjacent rows on the same page.
class ProgrammePages {
  private readonly ids: string[] = [];
  private readonly first: number[] = [];
  private readonly blocks: number[] = [];
  private readonly slots: number[] = [];
  private readonly starts: number[] = [];
  private readonly counts: number[] = [];
  private readonly recent = new Map<number, unknown[]>();
  private lastId?: string;
  private length = 0;

  constructor(
    private readonly texts: string[],
    private readonly catchup: string[] = [],
    private readonly bounded = false,
  ) {}

  // Only pages straddling a filter boundary have to be decoded and rewritten.
  select(keep: (id: string) => boolean) {
    const programmes: string[] = [];
    let programmeCount = 0;
    let pos = 0;
    for (let block = 0; block < this.texts.length; block++) {
      const first = pos;
      let kept = 0;
      let rows = 0;
      while (this.blocks[pos] === block) {
        if (keep(this.ids[pos])) {
          kept++;
          rows += this.counts[pos];
        }
        pos++;
      }
      if (!kept) continue;
      programmeCount += rows;
      if (kept === pos - first && rows <= PROGRAMMES_PER_BLOCK
        && (this.bounded || expandText(this.texts[block].slice(1)).length <= MAX_PAGE_CHARS)) {
        programmes.push(this.texts[block]);
        continue;
      }
      const values = readProgrammeBlock(this.texts[block]);
      const selected: unknown[] = [];
      for (let i = first; i < pos; i++) {
        if (keep(this.ids[i])) selected.push(this.ids[i], values[this.slots[i]]);
      }
      if (rows > 1) compactTimes(selected);
      emitPages(selected, rows, (_part, text) => {
        programmes.push(text);
        return true;
      });
    }
    const catchupIds: string[] = [];
    for (const text of this.catchup) {
      const ids = JSON.parse(text) as unknown[];
      const selected: unknown[] = [];
      for (let i = 0; i < ids.length; i += 2) {
        if (keep(ids[i] as string)) selected.push(ids[i], ids[i + 1]);
      }
      if (selected.length) catchupIds.push(selected.length === ids.length ? text : JSON.stringify(selected));
    }
    return { programmes, programmeCount, ...(catchupIds.length ? { catchupIds } : {}) };
  }

  add(id: string, block: number, slot: number, count: number): void {
    if (id !== this.lastId) {
      this.first.push(this.blocks.length);
      this.lastId = id;
      this.length = 0;
    }
    this.ids.push(id);
    this.starts.push(this.length);
    this.length += count;
    this.counts.push(count);
    this.blocks.push(block);
    this.slots.push(slot);
  }

  read(run: number, offset: number): { flat: unknown[]; start: number } {
    let at = this.first[run];
    let end = this.first[run + 1] ?? this.blocks.length;
    while (at + 1 < end) {
      const mid = (at + end) >>> 1;
      if (this.starts[mid] <= offset) at = mid;
      else end = mid;
    }
    const block = this.blocks[at];
    let values = this.recent.get(block);
    if (!values) {
      values = readProgrammeBlock(this.texts[block]);
      if (this.recent.size >= 4) this.recent.delete(this.recent.keys().next().value!);
      this.recent.set(block, values);
    }
    return { flat: values[this.slots[at]] as unknown[], start: this.starts[at] };
  }
}

function decodeCompactProgrammes(text: string, into: CompactProgrammesBuilder, index: number, pages?: ProgrammePages): void {
  const block = readProgrammeBlock(text);
  for (let i = 0; i < block.length; i += 2) {
    pages?.add(block[i] as string, index, i + 1, (block[i + 1] as unknown[]).length / PROGRAMME_FIELDS);
    into.addRun(block[i] as string, block[i + 1] as unknown[]);
  }
}

function decodeCompactCatchupIds(text: string, into: CompactProgrammesBuilder): void {
  const block = JSON.parse(text) as unknown[];
  for (let i = 0; i < block.length; i += 2) into.setCatchupIds(block[i] as string, block[i + 1] as unknown[]);
}

function decodeTasks(packed: PackedEpg, data: ParsedEpg): Array<() => void> {
  return [
    ...packed.channels.map(text => () => decodeChannels(text, data.channels)),
    ...packed.programmes.map(text => () => decodeProgrammes(text, data.programmes)),
    ...(packed.catchupIds ?? []).map(text => () => decodeCatchupIds(text, data.programmes)),
  ];
}

function emptyGuide(packed: PackedEpg): ParsedEpg {
  return { channels: Object.create(null), programmes: Object.create(null), ...packed.meta };
}

/** Decodes into plain Programme objects, for a one-off walk such as a
 *  worker's Search index build. */
export function unpackEpg(packed: PackedEpg): ParsedEpg {
  const data = emptyGuide(packed);
  for (const task of decodeTasks(packed, data)) task();
  return data;
}

/**
 * Decodes block by block, calling `pause` whenever a slice runs past
 * `sliceMs`, into a compact guide: its programmes stay in columns, and a
 * channel's list is built only when read. See `epg-programme-store`.
 */
export async function unpackEpgSliced(
  packed: PackedEpg,
  pause: () => Promise<void>,
  sliceMs: number,
  now: () => number = () => performance.now(),
  programmeCount?: number,
): Promise<ParsedEpg> {
  const data = emptyGuide(packed);
  const expected = pagedCount(packed);
  const pages = packed.programmes[0]?.[0] === 'z'
    ? new ProgrammePages(packed.programmes, packed.catchupIds, expected !== undefined || programmeCount !== undefined)
    : undefined;
  const builder = new CompactProgrammesBuilder(expected ?? programmeCount, pages);
  const tasks: Array<() => void> = [
    ...packed.channels.map(text => () => decodeChannels(text, data.channels)),
    ...packed.programmes.map((text, i) => () => decodeCompactProgrammes(text, builder, i, pages)),
    ...(packed.catchupIds ?? []).map(text => () => decodeCompactCatchupIds(text, builder)),
  ];
  let sliceStart = now();
  for (const task of tasks) {
    if (now() - sliceStart >= sliceMs) {
      await pause();
      sliceStart = now();
    }
    task();
  }
  data.programmes = builder.finish(expected).record;
  return data;
}

export interface EpgFilterLists {
  ids: string[];
  names: string[];
  key?: string;
  /** The subset whose catch-up URL needs program catch-up ids: the guide
   *  kept ids for these channels only. Absent means none. */
  catchupIds?: string[];
  catchupNames?: string[];
}

// A filter holds a name per playlist channel, hundreds of thousands of short
// strings that made reading the guide's record one long task. One string
// reads fast, and a launch that trusts the cache by its key never parses it.
export interface PackedEpgFilter {
  lists: string;
  key?: string;
  catchupIds?: string[];
  catchupNames?: string[];
}

export function packEpgFilter(filter: EpgFilterLists): PackedEpgFilter {
  return {
    lists: JSON.stringify([filter.ids, filter.names]),
    ...(filter.key !== undefined ? { key: filter.key } : {}),
    ...(filter.catchupIds?.length ? { catchupIds: filter.catchupIds } : {}),
    ...(filter.catchupNames?.length ? { catchupNames: filter.catchupNames } : {}),
  };
}

export function isPackedEpgRecord(record: Record<string, unknown>): record is Record<string, unknown> & {
  data: PackedEpg;
  filter?: PackedEpgFilter | null;
} {
  const filter = record.filter;
  return isPackedEpg(record.data) && (filter == null
    || (typeof filter === 'object' && 'lists' in filter && typeof filter.lists === 'string'));
}

export function unpackEpgFilter(value: PackedEpgFilter | null | undefined): EpgFilterLists | null | undefined {
  if (value == null) return value;
  const text = value.lists;
  let parsed: [string[], string[]] | null = null;
  const lists = (): [string[], string[]] => (parsed ??= JSON.parse(text) as [string[], string[]]);
  return {
    get ids() { return lists()[0]; },
    get names() { return lists()[1]; },
    ...(value.key !== undefined ? { key: value.key } : {}),
    ...(value.catchupIds ? { catchupIds: value.catchupIds } : {}),
    ...(value.catchupNames ? { catchupNames: value.catchupNames } : {}),
  };
}
