import { describe, expect, it, vi } from 'vitest';
import type { ParsedEpg, Programme } from '../types';
import {
  isPackedEpg,
  packEpg,
  packEpgFilter,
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
