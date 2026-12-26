import { describe, expect, it, vi } from 'vitest';
import {
  buildSourceIndex,
  parseSourceIndex,
  SOURCE_TEXT_BATCH,
  sourceIndexCandidate,
  sourceIndexRecord,
  sourceIndexValue,
  taggedBaseName,
} from './search-source-index';
import { SearchCacheError } from './search-cache-reader';
import { packEpg, unpackEpg, type PackedEpg } from '../services/epg-cache-codec';
import { baseName, untaggedBaseName } from '../utils/compact-name';
import { foldSearchText } from '../utils/channel-search';
import type { SearchCacheRecord } from './tasks';

vi.mock('../services/epg-cache-codec', async importOriginal => {
  const actual = await importOriginal<typeof import('../services/epg-cache-codec')>();
  return { ...actual, unpackEpg: vi.fn(actual.unpackEpg) };
});

const playlistRef: SearchCacheRecord = { store: 'playlist-cache', key: 'combined', timestamp: 10 };
const epgRef: SearchCacheRecord = { store: 'epg-cache', key: 'http://host/epg', timestamp: 20 };
const catalogRef: SearchCacheRecord = { store: 'catalog-cache', key: 'a1|vod', timestamp: 30 };

const channel = (name: string, group: string, extra: Record<string, unknown> = {}) => ({
  id: name, name, group, url: 'http://host/a', playlistIds: ['l1'], ...extra,
});
const programme = (title: string, category: string, start: number) => ({
  title, category, description: '', icon: '', start: new Date(start * 1000), stop: new Date((start + 60) * 1000),
});

describe('buildSourceIndex', () => {
  it('lays out a playlist\'s groups and tagged names as stored', () => {
    const index = buildSourceIndex(playlistRef, {
      key: 'combined',
      timestamp: 10,
      data: {
        channels: [
          channel('Alpha', 'Sports'),
          channel('XX: Bravo HD', 'Sports'),
          channel('Charlie', 'News', { sourceGroup: 'Kids' }),
          channel('Renamed', 'News', { sourceName: '[XX] Delta' }),
        ],
      },
    });
    expect(Array.from(index.groups!)).toEqual([0, 0, 1, 2]);
    expect(index.groupNames).toEqual(['Sports', 'Kids', 'News']);
    expect(Array.from(index.tagged!)).toEqual([1, 3]);
    expect(index.taggedBases).toEqual(['bravo', 'delta']);
    // A stored copy reads back the same.
    const parsed = parseSourceIndex(playlistRef, sourceIndexRecord(index))!;
    expect(Array.from(parsed.tagged!)).toEqual([1, 3]);
    expect(parsed.taggedBases).toEqual(['bravo', 'delta']);
  });

  it('lays out a guide\'s categories and AI genre keys as stored', () => {
    const index = buildSourceIndex(epgRef, {
      url: 'http://host/epg',
      timestamp: 20,
      data: {
        channels: { c1: { name: 'One' } },
        programmes: {
          c1: [programme('News at Ten', 'News ', 100), programme('Untitled Show', '', 200), programme('Match', 'Sports', 300)],
          c2: [programme('Late News', 'News', 400)],
        },
      },
    });
    expect(Array.from(index.categories!)).toEqual([0, 1, 2, 0]);
    expect(index.categoryNames).toEqual(['News', '', 'Sports']);
    expect(Array.from(index.starts!)).toEqual([100, 200, 300, 400]);
    expect(Array.from(index.stops!)).toEqual([160, 260, 360, 460]);
    // Two hashes of the uncategorized programme's title key; 0s for the rest.
    expect(Array.from(index.titleKeys!)).toEqual([0, 0, 129894081, 1048735801, 0, 0, 0, 0]);
  });
});

