import type { EpgChannel, ParsedEpg, Programme } from '../types';
import { packEpg, unpackEpg, type PackedEpg } from '../services/epg-cache-codec';
import { compressText, expandText } from '../utils/text-block';
import type { XMLTVRecordSink } from './xmltv-parser';

const BLOCK_ROWS = 500;
const BLOCK_CHARS = 128 * 1024;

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
  private readonly sizes = new Map<string, number>();
  private lastId = '';
  constructor(private readonly grouped = false) {}

  private repeated = false;
  private readonly batches: Array<{ blocks: number; catchupIds?: string[] }> = [];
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
    const full = this.rows >= BLOCK_ROWS || this.chars >= BLOCK_CHARS;
    if (full && (id !== this.lastId || (!this.grouped && this.rows >= BLOCK_ROWS * 2))) this.flush();
    this.lastId = id;
    (this.runs[id] ??= []).push(p);
    this.rows++;
    this.chars += p.title.length + p.description.length + p.icon.length + p.category.length;
  }

  private flush(): void {
    if (!this.rows) return;
    for (const id in this.runs) {
      const previous = this.sizes.get(id) ?? 0;
      if (previous) this.repeated = true;
      this.sizes.set(id, previous + this.runs[id].length);
      sortRun(this.runs[id]);
    }
    const batch = packEpg({ channels: {}, programmes: this.runs, tzOffsetMinutes: null });
    this.batches.push({ blocks: batch.programmes.length, catchupIds: batch.catchupIds });
    for (const text of batch.programmes) this.programmes.push('z' + compressText(text));
    for (const text of batch.catchupIds ?? []) this.catchup.push(text);
    this.runs = Object.create(null);
    this.rows = this.chars = 0;
  }

  finish(meta: ParsedEpg): PackedEpg {
    this.flush();
    const packed = packEpg({ ...meta, channels: this.channels });
    packed.programmes = this.programmes;
    if (this.catchup.length) packed.catchupIds = this.catchup;
    if (!this.repeated) return packed;
    return regroup(packed, this.batches, this.sizes);
  }
}

// Time-ordered feeds can span every block. Partition runs by channel first
// so that sorting a partition never expands the entire guide.
function regroup(
  packed: PackedEpg,
  batches: Array<{ blocks: number; catchupIds?: string[] }>,
  sizes: Map<string, number>,
): PackedEpg {
  const ids = new Map<string, number>();
  const buckets: string[][] = [];
  let rows = 0;
  let bucketId = 0;
  sizes.forEach((count, id) => {
    if (rows && rows + count > 2048) {
      bucketId++;
      rows = 0;
    }
    ids.set(id, bucketId);
    rows += count;
  });
  let start = 0;
  for (const batch of batches) {
    const { programmes } = unpackEpg({
      format: packed.format, meta: {}, channels: [],
      programmes: packed.programmes.slice(start, start + batch.blocks), catchupIds: batch.catchupIds,
    });
    start += batch.blocks;
    const parts = new Map<number, unknown[]>();
    for (const id in programmes) {
      const key = ids.get(id)!;
      if (!parts.has(key)) parts.set(key, []);
      parts.get(key)!.push(id, programmes[id]);
    }
    parts.forEach((part, key) => (buckets[key] ??= []).push(compressText(JSON.stringify(part))));
  }
  const output = new XmltvBlocks(true);
  for (const bucket of buckets) {
    const runs: Record<string, Programme[]> = Object.create(null);
    for (const part of bucket) {
      const values = JSON.parse(expandText(part)) as unknown[];
      for (let i = 0; i < values.length; i += 2) {
        const id = values[i] as string;
        const list = runs[id] ??= [];
        for (const p of values[i + 1] as Programme[]) {
          p.start = new Date(p.start);
          p.stop = new Date(p.stop);
          list.push(p);
        }
      }
    }
    for (const id in runs) for (const p of runs[id]) output.programme(id, p);
  }
  const merged = output.finish({ channels: {}, programmes: {}, tzOffsetMinutes: null });
  return { ...packed, programmes: merged.programmes, catchupIds: merged.catchupIds };
}
