import { describe, expect, it } from 'vitest';
import { buildSourceIndex, parseSourceIndex, sourceIndexRecord, taggedBaseName } from './search-source-index';
import { baseName, untaggedBaseName } from '../utils/compact-name';
import { foldSearchText } from '../utils/channel-search';
import type { SearchCacheRecord } from './tasks';

const playlistRef: SearchCacheRecord = { store: 'playlist-cache', key: 'combined', timestamp: 10 };
const epgRef: SearchCacheRecord = { store: 'epg-cache', key: 'http://host/epg', timestamp: 20 };

const channel = (name: string, group: string, extra: Record<string, unknown> = {}) => ({
  id: name, name, group, url: 'http://host/a', playlistIds: ['l1'], ...extra,
});
const programme = (title: string, category: string, start: number) => ({
  title, category, description: '', start: new Date(start * 1000), stop: new Date((start + 60) * 1000),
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