describe('the joined search text', () => {
  const expectLayout = (ref: SearchCacheRecord, index: ReturnType<typeof buildSourceIndex>, values: string[]) => {
    expect(index.text).toBe(values.join(''));
    let end = 0;
    expect(Array.from(index.ends)).toEqual(values.map(value => (end += value.length)));
    expect(index.ends.length).toBe(index.length * index.fields);
    expect(parseSourceIndex(ref, sourceIndexRecord(index))).not.toBeNull();
  };

  it.each([0, 1, SOURCE_TEXT_BATCH - 1, SOURCE_TEXT_BATCH, SOURCE_TEXT_BATCH + 1, SOURCE_TEXT_BATCH * 2 + 1])(
    'is laid out the same across batch edges with %i catalog items', count => {
      const names = Array.from({ length: count }, (_, at) => (at % 3 === 2 ? ' ' : `Item ${String(at)} É`));
      const index = buildSourceIndex(catalogRef, {
        key: catalogRef.key, timestamp: catalogRef.timestamp, data: names.map(name => ({ name })),
      });
      expect(index.length).toBe(count);
      expectLayout(catalogRef, index, names.map(foldSearchText));
    },
  );

  it('keeps each playlist field in place when a channel spans two batches', () => {
    const count = Math.ceil(SOURCE_TEXT_BATCH / 5) + 1;
    const channels = Array.from({ length: count }, (_, at) => channel(`Ch ${String(at)}`, `G${String(at % 2)}`));
    const index = buildSourceIndex(playlistRef, {
      key: playlistRef.key, timestamp: playlistRef.timestamp, data: { channels },
    });
    expectLayout(playlistRef, index, channels.flatMap(c => [
      foldSearchText(c.name), foldSearchText(c.group), c.id, '', '',
    ]));
    expect(sourceIndexValue(index, count - 1, 0)).toBe(foldSearchText(`Ch ${String(count - 1)}`));
    const saved = parseSourceIndex(playlistRef, sourceIndexRecord(index))!;
    expect(sourceIndexValue(saved, count - 1, 4)).toBe('l1');
  });

  it('keeps individual playlist IDs if a later channel has more than one source', () => {
    const channels = [channel('Alpha', 'g1'), channel('Bravo', 'g2', { playlistIds: ['l1', 'l2'] })];
    const index = buildSourceIndex(playlistRef, { timestamp: 10, data: { channels } });
    const saved = parseSourceIndex(playlistRef, sourceIndexRecord(index))!;
    expect(sourceIndexValue(saved, 0, 4)).toBe('l1');
    expect(sourceIndexValue(saved, 1, 4)).toBe('l1\u0001l2');
  });

  it.each([[255, 1], [256, 2], [65536, 4]])('stores field lengths without truncating %i characters', (length, width) => {
    const data = Array.from({ length: SOURCE_TEXT_BATCH }, (_, i) => ({ name: i === 2 ? 'x'.repeat(length) : 'a' }));
    const index = buildSourceIndex(catalogRef, { timestamp: catalogRef.timestamp, data });
    const raw = sourceIndexRecord(index);
    expect((raw.ends as Uint32Array).byteLength).toBe(width * data.length);
    expect(sourceIndexCandidate(index).bytes).toBe(256 + index.text.length * 2 + width * data.length);
    const restored = parseSourceIndex(catalogRef, raw)!;
    expect(restored.ends).toEqual(index.ends);
    if (width < 4) {
      (raw.ends as Uint8Array | Uint16Array)[1] = 0;
      expect(parseSourceIndex(catalogRef, raw)).toBeNull();
    }
  });
});

