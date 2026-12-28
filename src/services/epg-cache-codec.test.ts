import { describe, expect, it, vi } from 'vitest';
import type { ParsedEpg, Programme } from '../types';
import {
  isPackedEpg,
  packEpg,
  packEpgFilter,
  packedEpgMatches,
  sameEpgData,
  unpackEpg,
  unpackEpgFilter,
  unpackEpgSliced,
} from './epg-cache-codec';
import { PACKED_EPG_FORMAT } from './idb-schema';
import { compactProgrammesOf } from './epg-programme-store';

function programme(start: number, title: string): Programme {
  return {
    start: new Date(start),
    stop: new Date(start + 3_600_000),
    title,
    description: `${title} description`,
    category: 'c1',
    icon: '',
  };
}

function guide(channelCount: number, perChannel: number): ParsedEpg {
  const data: ParsedEpg = { channels: {}, programmes: {} };
  for (let c = 0; c < channelCount; c++) {
    data.channels[`ch${String(c)}`] = { name: `Channel ${String(c)}`, icon: '' };
    data.programmes[`ch${String(c)}`] = Array.from({ length: perChannel }, (_, p) =>
      programme(1_700_000_000_000 + p * 3_600_000, `Show ${String(c)}-${String(p)}`));
  }
  return data;
}

