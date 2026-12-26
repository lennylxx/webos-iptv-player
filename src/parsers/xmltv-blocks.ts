import type { EpgChannel, ParsedEpg, Programme } from '../types';
import { packEpg, unpackEpg, type PackedEpg } from '../services/epg-cache-codec';
import type { XMLTVRecordSink } from './xmltv-parser';

const BLOCK_ROWS = 500;
const BLOCK_CHARS = 128 * 1024;

// Reserve space for timestamps, separators and the channel key before encoding.
function rowSize(id: string, p: Programme): number {
  return 64 + id.length + p.title.length + p.description.length + p.icon.length + p.category.length
    + (p.catchupId?.length ?? 0);
}

function sortRun(list: Programme[]): void {
  for (let i = 1; i < list.length; i++) {
    if (list[i].start < list[i - 1].start) {
      const sorted = list.map((p, index) => ({ p, index }));
      sorted.sort((a, b) => a.p.start.getTime() - b.p.start.getTime() || a.index - b.index);
      for (let j = 0; j < sorted.length; j++) list[j] = sorted[j].p;
      return;
    }
  }
}

// Grouped feeds release each batch as it arrives. A channel may recur in
// time-ordered feeds, so reassemble only those runs before publishing.
export class XmltvBlocks implements XMLTVRecordSink {
  private readonly channels: Record<string, EpgChannel> = Object.create(null);
  private runs: ParsedEpg['programmes'] = Object.create(null);
  private readonly sizes = new Map<string, { rows: number; chars: number }>();
  private lastId = '';

  private repeated = false;
  private readonly batches: Batch[] = [];
  private readonly programmes: string[] = [];
  private readonly catchup: string[] = [];
  private rows = 0;
  private chars = 0;

  channel(id: string, channel: EpgChannel): void {
    this.channels[id] = channel;
  }

  evict(): never {
    throw new Error('Paged guides cannot evict programmes');
  }

  programme(id: string, p: Programme): void {
    const size = rowSize(id, p);
    // Leave space for a short run so a grouped feed rarely needs regrouping.
    const nearLimit = this.rows >= BLOCK_ROWS * 0.95 || this.chars >= BLOCK_CHARS * 0.95;
    if (this.rows >= BLOCK_ROWS || this.chars + size > BLOCK_CHARS || (id !== this.lastId && nearLimit)) this.flush();
    this.lastId = id;
    (this.runs[id] ??= []).push(p);
    this.rows++;
    this.chars += size;
  }

  private flush(): void {
    if (!this.rows) return;
    for (const id in this.runs) {
      const size = this.sizes.get(id) ?? { rows: 0, chars: 0 };
      if (size.rows) this.repeated = true;
      size.rows += this.runs[id].length;
      for (const row of this.runs[id]) size.chars += rowSize(id, row);
      this.sizes.set(id, size);
      sortRun(this.runs[id]);
    }
    const batch = packEpg({ channels: {}, programmes: this.runs, tzOffsetMinutes: null }, true);
    this.batches.push({ rows: this.rows, blocks: batch.programmes.length, catchupIds: batch.catchupIds });
    for (const text of batch.programmes) this.programmes.push(text);
    for (const text of batch.catchupIds ?? []) this.catchup.push(text);
    this.runs = Object.create(null);
    this.rows = this.chars = 0;
  }

  finish(meta: ParsedEpg): PackedEpg {
    this.flush();
    const packed = packEpg({ ...meta, channels: this.channels });
    packed.programmes = this.programmes;
    let count = 0;
    this.sizes.forEach(size => { count += size.rows; });
    packed.programmeCount = count;
    if (this.catchup.length) packed.catchupIds = this.catchup;
    if (this.repeated) regroup(packed, this.batches, this.sizes);
    this.batches.length = 0;
    this.sizes.clear();
    return packed;
  }
}

type Runs = ParsedEpg['programmes'];

function packRuns(programmes: Runs): PackedEpg {
  return packEpg({ channels: {}, programmes }, true);
}

function* readRun(id: string, pages: PackedEpg[]): Generator<Programme> {
  for (const page of pages) {
    const rows = unpackEpg(page).programmes[id];
    page.programmes.length = 0;
    page.catchupIds = undefined;
    yield* rows;
  }
}