describe('a packed guide\'s search index', () => {
  const flat = (title: unknown, category: unknown, start: unknown) =>
    [start, typeof start === 'number' ? start + 60_000 : start, title, 'About it', category, 'http://host/i.png'];
  const packed = (programmes: unknown[][], extra: Partial<PackedEpg> = {}): PackedEpg => ({
    ...packEpg({ channels: { c1: { name: 'One', icon: '', aliases: ['Uno'] }, c2: { name: 'Two', icon: '' } }, programmes: {} }),
    programmes: programmes.map(block => JSON.stringify(block)),
    ...extra,
  });
  const outcome = (data: unknown) => {
    try {
      return buildSourceIndex(epgRef, { url: 'http://host/epg', timestamp: 20, data });
    } catch (error) {
      return error instanceof SearchCacheError ? error.reason : (error as Error).name;
    }
  };
  // The index the unpacked guide gives, and whether building from the packed one unpacked it.
  const build = (value: PackedEpg) => {
    let unpacked: unknown;
    try {
      unpacked = unpackEpg(value);
    } catch (error) {
      unpacked = error;
    }
    const expected = unpacked instanceof Error ? unpacked.name : outcome(unpacked);
    vi.mocked(unpackEpg).mockClear();
    return { actual: outcome(value), expected, unpacked: vi.mocked(unpackEpg).mock.calls.length > 0 };
  };

  it('is built from the packed blocks without unpacking the guide', () => {
    const value = packEpg({
      channels: { 7: { name: 'Seven', icon: '' }, c1: { name: 'One', icon: '', aliases: ['Uno', 'Eins'] } },
      programmes: {
        7: [programme('Late News', 'News', 400)],
        c1: [programme('News at Ten', 'News ', 100), programme('Untitled Show', '', 200)],
        c2: [],
      },
    });
    value.programmes = value.programmes.concat(JSON.stringify(['c3', flat('Match', 'Sports', 1_000_999.9)]));
    value.catchupIds = [JSON.stringify(['c1', [1, 'x1'], 'c9', [0, 'x2']])];
    const { actual, expected, unpacked } = build(value);
    expect(unpacked).toBe(false);
    expect(actual).toEqual(expected);
    expect(actual).toMatchObject({ runIds: ['7', 'c1', 'c2', 'c3'], channelIds: ['7', 'c1'], length: 4 });
  });

  it('keeps all columns aligned when one channel outgrows a packed block', () => {
    const run = Array.from({ length: 1000 }, (_, i) => programme(`Title ${i}`, i % 2 ? 'Group' : '', i * 60));
    const { actual, expected, unpacked } = build(packEpg({ channels: {}, programmes: { c1: run } }));
    expect(unpacked).toBe(false);
    expect(actual).toMatchObject({ length: run.length });
    expect(actual).toEqual(expected);
  });

  it('shares the guide ID table only when every run lines up in order', () => {
    const guide = packed([['c1', flat('Alpha', '', 1000), 'c2', flat('Bravo', '', 2000)]]);
    const index = buildSourceIndex(epgRef, { timestamp: 20, data: guide });
    const same = parseSourceIndex(epgRef, sourceIndexRecord(index))!;
    expect(same.runIds).toBe(same.channelIds);
    const reversed = packed([['c2', flat('Bravo', '', 2000), 'c1', flat('Alpha', '', 1000)]]);
    const other = buildSourceIndex(epgRef, { timestamp: 20, data: reversed });
    const saved = parseSourceIndex(epgRef, sourceIndexRecord(other))!;
    expect(saved.runIds).toEqual(['c2', 'c1']);
    expect(saved.channelIds).toEqual(['c1', 'c2']);
    expect(sourceIndexCandidate(index).bytes).toBeLessThan(sourceIndexCandidate(other).bytes);
  });

  it.each([
    ['a channel twice', [['c1', flat('A', 'News', 1e6)], ['c2', flat('B', '', 2e6), 'c1', flat('C', 'News', 3e6)]]],
    ['an overwritten invalid run', [['c1', flat(5, 'News', 1e6), 'c1', flat('C', 'News', 3e6)]]],
    ['index-like ids out of order', [['10', flat('A', 'News', 1e6), '2', flat('B', 'News', 2e6)]]],
    ['a __proto__ id', [['__proto__', flat('A', 'News', 1e6), 'c2', flat('B', 'News', 2e6)]]],
    ['an invalid title', [['c1', flat(5, 'News', 1e6)]]],
    ['times as text and out of range', [['c1', flat('A', 'News', '2024-01-01T00:00:00Z').concat(flat('B', 'News', 9e15))]]],
    ['a ragged run', [['c1', flat('A', 'News', 1e6).concat(['x'])]]],
    ['a run that is no list', [['c1', null]]],
  ])('matches the unpacked guide with %s', (_name, programmes) => {
    const { actual, expected } = build(packed(programmes));
    expect(actual).toEqual(expected);
  });

  it.each([
    ['a malformed block', { programmes: ['["c1"'] }],
    ['malformed catch-up ids', { catchupIds: [JSON.stringify(['c1', null])] }],
    ['catch-up ids for an unknown channel', { catchupIds: [JSON.stringify(['c9', null])] }],
    ['blocks that are no list', { programmes: 'c1' as unknown as string[] }],
    ['a guide channel twice', { channels: [JSON.stringify(['c1', 'One', '', null, 'c1', 'Uno', '', ['Eins']])] }],
    ['meta that names the programmes', { meta: { programmes: {} } as PackedEpg['meta'] }],
  ])('matches the unpacked guide with %s', (_name, extra) => {
    const { actual, expected } = build(packed([['c1', flat('A', 'News', 1e6)]], extra));
    expect(actual).toEqual(expected);
  });
});