describe('epg cache codec', () => {
  it('round-trips channels, aliases, programmes, and the optional fields that are set', () => {
    const data: ParsedEpg = {
      channels: {
        ch1: { name: 'Alpha', icon: 'http://host/a.png', aliases: ['Alpha HD'] },
        ch2: { name: 'Bravo', icon: '' },
      },
      programmes: {
        ch1: [programme(1_700_000_000_000, 'Show 1'), programme(1_700_003_600_000, 'Show 2')],
        ch2: [],
      },
      channelCatalogComplete: true,
      tzOffsetMinutes: null,
    };
    const restored = unpackEpg(packEpg(data));
    expect(restored).toEqual(data);
    expect(restored.programmes.ch1[0].start).toBeInstanceOf(Date);
    expect('aliases' in restored.channels.ch2).toBe(false);
    // An absent offset field and a null one mean different things to the restore.
    expect('tzOffsetMinutes' in restored).toBe(true);
    expect('sourceName' in restored).toBe(false);
    expect('tzOffsetMinutes' in unpackEpg(packEpg({ channels: {}, programmes: {} }))).toBe(false);
  });

  it('round-trips program catch-up ids without adding them to programs that lack one', () => {
    const withId = { ...programme(1_700_000_000_000, 'Show 1'), catchupId: 'p1' };
    const data: ParsedEpg = {
      channels: {},
      programmes: {
        ch1: [programme(1_699_996_400_000, 'Show 0'), withId],
        ch2: [programme(1_700_000_000_000, 'Show 2')],
      },
    };
    const restored = unpackEpg(packEpg(data));
    expect(restored).toEqual(data);
    expect('catchupId' in restored.programmes.ch1[0]).toBe(false);
    expect(restored.programmes.ch1[1].catchupId).toBe('p1');
  });

  it('packs program catch-up ids sparsely, only when a program has one', () => {
    const data: ParsedEpg = {
      channels: { ch1: { name: 'Alpha', icon: '' } },
      programmes: { ch1: [{ ...programme(1_700_000_000_000, 'Show 1'), catchupId: 'p1' }] },
    };
    const packed = packEpg(data);
    expect(packed.format).toBe(PACKED_EPG_FORMAT);
    expect(JSON.parse(packed.catchupIds![0])).toEqual(['ch1', [0, 'p1']]);
    expect('catchupIds' in packEpg(guide(2, 2))).toBe(false);
    expect(unpackEpg(packed)).toEqual(data);
  });

  it('does not take an older packed format for this one', () => {
    expect(isPackedEpg({ format: 'epg-packed-1', meta: {}, channels: [], programmes: [] })).toBe(false);
    expect(isPackedEpg({ format: 'epg-packed-v2', meta: {}, channels: [], programmes: [] })).toBe(false);
  });

  it('rejects missing time offsets rather than shifting a program to the block base', () => {
    const data = packEpg(guide(1, 3));
    const block = JSON.parse(data.programmes[0]);
    block[1][0] = null;
    data.programmes[0] = JSON.stringify(block);
    expect(() => unpackEpg(data)).toThrow(/time offset/);
  });

  it('splits a large guide into blocks and tells packed data from a parsed guide', () => {
    const data = guide(3000, 3);
    const packed = packEpg(data);
    expect(packed.channels.length).toBeGreaterThan(1);
    expect(packed.programmes.length).toBeGreaterThan(1);
    expect(isPackedEpg(packed)).toBe(true);
    expect(isPackedEpg(data)).toBe(false);
    expect(unpackEpg(packed)).toEqual(data);
  });

  it('stores nearby times compactly and restores overlaps, gaps and empty runs', async () => {
    const data = guide(100, 5);
    data.programmes.ch1[2].start = new Date(1_699_990_000_000);
    data.programmes.ch2[3].stop = new Date(1_700_100_000_000);
    data.programmes.ch3[1].catchupId = 'p1';
    data.programmes.ch4 = [];
    const packed = packEpg(data);
    expect(packed.programmes[0].length).toBeLessThan(29_000);
    expect(unpackEpg(packed)).toEqual(data);
    const sliced = await unpackEpgSliced(packed, async () => undefined, 1000);
    expect(sliced.programmes.ch1).toEqual(data.programmes.ch1);
    expect(packEpg(sliced)).toEqual(packed);
    data.programmes.ch2[3].stop = new Date(1_700_100_000_001);
    expect(unpackEpg(packEpg(data))).toEqual(data);
    expect(await packedEpgMatches(data, packed, async () => undefined, 1000)).toBe(false);
  });

  it('keeps each block small enough to decode in a short task', () => {
    const packed = packEpg(guide(3000, 3));
    for (const text of packed.channels) {
      expect((JSON.parse(text) as unknown[]).length / 4).toBeLessThanOrEqual(500);
    }
    for (const text of packed.programmes) {
      const block = JSON.parse(text) as unknown[];
      let programmes = 0;
      for (let i = 1; i < block.length; i += 2) programmes += (block[i] as unknown[]).length / 6;
      // A channel's list stays whole, so a block may run past by one channel's list.
      expect(programmes).toBeLessThan(500 + 3);
    }
  });

  it('pauses between blocks once a slice runs out, and decodes the same guide', async () => {
    const data = guide(3000, 3);
    const packed = packEpg(data);
    let clock = 0;
    let pauses = 0;
    // Every block costs one tick, so a two-tick slice pauses every other block.
    const restored = await unpackEpgSliced(packed, async () => { pauses++; }, 2, () => clock++);
    expect(restored).toEqual(data);
    const blocks = packed.channels.length + packed.programmes.length;
    expect(pauses).toBeGreaterThanOrEqual(Math.floor(blocks / 2) - 1);
  });

  it.each([0, 1, 12, Number.MAX_SAFE_INTEGER])('decodes the actual runs despite a count hint of %s', async hint => {
    const data = guide(3, 2);
    data.programmes.ch2[1].catchupId = 'p1';
    const packed = packEpg(data);
    const decoded = await unpackEpgSliced(packed, async () => undefined, 1000, undefined, hint);
    expect(packEpg(decoded)).toEqual(packed);
  });

  it('decodes a sliced guide into columns and builds a channel only when read', async () => {
    const data: ParsedEpg = {
      channels: { ch1: { name: 'Alpha', icon: '' } },
      programmes: {
        ch1: [programme(1_700_003_600_000, 'Show 1'), { ...programme(1_700_000_000_000, 'Show 0'), catchupId: 'p1' }],
        ch2: [],
      },
    };
    const restored = await unpackEpgSliced(packEpg(data), async () => undefined, 1000);
    const compact = compactProgrammesOf(restored.programmes)!;
    expect(compact).not.toBeNull();
    // Kept in guide order, unsorted, and built anew on every read.
    expect(restored.programmes.ch1).toEqual(data.programmes.ch1);
    expect(restored.programmes.ch1).not.toBe(restored.programmes.ch1);
    expect('catchupId' in restored.programmes.ch1[0]).toBe(false);
    expect(compact.list('ch1', 60_000)[0].start.getTime()).toBe(1_700_003_660_000);
    expect(compact.carriesCatchupIds('ch1')).toBe(true);
    expect(compact.carriesCatchupIds('ch2')).toBe(false);
    expect(Object.keys(restored.programmes)).toEqual(['ch1', 'ch2']);
    expect('ch2' in restored.programmes).toBe(true);
    expect(restored.programmes.missing).toBeUndefined();
    expect(() => { 'use strict'; restored.programmes.ch3 = []; }).toThrow(TypeError);
    // A compact guide packs to the very blocks its plain form does.
    expect(packEpg(restored)).toEqual(packEpg(data));
    const kept = compact.subset(new Set(['ch1']));
    expect(kept.changed).toBe(true);
    expect(packEpg({ channels: {}, programmes: kept.programmes }))
      .toEqual(packEpg({ channels: {}, programmes: { ch1: data.programmes.ch1 } }));
  });

  it('parses a packed filter\'s lists only once they are read', () => {
    const packed = packEpgFilter({ ids: ['ch1'], names: ['alpha'], key: 'k1' });
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const filter = unpackEpgFilter(packed)!;
      expect(filter.key).toBe('k1');
      expect(parse).not.toHaveBeenCalled();
      expect(filter.ids).toEqual(['ch1']);
      expect(filter.names).toEqual(['alpha']);
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
    expect(unpackEpgFilter(null)).toBeNull();
    expect(unpackEpgFilter(undefined)).toBeUndefined();
  });
});