// A dense channel occupies its own bucket. Merge pairs stably with at most
// two input pages and one output page expanded at a time.
function merge(id: string, left: PackedEpg[], right: PackedEpg[]): PackedEpg[] {
  const a = readRun(id, left);
  const b = readRun(id, right);
  let x = a.next();
  let y = b.next();
  const pages: PackedEpg[] = [];
  let rows: Programme[] = [];
  let chars = 0;
  while (!x.done || !y.done) {
    let p: Programme;
    if (!x.done && (y.done || x.value.start <= y.value.start)) {
      p = x.value;
      x = a.next();
    } else if (!y.done) {
      p = y.value;
      y = b.next();
    } else break;
    const size = rowSize(id, p);
    if (rows.length && (rows.length >= BLOCK_ROWS || chars + size > BLOCK_CHARS)) {
      pages.push(packRuns({ [id]: rows }));
      rows = [];
      chars = 0;
    }
    rows.push(p);
    chars += size;
  }
  if (rows.length) pages.push(packRuns({ [id]: rows }));
  return pages;
}

function mergeDense(id: string, parts: PackedEpg[]): PackedEpg[] {
  let runs = parts.map(page => [page]);
  while (runs.length > 1) {
    const next: PackedEpg[][] = [];
    for (let i = 0; i < runs.length; i += 2) {
      next.push(i + 1 === runs.length ? runs[i] : merge(id, runs[i], runs[i + 1]));
    }
    runs = next;
  }
  return runs[0];
}

function append(out: PackedEpg, page: PackedEpg, offset = 0): void {
  for (const text of page.programmes) out.programmes.push(text);
  for (const text of page.catchupIds ?? []) {
    const target = out.catchupIds ??= [];
    if (!offset) target.push(text);
    else {
      // Only single-channel buckets span pages. Their IDs use schedule ordinals.
      const values = JSON.parse(text) as [string, Array<number | string>];
      for (let i = 0; i < values[1].length; i += 2) values[1][i] = (values[1][i] as number) + offset;
      target.push(JSON.stringify(values));
    }
  }
}

interface Batch {
  rows: number;
  blocks: number;
  catchupIds?: string[];
}

interface Bucket {
  rows: number;
  chars: number;
  dense?: string;
  parts: PackedEpg[];
}

function regroup(
  packed: PackedEpg,
  batches: Batch[],
  sizes: Map<string, { rows: number; chars: number }>,
): void {
  const ids = new Map<string, Bucket>();
  const buckets: Bucket[] = [];
  sizes.forEach(({ rows, chars }, id) => {
    let bucket = buckets[buckets.length - 1];
    if (!bucket || bucket.rows + rows > BLOCK_ROWS || bucket.chars + chars > BLOCK_CHARS) {
      bucket = { rows: 0, chars: 0, parts: [] };
      buckets.push(bucket);
    }
    if (rows > BLOCK_ROWS || chars > BLOCK_CHARS) bucket.dense = id;
    bucket.rows += rows;
    bucket.chars += chars;
    ids.set(id, bucket);
  });
  sizes.clear();
  if (packed.catchupIds) packed.catchupIds.length = 0;
  let start = 0;
  for (const batch of batches) {
    const page: PackedEpg = {
      format: packed.format, meta: {}, channels: [], programmeCount: batch.rows,
      programmes: packed.programmes.slice(start, start + batch.blocks), catchupIds: batch.catchupIds,
    };
    packed.programmes.fill('', start, start + batch.blocks);
    batch.catchupIds = undefined;
    start += batch.blocks;
    const { programmes } = unpackEpg(page);
    const parts = new Map<Bucket, Runs>();
    for (const id in programmes) {
      const bucket = ids.get(id)!;
      if (!parts.has(bucket)) parts.set(bucket, Object.create(null));
      parts.get(bucket)![id] = programmes[id];
    }
    parts.forEach((runs, bucket) => bucket.parts.push(parts.size === 1 ? page : packRuns(runs)));
  }
  ids.clear();
  packed.programmes.length = 0;
  for (const bucket of buckets) {
    if (bucket.dense !== undefined) {
      let offset = 0;
      for (const page of mergeDense(bucket.dense, bucket.parts)) {
        append(packed, page, offset);
        offset += page.programmeCount!;
      }
    } else {
      const runs: Runs = Object.create(null);
      for (const part of bucket.parts) {
        const { programmes } = unpackEpg(part);
        for (const id in programmes) (runs[id] ??= []).push(...programmes[id]);
      }
      for (const id in runs) sortRun(runs[id]);
      append(packed, packRuns(runs));
    }
    bucket.parts.length = 0;
  }
}