describe('a cached channel\'s base name', () => {
  // What the worker derives from a cached playlist must match what it derives
  // from the same names posted by the page.
  const names = [
    'Alpha',
    'XX:Σ',
    'XX: Bravo HD',
    `${' '.repeat(300)}[XX] Charlie`,
    `|XX|${' '.repeat(300)}Delta 4K`,
    'Echo (2020)',
    'ΣΟΦΙΑ',
  ];

  it('is the one the name as written gives', () => {
    const index = buildSourceIndex(playlistRef, {
      key: 'combined', timestamp: 10, data: { channels: names.map(name => channel(name, 'G')) },
    });
    const cached = names.map((name, at) => taggedBaseName(index, at) ?? untaggedBaseName(foldSearchText(name)));
    expect(cached).toEqual(names.map(baseName));
    expect(cached.slice(1, 5)).toEqual(['σ', 'bravo', 'charlie', 'delta']);
  });
});

it('keeps a paged guide compressed when numeric channel IDs arrive in descending order', async () => {
  const { XmltvBlocks } = await import('../parsers/xmltv-blocks');
  const blocks = new XmltvBlocks();
  for (let n = 1000; n > 0; n--) blocks.programme(String(n), programme('Item ' + String(n), '', 100));
  const data = blocks.finish({ channels: {}, programmes: {} });
  const index = buildSourceIndex(epgRef, { timestamp: epgRef.timestamp, data });
  expect(index.pages).toBeDefined();
  for (const id of ['1', '500', '1000']) {
    const row = index.runIds!.indexOf(id);
    expect(sourceIndexValue(index, row, 0)).toBe('item ' + id);
  }
});

it('keeps dense channels paged through a filtered rewrite and joins their search runs', async () => {
  const { XmltvBlocks } = await import('../parsers/xmltv-blocks');
  const { unpackEpgSliced } = await import('../services/epg-cache-codec');
  const { programmeRunsOf } = await import('../services/epg-programme-store');
  const { expandText } = await import('../utils/text-block');
  const sink = new XmltvBlocks();
  sink.programme('other', programme('Other', '', 1));
  for (let i = 2351; i >= 0; i--) {
    sink.programme('ch1', {
      ...programme(String(i), '', i), description: 'detail "'.repeat(44),
      ...(i % 499 === 0 ? { catchupId: 'id' + String(i) } : {}),
    });
  }
  const packed = sink.finish({ channels: {}, programmes: {} });
  const restored = await unpackEpgSliced(packed, async () => undefined, 10);
  const filtered = programmeRunsOf(restored.programmes).subset(new Set(['ch1']));
  const rewritten = packEpg({ ...restored, programmes: filtered.programmes });
  for (const data of [packed, rewritten]) {
    expect(data.programmes.length).toBeGreaterThan(4);
    for (const block of data.programmes) {
      expect(block[0]).toBe('z');
      expect(expandText(block.slice(1)).length).toBeLessThanOrEqual(128 * 1024);
    }
    const guide = await unpackEpgSliced(data, async () => undefined, 10);
    const rows = guide.programmes.ch1;
    expect(rows).toHaveLength(2352);
    expect(rows[1996]).toMatchObject({ title: '1996', catchupId: 'id1996' });
    expect(rows[2351].title).toBe('2351');
    expect(unpackEpg(data).programmes.ch1).toEqual(rows);
    vi.mocked(unpackEpg).mockClear();
    const index = buildSourceIndex(epgRef, { url: epgRef.key, timestamp: 20, data });
    expect(unpackEpg).not.toHaveBeenCalled();
    expect(index.runCounts![index.runIds!.indexOf('ch1')]).toBe(2352);
    expect(index.text).toBe('');
    expect(index.pages).toBeDefined();
  }
});

it('retains interleaved guide IDs that coincide with object properties', async () => {
  const { XmltvBlocks } = await import('../parsers/xmltv-blocks');
  const { unpackEpgSliced } = await import('../services/epg-cache-codec');
  const sink = new XmltvBlocks();
  for (const id of ['__proto__', 'ch1']) sink.channel(id, { name: id, icon: '' });
  for (let i = 0; i < 1200; i++) sink.programme(i % 2 ? 'ch1' : '__proto__', programme(String(i), '', i));
  const data = sink.finish({ channels: {}, programmes: {} });
  const restored = await unpackEpgSliced(data, async () => undefined, 10);
  expect(restored.programmes['__proto__']).toHaveLength(600);
  expect(restored.programmes.ch1).toHaveLength(600);
  const index = buildSourceIndex(epgRef, { url: epgRef.key, timestamp: 20, data });
  expect(index.channelIds).toContain('__proto__');
  expect(index.length).toBe(1200);
});