describe('comparing a guide with a cached one', () => {
  const pause = async (): Promise<void> => undefined;
  const withIds = (data: ParsedEpg): ParsedEpg => {
    data.programmes.ch0[0].catchupId = 'p1';
    data.channels.ch1.aliases = ['l1'];
    return data;
  };

  it('matches the packing of the same guide a block at a time, pausing between slices', async () => {
    const data = withIds(guide(3, 400));
    const stored = packEpg(data);
    expect(stored.programmes.length).toBeGreaterThan(1);
    let clock = 0;
    const paused = vi.fn(pause);

    expect(await packedEpgMatches(data, stored, paused, 1, () => clock++)).toBe(true);
    expect(paused).toHaveBeenCalled();
    expect(await packedEpgMatches(
      await unpackEpgSliced(stored, pause, 1000), packEpg(data), pause, 1000,
    )).toBe(true);
  });

  it.each([
    ['a late programme', (data: ParsedEpg) => { data.programmes.ch2[399].title = 'Other'; }],
    ['an alias', (data: ParsedEpg) => { data.channels.ch1.aliases = ['l2']; }],
    ['a catch-up id', (data: ParsedEpg) => { data.programmes.ch0[0].catchupId = 'p2'; }],
    ['the offset field', (data: ParsedEpg) => { data.tzOffsetMinutes = 60; }],
  ])('finds %s changed', async (_, change) => {
    const data = withIds(guide(3, 400));
    const stored = packEpg(data);
    const next = withIds(guide(3, 400));
    change(next);

    expect(await packedEpgMatches(next, stored, pause, 1000)).toBe(false);
    expect(await sameEpgData(next, data, pause, 1000)).toBe(false);
  });

  it('finds a cached guide with a block more or less changed, and lets compared blocks go', async () => {
    const data = guide(2, 300);
    const longer = packEpg(data);
    longer.programmes.push('[]');
    expect(await packedEpgMatches(data, longer, pause, 1000)).toBe(false);
    expect(await packedEpgMatches(guide(2, 200), packEpg(data), pause, 1000)).toBe(false);

    const released = packEpg(data);
    expect(await packedEpgMatches(data, released, pause, 1000, undefined, true)).toBe(true);
    expect(released.programmes.every(block => block === '')).toBe(true);
  });

  it('matches a guide in memory with its decoded cache copy', async () => {
    const data = withIds(guide(3, 400));
    const decoded = await unpackEpgSliced(packEpg(data), pause, 1000);

    expect(await sameEpgData(data, decoded, pause, 1000)).toBe(true);
    expect(await sameEpgData(decoded, guide(3, 400), pause, 1000)).toBe(false);
  });
});

it('reuses unaffected compressed blocks without expanding a retained channel', async () => {
  const packed = packEpg(guide(20, 130), true);
  const full = await unpackEpgSliced(packed, async () => undefined, 10);
  const compact = compactProgrammesOf(full.programmes)!;
  const ids = compact.ids().slice(1);
  const subset = compact.subset(new Set(ids));
  const part = compactProgrammesOf(subset.programmes)!;
  const spy = vi.spyOn(part, 'packRun');
  const next = packEpg({ ...full, programmes: subset.programmes });
  expect(spy).not.toHaveBeenCalled();
  expect(next.programmes.slice(1)).toEqual(packed.programmes.slice(1));
  expect(Object.keys(unpackEpg(next).programmes)).toEqual(ids);
});

it('rejects a compressed guide missing rows before making its partial schedule visible', async () => {
  const packed = packEpg(guide(8, 130), true);
  expect(packed.programmeCount).toBe(1040);
  packed.programmes.pop();
  await expect(unpackEpgSliced(packed, async () => undefined, 100)).rejects.toThrow(/count/);
});

it('repages an older dense block on its next write', async () => {
  const { compressText } = await import('../utils/text-block');
  const old = packEpg(guide(1, 1200));
  old.programmes = old.programmes.map(text => 'z' + compressText(text));
  const restored = await unpackEpgSliced(old, async () => undefined, 10);
  const rewritten = packEpg(restored);
  expect(rewritten.programmes.length).toBeGreaterThan(2);
  const next = await unpackEpgSliced(rewritten, async () => undefined, 10);
  expect(next.programmes.ch0).toEqual(restored.programmes.ch0);
});
