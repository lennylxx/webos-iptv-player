import { describe, expect, it } from 'vitest';
import type { Channel } from '../types';
import { cachedChannelMatches, sameCachedValue } from './cache-equality';

const channel = (over: Partial<Channel> = {}): Channel => ({
  id: 'ch1',
  name: 'Alpha',
  logo: '',
  group: 'g1',
  url: 'http://host/a',
  extras: null,
  httpHeaders: { h1: 'v1', h2: 'v2' },
  playlistIds: ['p1', 'p2'],
  catchup: '',
  catchupSource: '',
  catchupDays: 0,
  ...over,
});

describe('cache equality', () => {
  it('compares values exactly, key and element order included', () => {
    expect(sameCachedValue({ a: [1, { b: 'x' }], c: null }, { a: [1, { b: 'x' }], c: null })).toBe(true);
    expect(sameCachedValue({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(false);
    expect(sameCachedValue([1, 2], [2, 1])).toBe(false);
    expect(sameCachedValue({ a: undefined }, {})).toBe(false);
    expect(sameCachedValue(null, undefined)).toBe(false);
    expect(sameCachedValue(NaN, NaN)).toBe(true);
    expect(sameCachedValue(new Date(1), new Date(1))).toBe(false);
  });

  it('matches a channel stored as the parser delivered it or as the page customized it', () => {
    const delivered = channel();
    const renamed = { ...channel({ name: 'Renamed', group: 'g2' }), sourceName: 'Alpha', sourceGroup: 'g1' };

    expect(cachedChannelMatches(delivered, renamed)).toBe(true);
    expect(cachedChannelMatches(renamed, { ...renamed })).toBe(true);
    // A rename since dropped would leave Search the stale name.
    expect(cachedChannelMatches(renamed, delivered)).toBe(false);
  });

  it.each([
    ['the URL', { url: 'http://host/b' }],
    ['a header', { httpHeaders: { h1: 'v1', h2: 'v3' } }],
    ['the header order', { httpHeaders: { h2: 'v2', h1: 'v1' } }],
    ['the playlist order', { playlistIds: ['p2', 'p1'] }],
  ])('tells a channel apart by %s', (_, over: Partial<Channel>) => {
    expect(cachedChannelMatches(channel(), channel(over))).toBe(false);
    expect(cachedChannelMatches(channel(), { ...channel(over), sourceName: 'Alpha' })).toBe(false);
  });
});
