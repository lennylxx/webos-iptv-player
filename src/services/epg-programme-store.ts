import { CONFIG } from '../config';
import type { Programme } from '../types';

// A large guide held as Programme objects costs two Dates and an object per
// program, hundreds of bytes each. A compact guide keeps numeric columns and
// each distinct string once, and builds a channel's Programme list only when
// that channel is read; the caller decides how long to keep the list.

const FIELDS = 6;

/** A guide's programme lists, read by guide channel id. */
export interface ProgrammeRuns {
  /** Channel ids, in the order a plain record would list them. */
  ids(): string[];
  has(id: string): boolean;
  count(id: string): number;
  /** The channel's programmes in guide order, times moved by `offsetMs`. A
   *  plain guide serves its own list at no offset; a compact one builds it. */
  list(id: string, offsetMs: number): Programme[];
  /** The first and last programme start in guide order, before any offset. */
  startBounds(id: string): [number, number] | null;
  carriesCatchupIds(id: string): boolean;
  /** How many programmes end after `now`. */
  endingAfter(now: number): number;
  hasAny(): boolean;
  /** The lists of the `accepted` channels only, sharing this guide's storage. */
  subset(accepted: ReadonlySet<string>): { programmes: Record<string, Programme[]>; changed: boolean };
}

function own(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function shift(programmes: Programme[], deltaMs: number): Programme[] {
  return programmes.map(programme => ({
    ...programme,
    start: new Date(programme.start.getTime() + deltaMs),
    stop: new Date(programme.stop.getTime() + deltaMs),
  }));
}

const catchupLists = new WeakMap<Programme[], boolean>();

class PlainRuns implements ProgrammeRuns {
  constructor(private readonly record: Record<string, Programme[]>) {}

  ids(): string[] {
    return Object.keys(this.record);
  }

  has(id: string): boolean {
    return own(this.record, id);
  }

  count(id: string): number {
    return own(this.record, id) ? this.record[id].length : 0;
  }

  list(id: string, offsetMs: number): Programme[] {
    if (!own(this.record, id)) return [];
    const list = this.record[id];
    return offsetMs ? shift(list, offsetMs) : list;
  }

  startBounds(id: string): [number, number] | null {
    const list = own(this.record, id) ? this.record[id] : null;
    return list?.length ? [list[0].start.getTime(), list[list.length - 1].start.getTime()] : null;
  }

  carriesCatchupIds(id: string): boolean {
    if (!own(this.record, id)) return false;
    const list = this.record[id];
    let carries = catchupLists.get(list);
    if (carries === undefined) {
      carries = list.some(programme => !!programme.catchupId);
      catchupLists.set(list, carries);
    }
    return carries;
  }

  endingAfter(now: number): number {
    let count = 0;
    for (const id in this.record) {
      for (const programme of this.record[id]) if (programme.stop.getTime() > now) count++;
    }
    return count;
  }

  hasAny(): boolean {
    for (const id in this.record) if (this.record[id].length) return true;
    return false;
  }

  subset(accepted: ReadonlySet<string>): { programmes: Record<string, Programme[]>; changed: boolean } {
    const programmes: Record<string, Programme[]> = {};
    let kept = 0;
    let total = 0;
    for (const id in this.record) {
      total++;
      if (!accepted.has(id)) continue;
      programmes[id] = this.record[id];
      kept++;
    }
    return { programmes, changed: kept !== total };
  }
}

/** The columns every view of one decoded guide shares. */
interface Columns {
  strings: unknown[];
  page?: {
    read(run: number, offset: number): { flat: unknown[]; start: number };
    select(keep: (id: string) => boolean): { programmes: string[]; catchupIds?: string[] };
  };
  starts: Float64Array;
  stops: Float64Array;
  titles: Uint32Array;
  descriptions: Uint32Array;
  categories: Uint32Array;
  icons: Uint32Array;
  // Index into `strings` plus one; 0 is a program without a catch-up id.
  catchupIds: Uint32Array;
  runStarts: Uint32Array;
  runLengths: Uint32Array;
}

type RunIndex = Record<string, number>;

export class CompactProgrammes implements ProgrammeRuns {
  readonly record: Record<string, Programme[]>;

  constructor(private readonly columns: Columns, private readonly index: RunIndex) {
    this.record = recordOf(this);
  }

  ids(): string[] {
    return Object.keys(this.index);
  }

  has(id: string): boolean {
    return own(this.index, id);
  }

  count(id: string): number {
    return own(this.index, id) ? this.columns.runLengths[this.index[id]] : 0;
  }

  get paged(): boolean {
    return !!this.columns.page;
  }

  selectedPages() {
    return this.columns.page?.select(id => this.has(id));
  }

  fields(id: string, index: number): [string, string, string, string] {
    const c = this.columns;
    const run = this.index[id];
    const part = c.page?.read(run, index);
    if (part) {
      const at = (index - part.start) * FIELDS;
      const values = part.flat as string[];
      return [values[at + 2], values[at + 4], values[at + 3], values[at + 5]];
    }
    const at = c.runStarts[run] + index;
    const strings = c.strings as string[];
    return [strings[c.titles[at]], strings[c.categories[at]], strings[c.descriptions[at]], strings[c.icons[at]]];
  }

  programme(id: string, index: number, offsetMs: number): Programme {
    const c = this.columns;
    const at = c.runStarts[this.index[id]] + index;
    const [title, category, description, icon] = this.fields(id, index);
    const programme: Programme = {
      start: new Date(c.starts[at] + offsetMs), stop: new Date(c.stops[at] + offsetMs),
      title, category, description, icon,
    };
    const catchup = c.catchupIds[at];
    if (catchup) programme.catchupId = c.strings[catchup - 1] as string;
    return programme;
  }

  list(id: string, offsetMs: number): Programme[] {
    const list = new Array<Programme>(this.count(id));
    for (let i = 0; i < list.length; i++) list[i] = this.programme(id, i, offsetMs);
    return list;
  }

  // A long earlier broadcast may overlap several later ones. Check its
  // stop column before decompressing any descriptions.
  window(id: string, offset: number, from: number, to: number, overlap: boolean, limit = Infinity, skip = 0): Programme[] {
    const result: Programme[] = [];
    const run = this.index[id];
    const c = this.columns;
    const first = c.runStarts[run];
    for (let i = 0; i < c.runLengths[run] && result.length < limit; i++) {
      const start = c.starts[first + i] + offset;
      if (start >= to) break;
      if (overlap ? c.stops[first + i] + offset <= from : start < from) continue;
      if (skip-- > 0) continue;
      result.push(this.programme(id, i, offset));
    }
    return result;
  }

  startBounds(id: string): [number, number] | null {
    if (!own(this.index, id)) return null;
    const run = this.index[id];
    const length = this.columns.runLengths[run];
    if (!length) return null;
    const first = this.columns.runStarts[run];
    return [this.columns.starts[first], this.columns.starts[first + length - 1]];
  }

  carriesCatchupIds(id: string): boolean {
    if (!own(this.index, id)) return false;
    const run = this.index[id];
    const first = this.columns.runStarts[run];
    const end = first + this.columns.runLengths[run];
    for (let at = first; at < end; at++) if (this.columns.catchupIds[at]) return true;
    return false;
  }

  endingAfter(now: number): number {
    let count = 0;
    for (const id in this.index) {
      const run = this.index[id];
      const first = this.columns.runStarts[run];
      const end = first + this.columns.runLengths[run];
      for (let at = first; at < end; at++) if (this.columns.stops[at] > now) count++;
    }
    return count;
  }

  hasAny(): boolean {
    for (const id in this.index) if (this.columns.runLengths[this.index[id]]) return true;
    return false;
  }

  subset(accepted: ReadonlySet<string>): { programmes: Record<string, Programme[]>; changed: boolean } {
    const index: RunIndex = Object.create(null) as RunIndex;
    let kept = 0;
    let total = 0;
    for (const id in this.index) {
      total++;
      if (!accepted.has(id)) continue;
      index[id] = this.index[id];
      kept++;
    }
    if (kept === total) return { programmes: this.record, changed: false };
    return { programmes: new CompactProgrammes(this.columns, index).record, changed: true };
  }

  /** The channel's programmes as the packed cache format's flat fields and
   *  sparse catch-up ids, without building Programme objects. */
  packRun(id: string): { flat: unknown[]; catchupIds: unknown[] | null } {
    const c = this.columns;
    const run = this.index[id];
    const first = c.runStarts[run];
    const length = c.runLengths[run];
    const flat = new Array<unknown>(length * FIELDS);
    let ids: unknown[] | null = null;
    for (let k = 0; k < length; k++) {
      const at = first + k;
      const base = k * FIELDS;
      const [title, category, description, icon] = this.fields(id, k);
      flat[base] = c.starts[at];
      flat[base + 1] = c.stops[at];
      flat[base + 2] = title;
      flat[base + 3] = description;
      flat[base + 4] = category;
      flat[base + 5] = icon;
      const catchupId = c.catchupIds[at];
      if (catchupId) (ids ??= []).push(k, c.strings[catchupId - 1]);
    }
    return { flat, catchupIds: ids };
  }
}

const compactRecords = new WeakMap<object, CompactProgrammes>();
const plainRuns = new WeakMap<object, PlainRuns>();

export function compactProgrammesOf(record: object): CompactProgrammes | null {
  return compactRecords.get(record) ?? null;
}

/** The lists of a guide's programme record, compact or plain. */
export function programmeRunsOf(record: Record<string, Programme[]>): ProgrammeRuns {
  const compact = compactRecords.get(record);
  if (compact) return compact;
  let plain = plainRuns.get(record);
  if (!plain) {
    plain = new PlainRuns(record);
    plainRuns.set(record, plain);
  }
  return plain;
}

// A read-only record over a compact guide for code that reads a ParsedEpg's
// programmes generically. Each read builds the channel's list anew and keeps
// nothing, so a walk over every channel leaves no full guide behind.
function recordOf(store: CompactProgrammes): Record<string, Programme[]> {
  const target: Record<string, Programme[]> = {};
  const record = new Proxy(target, {
    get: (t, key) => (typeof key === 'string' && store.has(key)
      ? store.list(key, 0)
      : (t as Record<PropertyKey, unknown>)[key]),
    has: (t, key) => (typeof key === 'string' && store.has(key)) || key in t,
    ownKeys: () => store.ids(),
    getOwnPropertyDescriptor: (_t, key) => (typeof key === 'string' && store.has(key)
      ? { configurable: true, enumerable: true, get: () => store.list(key, 0) }
      : undefined),
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  });
  compactRecords.set(record, store);
  return record;
}

const INITIAL_CAPACITY = 1024;

function grown<T extends Float64Array | Uint32Array>(array: T, capacity: number): T {
  const next = new (array.constructor as new (length: number) => T)(capacity);
  next.set(array);
  return next;
}

function trimmed<T extends Float64Array | Uint32Array>(array: T, length: number): T {
  return array.length === length
    ? array
    : new (array.constructor as new (source: T) => T)(array.subarray(0, length) as T);
}

/** Collects packed programme blocks into a compact guide. */
export class CompactProgrammesBuilder {
  private strings: unknown[] = [''];
  private interned: Map<unknown, number> | null = new Map<unknown, number>([['', 0]]);
  private size = 0;
  private starts: Float64Array;
  private stops: Float64Array;
  private titles: Uint32Array;
  private descriptions: Uint32Array;
  private categories: Uint32Array;
  private icons: Uint32Array;
  private catchupIds: Uint32Array;
  private runStarts: number[] = [];
  private runLengths: number[] = [];
  private index: RunIndex = Object.create(null) as RunIndex;

  constructor(programmeCount = INITIAL_CAPACITY, private readonly page?: Columns['page']) {
    // Cap speculative allocation, never retention.
    const capacity = Number.isSafeInteger(programmeCount) && programmeCount > 0
      && programmeCount <= (page ? 1_000_000 : CONFIG.EPG.MAX_RETAINED_PROGRAMMES) ? programmeCount : INITIAL_CAPACITY;
    this.starts = new Float64Array(capacity);
    this.stops = new Float64Array(capacity);
    this.titles = new Uint32Array(page ? 0 : capacity);
    this.descriptions = new Uint32Array(page ? 0 : capacity);
    this.categories = new Uint32Array(page ? 0 : capacity);
    this.icons = new Uint32Array(page ? 0 : capacity);
    this.catchupIds = new Uint32Array(capacity);
  }

  private intern(value: unknown): number {
    const known = this.interned!.get(value);
    if (known !== undefined) return known;
    const id = this.strings.length;
    this.strings.push(value);
    this.interned!.set(value, id);
    return id;
  }

  private reserve(count: number): void {
    const needed = this.size + count;
    if (needed <= this.starts.length) return;
    let capacity = this.starts.length * 2;
    while (capacity < needed) capacity *= 2;
    this.starts = grown(this.starts, capacity);
    this.stops = grown(this.stops, capacity);
    if (!this.page) this.titles = grown(this.titles, capacity);
    if (!this.page) this.descriptions = grown(this.descriptions, capacity);
    if (!this.page) this.categories = grown(this.categories, capacity);
    if (!this.page) this.icons = grown(this.icons, capacity);
    this.catchupIds = grown(this.catchupIds, capacity);
  }

  /** Adds a channel's list in the packed format: six fields per program. */
  addRun(id: string, flat: readonly unknown[]): void {
    const length = Math.floor(flat.length / FIELDS);
    this.reserve(length);
    const first = this.size;
    for (let k = 0; k < length; k++) {
      const base = k * FIELDS;
      const at = first + k;
      this.starts[at] = flat[base] as number;
      this.stops[at] = flat[base + 1] as number;
      if (this.page) continue;
      this.titles[at] = this.intern(flat[base + 2]);
      this.descriptions[at] = this.intern(flat[base + 3]);
      this.categories[at] = this.intern(flat[base + 4]);
      this.icons[at] = this.intern(flat[base + 5]);
    }
    this.size += length;
    if (this.page && own(this.index, id)) {
      const run = this.index[id];
      if (run !== this.runStarts.length - 1) throw new TypeError('Noncontiguous guide run');
      this.runLengths[run] += length;
      return;
    }
    this.index[id] = this.runStarts.length;
    this.runStarts.push(first);
    this.runLengths.push(length);
  }

  /** Sets catch-up ids as packed: [programIndex, catchupId, ...]. */
  setCatchupIds(id: string, ids: readonly unknown[]): void {
    if (!own(this.index, id)) return;
    const run = this.index[id];
    const first = this.runStarts[run];
    const length = this.runLengths[run];
    for (let k = 0; k < ids.length; k += 2) {
      const at = ids[k] as number;
      if (at >= 0 && at < length && Math.floor(at) === at) {
        this.catchupIds[first + at] = this.intern(ids[k + 1]) + 1;
      }
    }
  }

  finish(expected?: number): CompactProgrammes {
    const size = this.size;
    if (expected !== undefined && expected !== size) throw new TypeError('Guide count mismatch');
    // The lookup table only serves the build; the strings stay.
    this.interned = null;
    return new CompactProgrammes({
      strings: this.strings,
      page: this.page,
      starts: trimmed(this.starts, size),
      stops: trimmed(this.stops, size),
      titles: this.page ? this.titles : trimmed(this.titles, size),
      descriptions: this.page ? this.descriptions : trimmed(this.descriptions, size),
      categories: this.page ? this.categories : trimmed(this.categories, size),
      icons: this.page ? this.icons : trimmed(this.icons, size),
      catchupIds: trimmed(this.catchupIds, size),
      runStarts: new Uint32Array(this.runStarts),
      runLengths: new Uint32Array(this.runLengths),
    }, this.index);
  }
}
