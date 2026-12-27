import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ChannelCustomizationService } from './channel-customization';

const {
  channelOverrideMock,
  epgChannelIdsMock,
  epgChannelIdsForMock,
  fetchAndParseXMLTVMock,
  fetchXmlMock,
  epgRefreshIntervalMock,
  parseXMLTVMock,
} = vi.hoisted(() => ({
  channelOverrideMock: vi.fn<typeof ChannelCustomizationService.overrideFor>(() => null),
  epgChannelIdsMock: vi.fn(() => [] as string[]),
  epgChannelIdsForMock: vi.fn<typeof ChannelCustomizationService.epgChannelIdsFor>(() => []),
  fetchAndParseXMLTVMock: vi.fn(),
  // Stands in for the download inside fetchAndParseXMLTV.
  fetchXmlMock: vi.fn(async (url: string, _timeout?: number): Promise<string> => url),
  epgRefreshIntervalMock: vi.fn((): number | null => 6 * 60 * 60 * 1000),
  parseXMLTVMock: vi.fn(),
}));

vi.mock('./idb-cache', () => ({
  getCachedEpg: vi.fn(),
  setCachedEpg: vi.fn(async (...args: unknown[]) => args[3] as number),
}));
vi.mock('./storage-service', () => ({
  StorageService: {
    getEpgRefreshIntervalMs: epgRefreshIntervalMock,
  },
}));
vi.mock('../parsers/xmltv-loader', () => ({
  fetchAndParseXMLTV: fetchAndParseXMLTVMock,
}));
vi.mock('./channel-customization', () => ({
  ChannelCustomizationService: {
    overrideFor: channelOverrideMock,
    epgChannelIds: epgChannelIdsMock,
    epgChannelIdsFor: epgChannelIdsForMock,
  },
}));
vi.mock('../parsers/xmltv-parser', () => {
  return {
    parseXMLTVWithStats: vi.fn((xml: string, options?: unknown) => {
      const data = parseXMLTVMock(xml, options) as ParsedEpg | undefined;
      const kept = Object.values(data?.programmes ?? {}).reduce((n, list) => n + list.length, 0);
      return {
        data,
        stats: {
          channelsKept: Object.keys(data?.channels ?? {}).length,
          programmesSeen: kept,
          programmesMatched: kept,
          programmesKept: kept,
        },
      };
    }),
  };
});

import { EpgService, onEpgCacheWritten } from './epg-service';
import { XtreamEpg } from './xtream-epg';
import { getCachedEpg, setCachedEpg } from './idb-cache';
import { holdRecord } from './held-records';
import { parseXMLTVWithStats, type XMLTVParseOptions } from '../parsers/xmltv-parser';
import type { Channel, EpgSource, ParsedEpg, Programme } from '../types';
import type { CachedEpgFilter } from './idb-cache';
import { CONFIG } from '../config';
import { channelKey } from '../utils/channel';
import { packEpg, packEpgFilter, unpackEpgFilter, unpackEpgSliced } from './epg-cache-codec';
import { CompactProgrammes } from './epg-programme-store';

function prog(over: Partial<Programme>): Programme {
  return {
    start: new Date(0), stop: new Date(0),
    title: '', description: '', category: '', icon: '', ...over,
  };
}

function channel(over: Partial<Channel>): Channel {
  return {
    id: '', name: '', logo: '', group: '', url: '', extras: null,
    playlistIds: [], catchup: '', catchupSource: '', catchupDays: 0, ...over,
  };
}

const NOON = new Date('2024-06-01T12:00:00Z').getTime();
const h = (n: number) => new Date(NOON + n * 3600_000);
const source = (url: string, playlistIds: string[], kind: EpgSource['kind'] = 'm3u'): EpgSource =>
  ({ url, playlistIds, kind });
const parsed = (id: string, name: string, title: string, tzOffsetMinutes: number | null = null): ParsedEpg => ({
  channels: { [id]: { name, icon: '' } },
  programmes: { [id]: [prog({ title, start: h(-1), stop: h(1) })] },
  tzOffsetMinutes,
});

// Settles every promise chain that waits on no timer.
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOON);
  vi.clearAllMocks();
  fetchAndParseXMLTVMock.mockImplementation(async (
    url: string,
    timeout: number,
    options?: XMLTVParseOptions,
  ) => parseXMLTVWithStats(await fetchXmlMock(url, timeout), options));
  channelOverrideMock.mockReturnValue(null);
  epgChannelIdsMock.mockReturnValue([]);
  epgRefreshIntervalMock.mockReturnValue(6 * 60 * 60 * 1000);
  // Default: every saved mapping belongs to an eligible channel.
  epgChannelIdsForMock.mockImplementation(() => {
    const results = epgChannelIdsMock.mock.results;
    return results.length ? results[results.length - 1].value as string[] : [];
  });
  EpgService.reset();
  vi.mocked(getCachedEpg).mockResolvedValue(null);
});

afterEach(() => vi.useRealTimers());

describe('EpgService programme lookup', () => {
  const ch1 = `${encodeURIComponent('http://a')}::ch1`;

  beforeEach(async () => {
    parseXMLTVMock.mockReturnValue({
      channels: { ch1: { name: 'Alpha', icon: '' } },
      programmes: {
        ch1: [
          prog({ title: 'Past', start: h(-2), stop: h(-1) }),
          prog({ title: 'Now', start: h(-1), stop: h(1) }),
          prog({ title: 'A', start: h(1), stop: h(2) }),
          prog({ title: 'B', start: h(2), stop: h(3) }),
        ],
      },
      tzOffsetMinutes: null,
    });
    await EpgService.load([source('http://a', ['a'])]);
  });

  it('returns the current and capped upcoming programmes', () => {
    expect(EpgService.getNowPlaying(ch1)?.title).toBe('Now');
    expect(EpgService.getUpcoming(ch1, 1).map((item) => item.title)).toEqual(['A']);
    expect(EpgService.getUpcoming(ch1, 0)).toEqual([]);
    expect(EpgService.getProgrammesStartingInRange(ch1, h(-1).getTime(), h(2).getTime())
      .map(item => item.title)).toEqual(['Now', 'A']);
    expect(EpgService.getProgrammesIntersectingRange(ch1, h(0).getTime(), h(1).getTime())
      .map(item => item.title)).toEqual(['Now']);
    expect(EpgService.getProgrammeAtStart(ch1, h(1).getTime())?.title).toBe('A');
  });

  it('returns empty results for an unknown channel', () => {
    expect(EpgService.getNowPlaying('missing')).toBeNull();
    expect(EpgService.getUpcoming('missing')).toEqual([]);
  });

  it('fills only gaps for the selected stream without changing XMLTV or a sibling mapping', () => {
    const ch = channel({ id: 'ch1', playlistIds: ['a'], catchupStreamId: '101' });
    const full = [
      prog({ title: 'Overlap', start: h(-3), stop: h(-1.5) }),
      prog({ title: 'Later', start: h(3), stop: h(4) }),
    ];
    const short = [
      prog({ title: 'Other', start: h(3), stop: h(4) }),
      prog({ title: 'Next', start: h(4), stop: h(5) }),
    ];
    const cached = vi.spyOn(XtreamEpg, 'cached').mockImplementation((item, kind) =>
      item.catchupStreamId === '101' ? {
        programmes: kind === 'full' ? full : short, expiresAt: NOON + 60000, availability: null,
      } : undefined);
    try {
      const id = EpgService.findChannelId(ch, true)!;
      expect(EpgService.getProgrammes(id)?.map(p => p.title)).toEqual(['Past', 'Now', 'A', 'B', 'Later', 'Next']);
      expect(EpgService.getNowPlaying(id)).toBe(EpgService.getNowPlaying(ch1));
      expect(EpgService.findChannelId(ch)).toBe(ch1);
      expect(EpgService.findChannelId({ ...ch, catchupStreamId: '102' }, true)).toBe(ch1);
      expect(EpgService.getProgrammes(ch1)).toHaveLength(4);
      cached.mockReturnValue(undefined);
      expect(EpgService.findChannelId(ch, true)).toBe(ch1);
    } finally {
      cached.mockRestore();
    }
  });

  it('applies a channel correction to JSON without moving the cached archive times', () => {
    const ch = channel({ id: 'ch2', playlistIds: ['b'], catchupStreamId: '102' });
    const programme = prog({ title: 'Shifted', start: h(-2), stop: h(-1) });
    const cached = vi.spyOn(XtreamEpg, 'cached').mockReturnValue({
      programmes: [programme], expiresAt: NOON + 60000, availability: null,
    });
    try {
      channelOverrideMock.mockReturnValue({ epgOffsetDeltaMinutes: 120 });
      const id = EpgService.findChannelId(ch, true)!;
      expect(EpgService.getNowPlaying(id)?.start).toEqual(h(0));
      expect(programme.start).toEqual(h(-2));
      expect(EpgService.getSourceUrl(ch)).toBeNull();
    } finally {
      cached.mockRestore();
    }
  });
});

describe('EpgService multi-source matching', () => {
  it('reports stale manual mappings after rebuilding guide indexes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    parseXMLTVMock.mockReturnValue(parsed('available', 'Alpha', 'Matched'));
    epgChannelIdsMock.mockReturnValue([
      `${encodeURIComponent('http://a')}::missing`,
    ]);

    await EpgService.load([source('http://a', ['a'])]);

    expect(warn).toHaveBeenCalledWith(
      '[EPG]',
      'Saved EPG mappings no longer match loaded guide channels',
      'event=epg.mapping.stale',
      'count=1',
    );
  });

  it('applies a source offset without mutating parsed program times', async () => {
    const data = parsed('a', 'Alpha', 'Shifted');
    const originalStart = data.programmes.a[0].start.getTime();
    parseXMLTVMock.mockReturnValue(data);

    await EpgService.load([{ ...source('http://a', ['a']), offsetMinutes: 60 }]);

    const id = EpgService.findChannelId(channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }));
    expect(EpgService.getProgrammes(id!)![0].start).toEqual(h(0));
    expect(EpgService.getProgrammes(id!)![0].stop).toEqual(h(2));
    expect(data.programmes.a[0].start.getTime()).toBe(originalStart);
  });

  it('overrides a source offset for only the customized playlist channel', async () => {
    parseXMLTVMock.mockReturnValue(parsed('shared', 'Alpha', 'Shifted'));
    const customized = channel({
      id: 'shared',
      name: 'Alpha',
      url: 'http://host/a',
      playlistIds: ['a'],
    });
    const inherited = channel({
      id: 'shared',
      name: 'Alpha',
      url: 'http://host/b',
      playlistIds: ['a'],
    });
    channelOverrideMock.mockImplementation(key =>
      key === channelKey(customized) ? { epgOffsetDeltaMinutes: 60 } : null);

    await EpgService.load([
      { ...source('http://a', ['a']), offsetMinutes: 60 },
    ], [customized, inherited]);

    const customizedId = EpgService.findChannelId(customized);
    const inheritedId = EpgService.findChannelId(inherited);
    expect(customizedId).not.toBe(inheritedId);
    expect(EpgService.getProgrammes(customizedId!)![0].start).toEqual(h(1));
    expect(EpgService.getProgrammes(inheritedId!)![0].start).toEqual(h(0));
    expect(EpgService.getSourceOffsetMinutes(customized)).toBe(60);

    channelOverrideMock.mockImplementation(key =>
      key === channelKey(customized) ? { epgOffsetDeltaMinutes: -30 } : null);
    const updatedId = EpgService.findChannelId(customized);
    expect(EpgService.getProgrammes(updatedId!)![0].start).toEqual(h(-0.5));

    await EpgService.load([
      { ...source('http://a', ['a']), offsetMinutes: 90 },
    ], [customized, inherited]);
    const inheritedSourceChangeId = EpgService.findChannelId(customized);
    expect(EpgService.getProgrammes(inheritedSourceChangeId!)![0].start).toEqual(h(0));
  });

  it('keeps colliding XMLTV ids isolated and uses the channel owning playlist', async () => {
    parseXMLTVMock.mockImplementation((text) => {
      const data = text === 'http://a' ? parsed('shared', 'Alpha', 'From A') : parsed('shared', 'Bravo', 'From B');
      data.channels.shared.icon = text + '/logo';
      return data;
    });

    await EpgService.load([source('http://a', ['a']), source('http://b', ['b'], 'xtream')]);

    const alpha = channel({ id: 'shared', name: 'Alpha', playlistIds: ['a'] });
    const aId = EpgService.findChannelId(alpha);
    const bId = EpgService.findChannelId(channel({ id: 'shared', name: 'Bravo', playlistIds: ['b'] }));
    expect(aId).not.toBe(bId);
    expect(EpgService.getSourceUrl(alpha)).toBe('http://a');
    expect(EpgService.getChannelIcon(alpha)).toBe('http://a/logo');
    expect(EpgService.getNowPlaying(aId!)?.title).toBe('From A');
    expect(EpgService.getNowPlaying(bId!)?.title).toBe('From B');
  });

  it('borrows a missing icon from another applicable guide without switching programs', async () => {
    parseXMLTVMock.mockImplementation(text => {
      const data = parsed('shared', 'Alpha', text === 'http://a' ? 'From A' : 'From B');
      if (text === 'http://b') data.channels.shared.icon = 'http://b/logo';
      return data;
    });
    await EpgService.load([source('http://a', ['p1', 'p2']), source('http://b', ['p1'])]);

    const ch = channel({ id: 'shared', name: 'Alpha', playlistIds: ['p1'] });
    expect(EpgService.getChannelIcon(ch)).toBe('http://b/logo');
    expect(EpgService.getNowPlaying(EpgService.findChannelId(ch)!)?.title).toBe('From A');
    expect(EpgService.getChannelIcon({ ...ch, playlistIds: ['p2'] })).toBe('');

    const mappedId = EpgService.findChannelId(ch)!;
    channelOverrideMock.mockReturnValue({ epgChannelId: mappedId });
    expect(EpgService.getChannelIcon(ch)).toBe('http://b/logo');
    expect(EpgService.getChannelIcon(ch, new Set(['http://b/logo']))).toBe('');
    expect(EpgService.findChannelId(ch)).toBe(mappedId);
  });

  it('falls back to a case-insensitive name match within the owning feed', async () => {
    parseXMLTVMock.mockReturnValue(parsed('epg.5', 'Alpha HD', 'Matched'));
    await EpgService.load([source('http://a', ['a'])]);

    const id = EpgService.findChannelId(channel({ id: 'missing', name: 'alpha hd', playlistIds: ['a'] }));
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Matched');
  });

  it('matches a locally renamed channel through its source name', async () => {
    parseXMLTVMock.mockReturnValue(parsed('epg.6', 'Alpha', 'Matched'));
    await EpgService.load([source('http://a', ['a'])]);

    const id = EpgService.findChannelId(
      channel({ id: 'missing', name: 'My Alpha', sourceName: 'Alpha', playlistIds: ['a'] }));
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Matched');
  });

  it('matches an XMLTV channel through a secondary display name', async () => {
    const data = parsed('epg.7', 'Alpha', 'Matched');
    data.channels['epg.7'].aliases = ['Alpha HD'];
    parseXMLTVMock.mockReturnValue(data);
    await EpgService.load([source('http://a', ['a'])]);

    const id = EpgService.findChannelId(
      channel({ id: '', name: 'alpha hd', playlistIds: ['a'] }));
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Matched');
  });

  it('does not match a channel against an unrelated playlist feed', async () => {
    parseXMLTVMock.mockReturnValue(parsed('same', 'Alpha', 'Wrong source'));
    await EpgService.load([source('http://a', ['a'])]);

    expect(EpgService.findChannelId(channel({ id: 'same', name: 'Alpha', playlistIds: ['b'] }))).toBeNull();
  });

  it('gives a manual feed priority over playlist-owned feeds', async () => {
    parseXMLTVMock.mockImplementation((text) =>
      text === 'http://manual' ? parsed('same', 'Alpha', 'Manual') : parsed('same', 'Alpha', 'Owned'));
    await EpgService.load([
      source('http://manual', [], 'manual'),
      source('http://owned', ['a']),
    ]);

    const id = EpgService.findChannelId(channel({ id: 'same', name: 'Alpha', playlistIds: ['a'] }));
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Manual');
  });

  it('limits a manual feed to its selected playlists', async () => {
    parseXMLTVMock.mockImplementation((text) =>
      text === 'http://manual-a'
        ? parsed('same', 'Alpha', 'Manual A')
        : parsed('same', 'Alpha', 'Manual B'));
    await EpgService.load([
      source('http://manual-a', ['a'], 'manual'),
      source('http://manual-b', ['b'], 'manual'),
    ]);

    const a = EpgService.findChannelId(
      channel({ id: 'same', name: 'Alpha', playlistIds: ['a'] }),
    );
    const b = EpgService.findChannelId(
      channel({ id: 'same', name: 'Alpha', playlistIds: ['b'] }),
    );
    expect(EpgService.getNowPlaying(a!)?.title).toBe('Manual A');
    expect(EpgService.getNowPlaying(b!)?.title).toBe('Manual B');
  });

  it('uses a manual channel mapping before id and name matching', async () => {
    parseXMLTVMock.mockReturnValue(parsed('epg.8', 'Bravo', 'Mapped'));
    const mappedId = `${encodeURIComponent('http://a')}::epg.8`;
    channelOverrideMock.mockReturnValue({ epgChannelId: mappedId });
    epgChannelIdsMock.mockReturnValue([mappedId]);
    const playlistChannel = channel({
      id: 'wrong',
      name: 'Alpha',
      url: 'http://host/a',
      playlistIds: ['a'],
    });

    await EpgService.load([source('http://a', ['a'])], [playlistChannel]);

    const id = EpgService.findChannelId(playlistChannel);
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Mapped');
    expect(vi.mocked(parseXMLTVWithStats).mock.calls[0][1]).toMatchObject({
      channelIds: new Set(['wrong', 'epg.8']),
      retainChannelCatalog: true,
    });
  });

  it('ignores a saved mapping when its source no longer applies to the channel', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    parseXMLTVMock.mockReturnValue(parsed('epg.8', 'Bravo', 'Mapped'));
    const mappedId = `${encodeURIComponent('http://a')}::epg.8`;
    const playlistChannel = channel({
      id: 'wrong',
      name: 'Alpha',
      url: 'http://host/a',
      playlistIds: ['a'],
    });
    channelOverrideMock.mockReturnValue({ epgChannelId: mappedId });
    epgChannelIdsMock.mockReturnValue([mappedId]);
    epgChannelIdsForMock.mockImplementation((keys: ReadonlySet<string>) =>
      keys.has(channelKey(playlistChannel)) ? [mappedId] : []);

    await EpgService.load([
      source('http://a', ['b'], 'manual'),
    ], [playlistChannel]);

    expect(EpgService.findChannelId(playlistChannel)).toBeNull();
    expect(parseXMLTVWithStats).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('collects sparse EPG mappings without per-channel customization lookups', async () => {
    parseXMLTVMock.mockReturnValue(parsed('epg.8', 'Alpha', 'Mapped'));
    const channels = Array.from({ length: 1000 }, (_, index) => channel({
      id: `ch${String(index)}`,
      name: `Channel ${String(index)}`,
      url: `http://host/${String(index)}`,
      playlistIds: ['a'],
    }));

    await EpgService.load([source('http://a', ['a'])], channels);

    expect(epgChannelIdsMock).toHaveBeenCalledTimes(1);
    expect(channelOverrideMock).not.toHaveBeenCalled();
  });

  it('scopes saved mappings to the eligible channels', async () => {
    const mappedId = `${encodeURIComponent('http://a')}::epg.7`;
    const visible = channel({ id: 'a', name: 'Alpha', url: 'http://host/a', playlistIds: ['a'] });
    const hidden = channel({ id: 'b', name: 'Bravo', url: 'http://host/b', playlistIds: ['a'] });
    epgChannelIdsMock.mockReturnValue([mappedId]);
    // Stand in for the real lookup: the mapping belongs to the hidden channel.
    epgChannelIdsForMock.mockImplementation((keys: ReadonlySet<string>) =>
      keys.has(channelKey(hidden)) ? [mappedId] : []);
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Program'));

    // getEpgEligibleChannels() drops the hidden channel before we see it.
    await EpgService.load([source('http://a', ['a'])], [visible]);

    const scoped = epgChannelIdsForMock.mock.calls[0][0];
    expect(scoped.has(channelKey(visible))).toBe(true);
    expect(scoped.has(channelKey(hidden))).toBe(false);
    const options = vi.mocked(parseXMLTVWithStats).mock.calls[0][1] as {
      channelIds: Set<string>;
    };
    expect([...options.channelIds]).toEqual(['a']);
  });

  it('skips a reload when the eligible channels and mappings are unchanged', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Program'));
    const channels = [channel({
      id: 'a', name: 'Alpha', url: 'http://host/a', playlistIds: ['a'],
    })];
    await EpgService.load([source('http://a', ['a'])], channels);
    expect(vi.mocked(parseXMLTVWithStats)).toHaveBeenCalledTimes(1);

    // Entering edit mode rebuilds the array without changing the selection.
    await EpgService.load([source('http://a', ['a'])], channels.slice());

    expect(vi.mocked(parseXMLTVWithStats)).toHaveBeenCalledTimes(1);
    expect(getCachedEpg).toHaveBeenCalledTimes(1);
  });

  it('lets go of the previous channel list when a reload is skipped', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Program'));
    const channels = [channel({
      id: 'a', name: 'Alpha', url: 'http://host/a', playlistIds: ['a'],
    })];
    await EpgService.load([source('http://a', ['a'])], channels);
    const refreshed = channels.map(ch => ({ ...ch }));

    await EpgService.load([source('http://a', ['a'])], refreshed);

    const applied = (EpgService as unknown as {
      applied: { memo: { channels: Channel[] | null } } | null;
    }).applied;
    expect(applied?.memo.channels).toBe(refreshed);
    expect(vi.mocked(parseXMLTVWithStats)).toHaveBeenCalledTimes(1);
  });

  it('skips a reload after a restore that left a source idle', async () => {
    vi.mocked(getCachedEpg).mockImplementation(async url => (url === 'http://a'
      ? { url, timestamp: NOON, data: parsed('c0', 'Ch 0', 'Cached') }
      : null));
    const channels = Array.from({ length: 5000 }, (_, i) =>
      channel({ id: `c${String(i)}`, name: `Ch ${String(i)}`, playlistIds: ['a'] }));
    const sources = [source('http://a', ['a']), source('http://b', ['b'])];
    await EpgService.restoreCached(sources, channels);
    expect(getCachedEpg).toHaveBeenCalledTimes(1);

    await EpgService.load(sources, channels.slice());

    expect(getCachedEpg).toHaveBeenCalledTimes(1);
    expect(fetchAndParseXMLTVMock).not.toHaveBeenCalled();
  });

  it('reloads a source the restore never filtered after a rename in place', async () => {
    vi.mocked(getCachedEpg).mockImplementation(async url => (url === 'http://a'
      ? { url, timestamp: NOON, data: parsed('c0', 'Ch 0', 'Cached') }
      : null));
    const channels = Array.from({ length: 5000 }, (_, i) =>
      channel({ id: `c${String(i)}`, name: `Ch ${String(i)}`, playlistIds: ['a'] }));
    const renamed = channel({ name: 'Alpha', playlistIds: ['b'] });
    channels.push(renamed);
    const sources = [source('http://a', ['a']), source('http://b', ['b'])];
    await EpgService.restoreCached(sources, channels);
    expect(fetchAndParseXMLTVMock).not.toHaveBeenCalled();

    renamed.name = 'Bravo';
    parseXMLTVMock.mockReturnValue(parsed('x', 'Bravo', 'Program'));
    await EpgService.load(sources, channels.slice());

    expect(fetchAndParseXMLTVMock)
      .toHaveBeenCalledWith('http://b', expect.any(Number), expect.anything(), true, expect.anything());
  });

  it('never runs two XMLTV loads at once', async () => {
    let resolveFetch: (value: string) => void = () => undefined;
    fetchXmlMock.mockImplementationOnce(() =>
      new Promise(resolve => { resolveFetch = resolve; }));
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Program'));
    const alpha = channel({ id: 'a', name: 'Alpha', url: 'http://host/a', playlistIds: ['a'] });
    const bravo = channel({ id: 'b', name: 'Bravo', url: 'http://host/b', playlistIds: ['a'] });

    const first = EpgService.load([source('http://a', ['a'])], [alpha]);
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchXmlMock).toHaveBeenCalledTimes(1);

    // A visibility edit landing mid-load would otherwise start a second
    // download and parse, holding two full sets of programmes at once.
    const second = EpgService.load([source('http://a', ['a'])], [alpha, bravo]);
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchXmlMock).toHaveBeenCalledTimes(1);

    resolveFetch('xml');
    await first;
    await second;
    expect(fetchXmlMock).toHaveBeenCalledTimes(2);
  });

  it('queues a guide refresh behind an in-flight load', async () => {
    let resolveFetch: (value: string) => void = () => undefined;
    fetchXmlMock.mockImplementationOnce(() =>
      new Promise(resolve => { resolveFetch = resolve; }));
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Program'));
    const alpha = channel({
      id: 'a', name: 'Alpha', url: 'http://host/a', playlistIds: ['a'],
    });

    const loading = EpgService.load([source('http://a', ['a'])], [alpha]);
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchXmlMock).toHaveBeenCalledTimes(1);

    // Opening the Guide mid-load calls refresh(), which would otherwise see
    // no source state yet and start a second download and parse.
    const refreshing = EpgService.refresh();
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchXmlMock).toHaveBeenCalledTimes(1);

    resolveFetch('xml');
    await loading;
    await refreshing;

    // By the time it runs the source is loaded and fresh, so it refetches
    // nothing rather than repeating the work queued ahead of it.
    expect(fetchXmlMock).toHaveBeenCalledTimes(1);
  });

  it('lists searchable mapping candidates only from eligible feeds', async () => {
    parseXMLTVMock.mockImplementation((text) =>
      text === 'http://a'
        ? parsed('epg.9', 'Alpha Guide', 'A')
        : parsed('epg.10', 'Alpha Other', 'B'));
    const playlistChannel = channel({
      name: 'Alpha',
      url: 'http://host/a',
      playlistIds: ['a'],
    });
    await EpgService.load([
      source('http://a', ['a']),
      source('http://b', ['b']),
    ], [playlistChannel]);

    expect(EpgService.getLocalMappingCandidates(playlistChannel, 'guide')).toEqual([{
      id: `${encodeURIComponent('http://a')}::epg.9`,
      channelId: 'epg.9',
      name: 'Alpha Guide',
      sourceName: 'EPG 1',
    }]);
  });

  it('keeps the selected mapping visible when it does not match the search', async () => {
    parseXMLTVMock.mockReturnValue(parsed('epg.9', 'Bravo Guide', 'A'));
    const mappedId = `${encodeURIComponent('http://a')}::epg.9`;
    channelOverrideMock.mockReturnValue({ epgChannelId: mappedId });
    const playlistChannel = channel({
      name: 'Alpha',
      url: 'http://host/a',
      playlistIds: ['a'],
    });
    await EpgService.load([source('http://a', ['a'])], [playlistChannel]);

    expect(EpgService.getLocalMappingCandidates(playlistChannel, 'Alpha')).toEqual([{
      id: mappedId,
      channelId: 'epg.9',
      name: 'Bravo Guide',
      sourceName: 'EPG 1',
    }]);
  });

  it('returns the complete candidate catalog when no limit is requested', async () => {
    const data = parsed('epg.0', 'Guide 000', 'A');
    for (let index = 1; index < 80; index++) {
      data.channels[`epg.${String(index)}`] = {
        name: `Guide ${String(index).padStart(3, '0')}`,
        icon: '',
      };
    }
    parseXMLTVMock.mockReturnValue(data);
    const playlistChannel = channel({
      name: 'Alpha',
      url: 'http://host/a',
      playlistIds: ['a'],
    });
    await EpgService.load([source('http://a', ['a'])], [playlistChannel]);

    expect(EpgService.getLocalMappingCandidates(playlistChannel, '')).toHaveLength(80);
    expect(EpgService.getLocalMappingCandidates(playlistChannel, '', 50)).toHaveLength(50);
  });
});

describe('EpgService guide lookups', () => {
  const keyOf = (url: string, id: string) => `${encodeURIComponent(url)}::${id}`;

  it('publishes a load without reading every guide channel', async () => {
    const data = parsed('a', 'Alpha', 'Now');
    let reads = 0;
    Object.defineProperty(data.programmes, 'other', {
      enumerable: true,
      get: () => {
        reads++;
        return [prog({ title: 'Other', start: h(-1), stop: h(1) })];
      },
    });
    parseXMLTVMock.mockReturnValue(data);
    await EpgService.load([source('http://a', ['a'])]);
    const before = reads;

    const id = EpgService.findChannelId(channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }));
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Now');
    expect(reads).toBe(before);
    expect(EpgService.getProgrammes(keyOf('http://a', 'other'))![0].title).toBe('Other');
    expect(reads).toBe(before + 1);
  });

  it('shifts a source offset once and serves that same copy everywhere', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Shifted'));
    await EpgService.load([{ ...source('http://a', ['a']), offsetMinutes: 60 }]);

    const id = keyOf('http://a', 'a');
    const shifted = EpgService.getProgrammes(id);
    expect(shifted?.[0].start).toEqual(h(0));
    expect(EpgService.getProgrammes(id)).toBe(shifted);
  });

  describe('channel lookup cache', () => {
    const SIZE = CONFIG.EPG.CHANNEL_LOOKUP_CACHE_SIZE;
    const COUNT = SIZE + 20;
    const cached = () => (EpgService as unknown as { lookups: Map<string, unknown> }).lookups;

    function wideGuide(): ParsedEpg {
      const data: ParsedEpg = { channels: {}, programmes: {}, tzOffsetMinutes: null };
      for (let i = 0; i < COUNT; i++) {
        data.channels[`ch${String(i)}`] = { name: `Channel ${String(i)}`, icon: '' };
        data.programmes[`ch${String(i)}`] = [
          prog({ title: `Now ${String(i)}`, start: h(-1), stop: h(1) }),
          prog({ title: `Next ${String(i)}`, start: h(1), stop: h(2) }),
        ];
      }
      return data;
    }
    const id = (i: number) => keyOf('http://a', `ch${String(i)}`);

    it('keeps at most its size of channels and answers an evicted one again', async () => {
      parseXMLTVMock.mockReturnValue(wideGuide());
      await EpgService.load([{ ...source('http://a', ['a']), offsetMinutes: 60 }]);

      for (let i = 0; i < COUNT; i++) EpgService.getNowPlaying(id(i));

      expect(cached().size).toBe(SIZE);
      expect(EpgService.getNowPlaying(id(0))).toMatchObject({ title: 'Now 0', start: h(0), stop: h(2) });
      expect(EpgService.getUpcoming(id(0), 1)[0]).toMatchObject({ title: 'Next 0', start: h(2) });
      expect(cached().size).toBe(SIZE);
    });

    it('keeps a channel in use, with the same programmes, while others come and go', async () => {
      parseXMLTVMock.mockReturnValue(wideGuide());
      await EpgService.load([{ ...source('http://a', ['a']), offsetMinutes: 60 }]);
      const hot = id(COUNT - 1);
      const programmes = EpgService.getProgrammes(hot);
      const now = EpgService.getNowPlaying(hot);

      for (let i = 0; i < COUNT - 1; i++) {
        EpgService.getNowPlaying(id(i));
        if (i % 50 === 0) EpgService.getNowPlaying(hot);
      }

      expect(EpgService.getProgrammes(hot)).toBe(programmes);
      expect(EpgService.getNowPlaying(hot)).toBe(now);
    });

    it('walks the whole guide without caching it or displacing a channel in use', async () => {
      parseXMLTVMock.mockReturnValue(wideGuide());
      await EpgService.load([{ ...source('http://a', ['a']), offsetMinutes: 60 }]);
      const hot = id(0);
      const programmes = EpgService.getProgrammes(hot);

      for (let i = 1; i < COUNT; i++) {
        expect(EpgService.scanProgrammes(id(i))?.[0]).toMatchObject({ title: `Now ${String(i)}`, start: h(0) });
      }

      expect(cached().size).toBe(1);
      expect(EpgService.scanProgrammes(hot)).toBe(programmes);
      expect(EpgService.getProgrammes(hot)).toBe(programmes);
      const unshifted = EpgService.getUnshiftedProgrammes(id(1))!;
      expect(unshifted.offsetMs).toBe(60 * 60_000);
      expect(unshifted.programmes[0]).toMatchObject({ title: 'Now 1', start: h(-1) });
      expect(EpgService.getUnshiftedProgrammes(id(1))!.programmes).toBe(unshifted.programmes);
      expect(cached().size).toBe(1);
    });

    it('rebuilds a per-channel offset channel evicted from the cache', async () => {
      parseXMLTVMock.mockReturnValue(wideGuide());
      const customized = channel({ id: 'ch0', name: 'Channel 0', url: 'http://host/a', playlistIds: ['a'] });
      channelOverrideMock.mockImplementation(key =>
        key === channelKey(customized) ? { epgOffsetDeltaMinutes: -30 } : null);
      await EpgService.load([{ ...source('http://a', ['a']), offsetMinutes: 60 }], [customized]);
      const derived = EpgService.findChannelId(customized)!;
      expect(EpgService.getNowPlaying(derived)).toMatchObject({ title: 'Now 0', start: h(-0.5) });

      for (let i = 1; i < COUNT; i++) EpgService.getNowPlaying(id(i));

      expect(cached().has(derived)).toBe(false);
      expect(EpgService.findChannelId(customized)).toBe(derived);
      expect(EpgService.getNowPlaying(derived)).toMatchObject({ title: 'Now 0', start: h(-0.5), stop: h(1.5) });
      expect(EpgService.getProgrammeAtStart(derived, h(1.5).getTime())?.title).toBe('Next 0');
      expect(cached().size).toBe(SIZE);
    });
  });

  it('serves a refreshed guide instead of the shifted copy of the old one', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Old'));
    await EpgService.load([{ ...source('http://a', ['a']), offsetMinutes: 60 }]);
    const id = keyOf('http://a', 'a');
    expect(EpgService.getProgrammes(id)?.[0].title).toBe('Old');
    vi.setSystemTime(NOON + CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS);
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'New'));

    await EpgService.refresh();

    expect(EpgService.getProgrammes(id)?.[0].title).toBe('New');
    expect(EpgService.getProgrammes(id)?.[0].start).toEqual(h(0));
  });

  it('finds no guide channel under a built-in property name', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Now'));
    await EpgService.load([source('http://a', ['a'])]);

    expect(EpgService.getProgrammes(keyOf('http://a', 'constructor'))).toBeNull();
    expect(EpgService.findChannelId(channel({
      id: 'constructor',
      name: 'Bravo',
      playlistIds: ['a'],
    }))).toBeNull();
  });

  it('spans every source, its offset, and per-channel offsets in the start range', async () => {
    const alpha = parsed('a', 'Alpha', 'A');
    alpha.programmes.a.push(prog({ title: 'Late', start: h(4), stop: h(5) }));
    const bravoGuide = parsed('b', 'Bravo', 'B');
    bravoGuide.programmes.b = [prog({ title: 'B', start: h(2), stop: h(3) })];
    parseXMLTVMock.mockImplementation((xml: string) => xml === 'http://a' ? alpha : bravoGuide);
    const bravo = channel({ id: 'b', name: 'Bravo', url: 'http://host/b', playlistIds: ['b'] });
    channelOverrideMock.mockImplementation(key =>
      key === channelKey(bravo) ? { epgOffsetDeltaMinutes: -180 } : null);
    await EpgService.load([
      { ...source('http://a', ['a']), offsetMinutes: 60 },
      source('http://b', ['b']),
    ], [channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }), bravo]);

    expect(EpgService.getProgrammeStartRange())
      .toEqual({ min: h(0).getTime(), max: h(5).getTime() });
    EpgService.findChannelId(bravo);
    expect(EpgService.getProgrammeStartRange())
      .toEqual({ min: h(-1).getTime(), max: h(5).getTime() });
  });
});

describe('EpgService cache and refresh', () => {
  it('serializes gated guide restores even for non-Xtream sources', async () => {
    vi.useRealTimers();
    let active = 0;
    let concurrent = 0;
    vi.mocked(getCachedEpg).mockImplementation(async () => {
      concurrent = Math.max(concurrent, ++active);
      await new Promise(resolve => setTimeout(resolve, 0));
      active--;
      return null;
    });
    const sources = [source('http://a', ['a']), source('http://b', ['b'])];
    await EpgService.restoreCached(sources, undefined, undefined, async () => {});
    expect(concurrent).toBe(1);
    expect(getCachedEpg).toHaveBeenCalledTimes(2);
  });

  it('rechecks playback between automatic guide sources and drops a superseded restore', async () => {
    let checks = 0;
    const sources = [source('http://a', ['a'], 'xtream'), source('http://b', ['b'], 'xtream')];
    await EpgService.restoreCached(sources, undefined, undefined, async () => {
      if (++checks === 2) EpgService.reset();
    });
    expect(checks).toBe(2);
    expect(getCachedEpg).toHaveBeenCalledTimes(1);
  });

  it('checks playback again before rebuilding the guide after an automatic playlist refresh', async () => {
    const gate = vi.fn(async () => { EpgService.cancelPending(); });
    await EpgService.load([source('http://a', ['a'], 'xtream')], undefined, undefined, gate);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(getCachedEpg).not.toHaveBeenCalled();
    expect(parseXMLTVMock).not.toHaveBeenCalled();
  });

  it('holds automatic XMLTV work until stable playback but lets an explicit refresh through', async () => {
    await EpgService.restoreCached([source('http://a', ['a'], 'xtream')]);
    const gate = vi.fn(async () => { EpgService.cancelPending(); });
    await EpgService.refresh(undefined, true, gate);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(parseXMLTVMock).not.toHaveBeenCalled();
    await EpgService.refresh(undefined, true);
    expect(parseXMLTVMock).toHaveBeenCalledTimes(1);
  });

  it('drops a queued restore that a reset overtook while it waited', async () => {
    vi.mocked(getCachedEpg).mockResolvedValue({
      url: 'http://a',
      timestamp: NOON,
      data: parsed('a', 'Alpha', 'Cached'),
    });
    let paint: () => void = () => undefined;
    const restored = EpgService.restoreCached(
      [source('http://a', ['a'])],
      undefined,
      new Promise<void>((resolve) => { paint = resolve; }),
    );
    EpgService.reset();
    paint();
    await restored;

    expect(getCachedEpg).not.toHaveBeenCalled();
    expect(EpgService.findChannelId(channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] })))
      .toBeNull();
  });

  it('settles a failed restore, so its caller still starts refreshes', async () => {
    epgChannelIdsMock.mockImplementationOnce(() => { throw new Error('broken'); });

    await expect(EpgService.restoreCached([source('http://a', ['a'])])).resolves.toBeUndefined();
  });

  it('restores cached data without starting a network refresh', async () => {
    vi.mocked(getCachedEpg).mockResolvedValue({
      url: 'http://a',
      timestamp: NOON,
      data: parsed('a', 'Alpha', 'Cached'),
    });

    await EpgService.restoreCached([source('http://a', ['a'])]);

    expect(fetchXmlMock).not.toHaveBeenCalled();
    const id = EpgService.findChannelId(
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
    );
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Cached');
  });

  it('serves a compact cached guide with its offsets without building every channel', async () => {
    const plain: ParsedEpg = {
      channels: { a: { name: 'Alpha', icon: '' }, b: { name: 'Bravo', icon: '' } },
      programmes: {
        a: [
          prog({ title: 'Now', start: h(-1), stop: h(1) }),
          prog({ title: 'Next', start: h(1), stop: h(2), catchupId: 'p2' }),
        ],
        b: [prog({ title: 'Other', start: h(-1), stop: h(1) })],
      },
      channelCatalogComplete: true,
      tzOffsetMinutes: null,
    };
    const data = await unpackEpgSliced(packEpg(plain), async () => undefined, 1000);
    const builds = vi.spyOn(CompactProgrammes.prototype, 'list');
    vi.mocked(getCachedEpg).mockResolvedValue({
      url: 'http://a',
      timestamp: NOON,
      data,
      filter: { ids: ['a'], names: ['alpha'], catchupIds: ['a'], catchupNames: ['alpha'] },
    });
    const alpha = channel({ id: 'a', name: 'Alpha', url: 'http://host/a', playlistIds: ['a'], catchup: 'append', catchupSource: '?id={catchup-id}' });
    const shifted = channel({ ...alpha, url: 'http://host/b' });
    channelOverrideMock.mockImplementation(key =>
      key === channelKey(shifted) ? { epgOffsetDeltaMinutes: 30 } : null);

    await EpgService.restoreCached([{ ...source('http://a', ['a']), offsetMinutes: 60 }], [alpha, shifted]);
    expect(builds).not.toHaveBeenCalled();
    const id = EpgService.findChannelId(alpha)!;
    expect(EpgService.getNowPlaying(id)).toMatchObject({ title: 'Now', start: h(0), stop: h(2) });
    expect(builds).toHaveBeenCalledTimes(1);
    builds.mockRestore();
    expect(EpgService.getProgrammes(id)).toBe(EpgService.getProgrammes(id));
    expect(EpgService.getProgrammeAtStart(id, h(2).getTime())?.catchupId).toBe('p2');
    expect(EpgService.getUnshiftedProgrammes(id)).toMatchObject({
      offsetMs: 60 * 60_000,
      programmes: [{ title: 'Now', start: h(-1) }, { title: 'Next', start: h(1) }],
    });
    const derived = EpgService.findChannelId(shifted)!;
    expect(EpgService.getProgrammeAt(derived, h(1).getTime())).toMatchObject({ title: 'Now', start: h(0.5) });
    expect(EpgService.programmeShiftMinutes(derived)).toBe(90);
    expect(EpgService.getProgrammeStartRange()).toEqual({ min: h(0).getTime(), max: h(2.5).getTime() });
    expect(EpgService.catchupIdsKnown(alpha)).toBe(true);
    // Narrowed to the filter's channel, and written back without the other.
    expect(EpgService.getProgrammes(`${encodeURIComponent('http://a')}::b`)).toBeNull();
    const written = vi.mocked(setCachedEpg).mock.calls[0][1];
    expect(Object.keys(written.programmes)).toEqual(['a']);
    const expected = packEpg({ channels: {}, programmes: { a: plain.programmes.a } });
    expect(packEpg(written)).toMatchObject({ programmes: expected.programmes, catchupIds: expected.catchupIds });
  });

  it('locates restored and freshly cached programmes in the epg-cache', async () => {
    vi.mocked(getCachedEpg).mockResolvedValueOnce({
      url: 'http://a',
      timestamp: NOON,
      data: parsed('a', 'Alpha', 'Cached'),
    });
    await EpgService.restoreCached([source('http://a', ['a'])]);
    const id = EpgService.findChannelId(
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
    )!;
    expect(EpgService.programmeCacheOrigin(id))
      .toEqual({ url: 'http://a', id: 'a', timestamp: NOON });
    const shiftedChannel = channel({ id: 'a', name: 'Alpha', url: 'http://host/s', playlistIds: ['a'] });
    channelOverrideMock.mockImplementation(key =>
      key === channelKey(shiftedChannel) ? { epgOffsetDeltaMinutes: 30 } : null);
    const shiftedId = EpgService.findChannelId(shiftedChannel)!;
    expect(shiftedId).not.toBe(id);
    expect(EpgService.programmeCacheOrigin(shiftedId))
      .toEqual({ url: 'http://a', id: 'a', timestamp: NOON });
    channelOverrideMock.mockReturnValue(null);

    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));
    vi.mocked(setCachedEpg).mockResolvedValueOnce(null);
    await EpgService.refresh(undefined, true);
    expect(EpgService.programmeCacheOrigin(id)).toBeNull();
    expect(EpgService.getProgrammeCacheRecords()).toEqual([]);

    await EpgService.refresh(undefined, true);
    const stored = vi.mocked(setCachedEpg).mock.lastCall!;
    expect(EpgService.programmeCacheOrigin(id))
      .toEqual({ url: 'http://a', id: 'a', timestamp: stored[3] });
    expect(EpgService.getProgrammeCacheRecords()).toEqual([{ url: 'http://a', timestamp: stored[3] }]);
  });

  it('serves a cached guide by the age of the last refresh that found it unchanged', async () => {
    vi.mocked(getCachedEpg).mockResolvedValue({
      url: 'http://a',
      timestamp: NOON - 7 * 3600_000,
      refreshedAt: NOON - 3600_000,
      data: parsed('a', 'Alpha', 'Cached'),
    });

    await EpgService.load([source('http://a', ['a'])]);

    expect(fetchXmlMock).not.toHaveBeenCalled();
    expect(setCachedEpg).not.toHaveBeenCalled();
  });

  it('keeps the cached version of a guide a refresh repeats', async () => {
    vi.mocked(getCachedEpg).mockResolvedValueOnce({
      url: 'http://a',
      timestamp: NOON - 1000,
      data: parsed('a', 'Alpha', 'Cached'),
    });
    await EpgService.restoreCached([source('http://a', ['a'])]);
    const id = EpgService.findChannelId(channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }))!;

    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Cached'));
    vi.mocked(setCachedEpg).mockImplementationOnce(async () => NOON - 1000);
    await EpgService.refresh(undefined, true);
    expect(vi.mocked(setCachedEpg).mock.lastCall![5]).toEqual({ unchangedFrom: NOON - 1000 });
    expect(EpgService.programmeCacheOrigin(id)).toEqual({ url: 'http://a', id: 'a', timestamp: NOON - 1000 });

    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));
    await EpgService.refresh(undefined, true);
    expect(vi.mocked(setCachedEpg).mock.lastCall![5]).toEqual({ unchangedFrom: undefined });
    expect(EpgService.programmeCacheOrigin(id)?.timestamp).toBe(NOON);
  });

  it('announces a fetched guide once its cache record is stored', async () => {
    await EpgService.restoreCached([source('http://a', ['a'])]);
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));
    let finishWrite: (version: number | null) => void = () => undefined;
    vi.mocked(setCachedEpg).mockImplementationOnce(() =>
      new Promise((resolve) => { finishWrite = resolve; }));
    const records: Array<Array<{ url: string; timestamp: number }>> = [];
    const stop = onEpgCacheWritten(() => records.push(EpgService.getProgrammeCacheRecords()));
    let published = false;
    try {
      const refreshed = EpgService.refresh(() => { published = true; }, true);
      await vi.waitFor(() => expect(setCachedEpg).toHaveBeenCalled());
      expect(published).toBe(true);
      expect(records).toEqual([]);

      finishWrite(vi.mocked(setCachedEpg).mock.lastCall![3]!);
      await refreshed;
      const stored = vi.mocked(setCachedEpg).mock.lastCall!;
      expect(records).toEqual([[{ url: 'http://a', timestamp: stored[3] }]]);
    } finally {
      stop();
    }
  });

  it('queues refresh behind cache restoration', async () => {
    let resolveCache: (value: Awaited<ReturnType<typeof getCachedEpg>>) => void =
      () => undefined;
    vi.mocked(getCachedEpg).mockImplementationOnce(() =>
      new Promise(resolve => { resolveCache = resolve; }));

    const restoring = EpgService.restoreCached([source('http://a', ['a'])]);
    await Promise.resolve();
    const refreshing = EpgService.refresh();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchXmlMock).not.toHaveBeenCalled();

    resolveCache({
      url: 'http://a',
      timestamp: NOON,
      data: parsed('a', 'Alpha', 'Cached'),
    });
    await restoring;
    await refreshing;

    expect(fetchXmlMock).not.toHaveBeenCalled();
  });

  it('refreshes when a missing cache replaces fresh in-memory data', async () => {
    vi.mocked(getCachedEpg).mockResolvedValueOnce({
      url: 'http://a',
      timestamp: NOON,
      data: parsed('a', 'Alpha', 'Old'),
    });
    await EpgService.restoreCached([source('http://a', ['a'])]);

    vi.mocked(getCachedEpg).mockResolvedValueOnce(null);
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));
    await EpgService.restoreCached([source('http://a', ['a'])]);
    await EpgService.refresh();

    expect(fetchXmlMock).toHaveBeenCalledTimes(1);
    const id = EpgService.findChannelId(
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
    );
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Fresh');
  });

  it('loads every feed from its independent URL cache', async () => {
    vi.mocked(getCachedEpg).mockImplementation(async (url) => ({
      url,
      timestamp: NOON,
      data: parsed('same', url, url),
    }));

    await EpgService.load([source('http://a', ['a']), source('http://b', ['b'])]);

    expect(getCachedEpg).toHaveBeenCalledWith('http://a');
    expect(getCachedEpg).toHaveBeenCalledWith('http://b');
    expect(fetchXmlMock).not.toHaveBeenCalled();
  });

  it('refreshes a cache that predates timezone capture', async () => {
    const stale = { channels: {}, programmes: {} } as ParsedEpg;
    vi.mocked(getCachedEpg).mockResolvedValue({ url: 'http://a', timestamp: NOON, data: stale });
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh', 480));

    await EpgService.load([source('http://a', ['a'])]);

    expect(fetchXmlMock).toHaveBeenCalledWith('http://a', expect.any(Number));
    expect(EpgService.tzOffsetMinutes).toBe(480);
  });

  it('keeps stale cached programmes when their refresh fails', async () => {
    vi.mocked(getCachedEpg).mockResolvedValue({
      url: 'http://a',
      timestamp: NOON - 24 * 3600_000,
      data: parsed('a', 'Alpha', 'Cached'),
    });
    fetchXmlMock.mockRejectedValue(new Error('down'));

    await EpgService.load([source('http://a', ['a'])]);

    const id = EpgService.findChannelId(channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }));
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Cached');
  });

  it('publishes stale cached programmes while their refresh is in flight', async () => {
    let resolveFetch!: (value: string) => void;
    vi.mocked(getCachedEpg).mockResolvedValue({
      url: 'http://a',
      timestamp: NOON - 24 * 3600_000,
      data: parsed('a', 'Alpha', 'Cached'),
    });
    fetchXmlMock.mockImplementationOnce(() =>
      new Promise(resolve => { resolveFetch = resolve; }));
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));
    const onDataPublished = vi.fn();

    const loading = EpgService.load(
      [source('http://a', ['a'])],
      undefined,
      onDataPublished,
    );
    await flushMicrotasks();

    expect(fetchXmlMock).toHaveBeenCalled();
    expect(onDataPublished).toHaveBeenCalledTimes(1);
    const cachedId = EpgService.findChannelId(
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
    );
    expect(EpgService.getNowPlaying(cachedId!)?.title).toBe('Cached');

    resolveFetch('xml');
    await loading;

    const freshId = EpgService.findChannelId(
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
    );
    expect(EpgService.getNowPlaying(freshId!)?.title).toBe('Fresh');
    expect(onDataPublished).toHaveBeenCalledTimes(2);
  });

  it('publishes fetched programmes before their cache write completes', async () => {
    let resolveCacheWrite!: (version: number | null) => void;
    let markCacheWriteStarted!: () => void;
    const cacheWriteStarted = new Promise<void>(resolve => {
      markCacheWriteStarted = resolve;
    });
    vi.mocked(setCachedEpg).mockImplementationOnce(() => {
      markCacheWriteStarted();
      return new Promise(resolve => { resolveCacheWrite = resolve; });
    });
    fetchXmlMock.mockResolvedValue('xml');
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));
    const onDataPublished = vi.fn();

    const loading = EpgService.load(
      [source('http://a', ['a'])],
      undefined,
      onDataPublished,
    );
    await cacheWriteStarted;

    expect(setCachedEpg).toHaveBeenCalled();
    expect(onDataPublished).toHaveBeenCalledTimes(1);
    const id = EpgService.findChannelId(
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
    );
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Fresh');

    resolveCacheWrite(vi.mocked(setCachedEpg).mock.lastCall![3]!);
    await loading;
  });

  it('does not cache a feed with zero programmes', async () => {
    parseXMLTVMock.mockReturnValue({
      channels: { a: { name: 'Alpha', icon: '' } },
      programmes: {},
      tzOffsetMinutes: null,
    });

    await EpgService.load([source('http://a', ['a'])]);

    expect(setCachedEpg).not.toHaveBeenCalled();
    expect(EpgService.loaded).toBe(true);
  });

  it('keeps a successful feed when another feed fails', async () => {
    fetchXmlMock.mockImplementation(async (url) => {
      if (url === 'http://b') throw new Error('down');
      return url;
    });
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Available'));

    await EpgService.load([source('http://a', ['a']), source('http://b', ['b'])]);

    const id = EpgService.findChannelId(channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }));
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Available');
  });
});

describe('EpgService.reset', () => {
  it('clears merged data and loaded state', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Program'));
    await EpgService.load([source('http://a', ['a'])]);
    const guideRevision = EpgService.guideRevision;

    EpgService.reset();

    expect(EpgService.guideRevision).not.toBe(guideRevision);
    expect(EpgService.getProgrammeStartRange()).toBeNull();
    expect(EpgService.findChannelId(channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] })))
      .toBeNull();
    expect(EpgService.loaded).toBe(false);
  });

  it('ignores an in-flight load that completes after reset', async () => {
    let resolveFetch!: (value: string) => void;
    fetchXmlMock.mockImplementationOnce(() =>
      new Promise(resolve => { resolveFetch = resolve; }));
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Program'));
    const loading = EpgService.load([source('http://a', ['a'])]);
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchXmlMock).toHaveBeenCalled();

    EpgService.reset();
    resolveFetch('xml');
    await loading;

    expect(EpgService.getProgrammeStartRange()).toBeNull();
    expect(EpgService.findChannelId(channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] })))
      .toBeNull();
    expect(EpgService.loaded).toBe(false);
  });
});

// Regression: a switch's guide waited behind the old sources' download.
describe('EpgService.cancelPending', () => {
  it('stops an in-flight fetch and a queued job so the next sources load at once', async () => {
    let stalled: AbortSignal | undefined;
    fetchAndParseXMLTVMock.mockImplementationOnce((
      _url: string, _timeout: number, _options: unknown, _hold: boolean, signal?: AbortSignal,
    ) => new Promise((_, reject) => {
      stalled = signal;
      signal?.addEventListener('abort', () => reject(new Error('cancelled')));
    }));
    fetchXmlMock.mockImplementation(async url => url);
    parseXMLTVMock.mockReturnValue(parsed('b', 'Bravo', 'Program'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const oldLoad = EpgService.load([source('http://a', ['a'])]);
    const oldRefresh = EpgService.refresh(undefined, true);
    await vi.waitFor(() => expect(stalled).toBeDefined());

    EpgService.cancelPending();
    await EpgService.load([source('http://b', ['b'])]);
    await Promise.all([oldLoad, oldRefresh]);

    expect(stalled?.aborted).toBe(true);
    expect(fetchAndParseXMLTVMock.mock.calls.map(([url]) => url as string)).toEqual(['http://a', 'http://b']);
    expect(EpgService.getNowPlaying(`${encodeURIComponent('http://b')}::b`)?.title).toBe('Program');
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('EpgService channel pre-filter', () => {
  it('reads each Live text column once to build the filter and its cache key', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Program'));
    const id = vi.fn(() => 'a');
    const name = vi.fn(() => 'Alpha');
    const row = Object.defineProperties(channel({ playlistIds: ['a'] }), {
      id: { get: id }, name: { get: name },
    });
    // The first channel also answers the idle-source check.
    await EpgService.load([source('http://a', ['a'])], [channel({ id: 'b', playlistIds: ['a'] }), row]);
    expect(id).toHaveBeenCalledTimes(1);
    expect(name).toHaveBeenCalledTimes(1);
  });

  it('parses only the channels the source serves, by id and source name', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Program'));

    await EpgService.load([source('http://a', ['a']), source('http://b', ['b'])], [
      channel({ id: 'a', name: 'My Alpha', sourceName: 'Alpha', playlistIds: ['a'] }),
      channel({ id: 'b', name: 'Bravo', playlistIds: ['b'] }),
    ]);

    const options = vi.mocked(parseXMLTVWithStats).mock.calls
      .find(call => call[0] === 'http://a')?.[1] as
      { channelIds: Set<string>; channelNames: Set<string> };
    expect([...options.channelIds]).toEqual(['a']);
    expect([...options.channelNames].sort()).toEqual(['alpha', 'my alpha']);
  });

  it('yields between slices while filtering a large playlist', async () => {
    parseXMLTVMock.mockReturnValue(parsed('c0', 'Alpha', 'Program'));
    const channels = Array.from({ length: 6000 }, (_, i) =>
      channel({ id: `c${String(i)}`, name: `Ch ${String(i)}`, playlistIds: ['a'] }));
    let clock = NOON;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 5));
    try {
      const loading = EpgService.load([source('http://a', ['a'])], channels);
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchAndParseXMLTVMock).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      await vi.runAllTimersAsync();
      await loading;
    } finally {
      now.mockRestore();
    }

    const options = vi.mocked(parseXMLTVWithStats).mock.calls[0][1] as
      { channelIds: Set<string>; channelNames: Set<string> };
    expect(options.channelIds.size).toBe(6000);
    expect(options.channelNames.has('ch 5999')).toBe(true);
  });

  it('drops a sliced filter build that a reset overtakes', async () => {
    const channels = Array.from({ length: 6000 }, (_, i) =>
      channel({ id: `c${String(i)}`, name: `Ch ${String(i)}`, playlistIds: ['a'] }));
    let clock = NOON;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 5));
    try {
      const loading = EpgService.load([source('http://a', ['a'])], channels);
      await Promise.resolve();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      EpgService.reset();
      await vi.runAllTimersAsync();
      await loading;
    } finally {
      now.mockRestore();
    }

    expect(fetchAndParseXMLTVMock).not.toHaveBeenCalled();
    expect(getCachedEpg).not.toHaveBeenCalled();
  });

  describe('with a large cached guide', () => {
    const guide = (): ParsedEpg => {
      const data: ParsedEpg = { channels: {}, programmes: {}, tzOffsetMinutes: null, sourceName: 'Guide A' };
      for (let i = 0; i < 6000; i++) {
        data.channels[`g${String(i)}`] = { name: `Guide ${String(i)}`, icon: '', aliases: [`Alias ${String(i)}`] };
        data.programmes[`g${String(i)}`] = [prog({ title: `Show ${String(i)}`, start: h(-1), stop: h(1) })];
      }
      return data;
    };
    // Named like a guide channel but without its tvg-id, so only the name index finds it.
    const byName = channel({ id: '', name: 'Alias 5999', playlistIds: ['a'] });

    beforeEach(() => {
      vi.mocked(getCachedEpg).mockResolvedValue({ url: 'http://a', timestamp: NOON, data: guide() });
    });

    it('indexes the channel names a slice at a time', async () => {
      let clock = NOON;
      const now = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1));
      let done = false;
      try {
        const restoring = EpgService.restoreCached([source('http://a', ['a'])])
          .then(() => { done = true; });
        await flushMicrotasks();
        expect(done).toBe(false);
        // It yields through message tasks, which no timer clamp slows.
        expect(vi.getTimerCount()).toBe(0);
        await restoring;
      } finally {
        now.mockRestore();
      }

      const id = EpgService.findChannelId(byName);
      expect(id).not.toBeNull();
      expect(EpgService.getNowPlaying(id!)?.title).toBe('Show 5999');
    });

    it('drops a name index a reset overtakes', async () => {
      let clock = NOON;
      const now = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1));
      try {
        let done = false;
        const restoring = EpgService.restoreCached([source('http://a', ['a'])])
          .then(() => { done = true; });
        await flushMicrotasks();
        expect(done).toBe(false);
        EpgService.reset();
        await restoring;
      } finally {
        now.mockRestore();
      }

      expect(EpgService.loaded).toBe(false);
      expect(EpgService.getSourceName('http://a')).toBeNull();
    });
  });

  it('builds no filter on a cold restore without a cached guide', async () => {
    const channels = Array.from({ length: 6000 }, (_, i) =>
      channel({ id: `c${String(i)}`, name: `Ch ${String(i)}`, playlistIds: ['a'] }));
    let clock = NOON;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 5));
    let done = false;
    try {
      void EpgService.restoreCached([source('http://a', ['a'])], channels)
        .then(() => { done = true; });
      for (let i = 0; i < 20; i++) await Promise.resolve();
    } finally {
      now.mockRestore();
    }

    expect(done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes every channel to a manual feed and skips filtering without a playlist', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Program'));

    await EpgService.load([source('http://m', [], 'manual')], [
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
    ]);
    const manual = vi.mocked(parseXMLTVWithStats).mock.calls[0][1] as { channelIds: Set<string> };
    expect([...manual.channelIds]).toEqual(['a']);

    vi.mocked(parseXMLTVWithStats).mockClear();
    EpgService.reset();
    await EpgService.load([source('http://a', ['a'])]);
    expect(vi.mocked(parseXMLTVWithStats).mock.calls[0][1]).toEqual({
      maxProgrammes: CONFIG.EPG.MAX_RETAINED_PROGRAMMES,
      pastWeight: CONFIG.EPG.RETAINED_PAST_WEIGHT,
    });
  });

  it('keeps an unmatched filter instead of retaining the entire feed', async () => {
    vi.mocked(parseXMLTVWithStats).mockReturnValueOnce({
      data: { channels: {}, programmes: {}, tzOffsetMinutes: null },
      stats: {
        channelsKept: 0,
        programmesSeen: 500,
        programmesMatched: 0,
        programmesKept: 0,
      },
    } as never);
    await EpgService.load([source('http://a', ['a'])], [
      channel({ id: 'zz', name: 'Zulu', playlistIds: ['a'] }),
    ]);

    expect(vi.mocked(parseXMLTVWithStats)).toHaveBeenCalledTimes(1);
    expect(setCachedEpg).not.toHaveBeenCalled();
  });

  describe('a feed cut off before </tv>', () => {
    const cutOff = (title: string) => ({
      data: parsed('a', 'Alpha', title),
      stats: { channelsKept: 1, programmesSeen: 1, programmesMatched: 1, programmesKept: 1, incomplete: true },
    }) as never;
    const nowPlaying = () => EpgService.getNowPlaying(`${encodeURIComponent('http://a')}::a`)?.title;

    it('does not replace the whole guide already loaded', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Whole'));
      await EpgService.load([source('http://a', ['a'])]);
      vi.mocked(setCachedEpg).mockClear();
      vi.mocked(parseXMLTVWithStats).mockReturnValueOnce(cutOff('Partial'));

      await EpgService.refresh(undefined, true);

      expect(nowPlaying()).toBe('Whole');
      expect(setCachedEpg).not.toHaveBeenCalled();
      expect(warn.mock.calls.map(args => args.join(' ')).join('\n'))
        .toContain('event=epg.feed.incomplete outcome=kept_previous');
    });

    // A feed that always ends early must still move on from its first fragment.
    it('replaces a partial guide with a fuller partial one, but not with a smaller one', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(parseXMLTVWithStats).mockReturnValueOnce(cutOff('First'));
      await EpgService.load([source('http://a', ['a'])]);
      const fuller = parsed('a', 'Alpha', 'Fuller');
      fuller.programmes.a.push(prog({ title: 'Later', start: h(1), stop: h(2) }));
      vi.mocked(parseXMLTVWithStats).mockReturnValueOnce({
        data: fuller,
        stats: { channelsKept: 1, programmesSeen: 2, programmesMatched: 2, programmesKept: 2, incomplete: true },
      } as never);

      await EpgService.refresh(undefined, true);
      expect(nowPlaying()).toBe('Fuller');

      vi.mocked(parseXMLTVWithStats).mockReturnValueOnce(cutOff('Smaller'));
      await EpgService.refresh(undefined, true);
      expect(nowPlaying()).toBe('Fuller');
      expect(setCachedEpg).not.toHaveBeenCalled();
    });

    it('replaces a whole guide gone stale with a partial one that still has programmes to air', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      parseXMLTVMock.mockReturnValue({
        channels: { a: { name: 'Alpha', icon: '' } },
        programmes: { a: [prog({ title: 'Over', start: h(-3), stop: h(-2) })] },
        tzOffsetMinutes: null,
      });
      await EpgService.load([source('http://a', ['a'])]);
      vi.mocked(parseXMLTVWithStats).mockReturnValueOnce(cutOff('Partial'));

      await EpgService.refresh(undefined, true);

      expect(nowPlaying()).toBe('Partial');
    });

    it('takes a partial guide parsed for channels the guide in hand was not parsed for', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(getCachedEpg).mockResolvedValueOnce({
        url: 'http://a', timestamp: NOON, data: parsed('a', 'Alpha', 'Cached'), filter: { ids: ['b'], names: ['bravo'] },
      });
      vi.mocked(parseXMLTVWithStats).mockReturnValueOnce(cutOff('Fresh'));
      const alpha = channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] });

      await EpgService.load([source('http://a', ['a'])], [alpha]);

      expect(EpgService.getNowPlaying(EpgService.findChannelId(alpha)!)?.title).toBe('Fresh');
    });

    it('fetches a partial guide again only after a pause, unless forced', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      for (let i = 0; i < 3; i++) vi.mocked(parseXMLTVWithStats).mockReturnValueOnce(cutOff('Partial'));
      await EpgService.load([source('http://a', ['a'])]);
      expect(EpgService.getNextRefreshDelayMs(6 * 3600_000)).toBe(CONFIG.EPG.INCOMPLETE_RETRY_MS);

      await EpgService.refresh();
      expect(fetchXmlMock).toHaveBeenCalledTimes(1);
      await EpgService.refresh(undefined, true);
      expect(fetchXmlMock).toHaveBeenCalledTimes(2);

      vi.setSystemTime(Date.now() + CONFIG.EPG.INCOMPLETE_RETRY_MS);
      await EpgService.refresh();
      expect(fetchXmlMock).toHaveBeenCalledTimes(3);
    });

    it('waits before fetching again a feed that ended early and was turned away', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Whole'));
      await EpgService.load([source('http://a', ['a'])]);
      // The whole guide is due; the feed now ends early and is turned away.
      vi.setSystemTime(Date.now() + 6 * 3600_000);
      vi.mocked(parseXMLTVWithStats).mockReturnValueOnce(cutOff('Partial'));
      await EpgService.refresh();
      expect(fetchXmlMock).toHaveBeenCalledTimes(2);

      await EpgService.refresh();
      expect(fetchXmlMock).toHaveBeenCalledTimes(2);

      vi.setSystemTime(Date.now() + CONFIG.EPG.INCOMPLETE_RETRY_MS);
      await EpgService.refresh();
      expect(fetchXmlMock).toHaveBeenCalledTimes(3);
    });

    it('shows what arrived when nothing else is loaded, without caching it', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(parseXMLTVWithStats).mockReturnValueOnce(cutOff('Partial'));

      await EpgService.load([source('http://a', ['a'])]);

      expect(nowPlaying()).toBe('Partial');
      expect(setCachedEpg).not.toHaveBeenCalled();
      expect(warn.mock.calls.map(args => args.join(' ')).join('\n'))
        .toContain('event=epg.feed.incomplete outcome=partial');
    });
  });

  it('does not cache a guide the retention ceiling truncated', async () => {
    vi.mocked(parseXMLTVWithStats).mockReturnValueOnce({
      data: parsed('a', 'Alpha', 'Program'),
      stats: {
        channelsKept: 1,
        programmesSeen: 500,
        programmesMatched: 500,
        programmesKept: 1,
        droppedBudget: 499,
      },
    } as never);

    await EpgService.load([source('http://a', ['a'])], [
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
    ]);

    // Cached under the full filter it would read as covered on the next
    // boot, and the gap would never be retried.
    expect(setCachedEpg).not.toHaveBeenCalled();
    expect(EpgService.getNowPlaying(EpgService.findChannelId(
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
    )!)?.title).toBe('Program');
  });

  it('fetches a truncated guide again on schedule or for a changed selection, not on every refresh', async () => {
    const truncated = () => ({
      data: parsed('a', 'Alpha', 'Program'),
      stats: {
        channelsKept: 1,
        programmesSeen: 500,
        programmesMatched: 500,
        programmesKept: 1,
        droppedBudget: 499,
      },
    }) as never;
    for (let i = 0; i < 3; i++) vi.mocked(parseXMLTVWithStats).mockReturnValueOnce(truncated());
    const alpha = channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] });
    const bravo = channel({ id: 'b', name: 'Bravo', playlistIds: ['a'] });
    await EpgService.load([source('http://a', ['a'])], [alpha, bravo]);
    expect(fetchXmlMock).toHaveBeenCalledTimes(1);

    await EpgService.refresh();
    expect(fetchXmlMock).toHaveBeenCalledTimes(1);

    await EpgService.load([source('http://a', ['a'])], [alpha]);
    expect(fetchXmlMock).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + 6 * 3600_000);
    await EpgService.refresh();
    expect(fetchXmlMock).toHaveBeenCalledTimes(3);
  });

  describe('a guide trimmed to the ceiling', () => {
    const HOUR = 3600_000;
    const trimmed = (keptUntil: number) => ({
      data: parsed('a', 'Alpha', 'Program'),
      stats: {
        channelsKept: 1,
        programmesSeen: 500,
        programmesMatched: 500,
        programmesKept: 1,
        droppedBudget: 499,
        keptUntil,
      },
    }) as never;
    const alpha = channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] });

    it('is fetched again an hour before the programmes it kept run out', async () => {
      vi.mocked(parseXMLTVWithStats)
        .mockReturnValueOnce(trimmed(Date.now() + 5 * HOUR))
        .mockReturnValueOnce(trimmed(Date.now() + 9 * HOUR));
      await EpgService.load([source('http://a', ['a'])], [alpha]);
      expect(EpgService.getNextRefreshDelayMs(6 * HOUR)).toBe(4 * HOUR);

      vi.setSystemTime(Date.now() + 3 * HOUR);
      expect(await EpgService.refresh()).toBe(true);
      expect(fetchXmlMock).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + HOUR);
      expect(await EpgService.refresh()).toBe(true);
      expect(fetchXmlMock).toHaveBeenCalledTimes(2);
    });

    it('waits at least two hours when it kept only minutes ahead', async () => {
      vi.mocked(parseXMLTVWithStats).mockReturnValueOnce(trimmed(Date.now() + 10 * 60_000));
      await EpgService.load([source('http://a', ['a'])], [alpha]);

      expect(CONFIG.EPG.TRUNCATED_REFRESH_MIN_MS).toBe(2 * HOUR);
      expect(EpgService.getNextRefreshDelayMs(6 * HOUR)).toBe(2 * HOUR);
    });

    it('times the refresh after one that failed elsewhere by its own due time', async () => {
      vi.mocked(parseXMLTVWithStats).mockReturnValueOnce(trimmed(Date.now() + 5 * HOUR));
      await EpgService.load([source('http://a', ['a'])], [alpha]);

      expect(EpgService.getRefreshDelayAfterMs(6 * HOUR, true)).toBe(4 * HOUR);
      // Another source failing must not push this guide's refetch to a full interval.
      expect(EpgService.getRefreshDelayAfterMs(6 * HOUR, false)).toBe(4 * HOUR);
    });

    it('retries a source that never loaded after a pause, not at once', async () => {
      fetchXmlMock.mockRejectedValueOnce(new Error('down'));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await EpgService.load([source('http://a', ['a'])], [alpha]);

      expect(EpgService.getNextRefreshDelayMs(6 * HOUR)).toBe(0);
      expect(EpgService.getRefreshDelayAfterMs(6 * HOUR, false)).toBe(CONFIG.EPG.INCOMPLETE_RETRY_MS);
    });

    it('is fetched again before it runs out with scheduled refresh off', async () => {
      epgRefreshIntervalMock.mockReturnValue(null);
      vi.mocked(parseXMLTVWithStats)
        .mockReturnValueOnce(trimmed(Date.now() + 5 * HOUR))
        .mockReturnValueOnce(trimmed(Date.now() + 9 * HOUR));
      await EpgService.load([source('http://a', ['a'])], [alpha]);

      vi.setSystemTime(Date.now() + 4 * HOUR);
      await EpgService.refresh();
      expect(fetchXmlMock).toHaveBeenCalledTimes(2);
    });
  });

  it('caches a guide that stayed under the retention ceiling', async () => {
    vi.mocked(parseXMLTVWithStats).mockReturnValueOnce({
      data: parsed('a', 'Alpha', 'Program'),
      stats: {
        channelsKept: 1,
        programmesSeen: 1,
        programmesMatched: 1,
        programmesKept: 1,
        droppedBudget: 0,
      },
    } as never);

    await EpgService.load([source('http://a', ['a'])], [
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
    ]);

    expect(setCachedEpg).toHaveBeenCalledTimes(1);
  });

  it('lets the worker drop a held guide the cache never took', async () => {
    const released: string[] = [];
    fetchAndParseXMLTVMock.mockImplementation(async (url: string) => {
      const data = parsed('a', 'Alpha', 'Program');
      holdRecord(data, { bytes: 1, write: async () => 'written', release: () => released.push(url) });
      return {
        data,
        stats: { channelsKept: 1, programmesSeen: 2, programmesMatched: 2, programmesKept: 1,
          droppedBudget: url === 'http://a' ? 1 : 0 },
      };
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(setCachedEpg).mockRejectedValueOnce(new Error('x'));

    await EpgService.load([source('http://a', ['a']), source('http://b', ['a'])], [
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
    ]);

    expect(fetchAndParseXMLTVMock.mock.calls.map(call => call[3])).toEqual([true, true]);
    expect(setCachedEpg).toHaveBeenCalledTimes(1);
    expect(released.sort()).toEqual(['http://a', 'http://b']);
  });

  it('keeps a valid filter when its programmes are outside the time window', async () => {
    vi.mocked(parseXMLTVWithStats).mockReturnValueOnce({
      data: {
        channels: { a: { name: 'Alpha', icon: '' } },
        programmes: {},
        tzOffsetMinutes: null,
      },
      stats: {
        channelsKept: 1,
        programmesSeen: 500,
        programmesMatched: 1,
        programmesKept: 0,
      },
    } as never);

    await EpgService.load([source('http://a', ['a'])], [
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
    ]);

    expect(vi.mocked(parseXMLTVWithStats)).toHaveBeenCalledTimes(1);
    expect(setCachedEpg).not.toHaveBeenCalled();
  });

  it('refetches when the playlist gained a channel the cache was not parsed for', async () => {
    vi.mocked(getCachedEpg).mockResolvedValue({
      url: 'http://a',
      timestamp: NOON,
      data: parsed('a', 'Alpha', 'Cached'),
      filter: { ids: ['b'], names: ['bravo'] },
    });
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));

    await EpgService.load([source('http://a', ['a'])], [
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
    ]);

    expect(fetchXmlMock).toHaveBeenCalledWith('http://a', expect.any(Number));
    const id = EpgService.findChannelId(channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }));
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Fresh');
  });

  it('retries an under-covered cache after a transient fetch failure', async () => {
    vi.mocked(getCachedEpg).mockResolvedValue({
      url: 'http://a',
      timestamp: NOON,
      data: parsed('a', 'Alpha', 'Cached'),
      filter: { ids: ['a'], names: ['alpha'] },
    });
    fetchXmlMock.mockRejectedValueOnce(new Error('down'));

    const channels = [
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
      channel({ id: 'b', name: 'Bravo', playlistIds: ['a'] }),
    ];
    await EpgService.load([source('http://a', ['a'])], channels);

    parseXMLTVMock.mockReturnValue(parsed('b', 'Bravo', 'Fresh'));
    await EpgService.refresh();

    expect(fetchXmlMock).toHaveBeenCalledTimes(2);
    const id = EpgService.findChannelId(channels[1]);
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Fresh');
  });

  it('keeps derived indexes unchanged when every source is fresh', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));
    await EpgService.load([source('http://a', ['a'])]);
    const guideRevision = EpgService.guideRevision;
    const mappingRevision = EpgService.mappingRevision;
    fetchXmlMock.mockClear();

    await EpgService.refresh();

    expect(fetchXmlMock).not.toHaveBeenCalled();
    expect(EpgService.guideRevision).toBe(guideRevision);
    expect(EpgService.mappingRevision).toBe(mappingRevision);
  });

  it('schedules the next refresh from the oldest source timestamp', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));
    await EpgService.load([source('http://a', ['a'])]);

    vi.setSystemTime(NOON + 2 * 60 * 60 * 1000);

    expect(EpgService.getNextRefreshDelayMs(6 * 60 * 60 * 1000))
      .toBe(4 * 60 * 60 * 1000);
  });

  it('waits a full interval when no source has eligible channels', async () => {
    // A VOD-only account: the source exists, but no channel applies to it.
    await EpgService.load([source('http://a', ['a'])], []);

    expect(EpgService.getNextRefreshDelayMs(6 * 60 * 60 * 1000))
      .toBe(6 * 60 * 60 * 1000);
  });

  it('schedules from eligible sources and skips one with no channels', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));
    await EpgService.load(
      [source('http://a', ['a']), source('http://b', ['b'])],
      [channel({ id: 'a', name: 'Alpha', url: 'http://host/a', playlistIds: ['a'] })],
    );
    vi.setSystemTime(NOON + 2 * 60 * 60 * 1000);

    expect(EpgService.getNextRefreshDelayMs(6 * 60 * 60 * 1000))
      .toBe(4 * 60 * 60 * 1000);
  });

  it('skips a source with no eligible channels on refresh and logs it once', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    await EpgService.load([source('http://a', ['a'])], []);
    const mappingRevision = EpgService.mappingRevision;

    await expect(EpgService.refresh(undefined, true)).resolves.toBe(true);
    await EpgService.refresh(undefined, true);

    expect(EpgService.mappingRevision).toBe(mappingRevision);
    const idleLogs = info.mock.calls.filter(call => call.includes('event=epg.refresh.idle'));
    expect(idleLogs).toEqual([[
      '[EPG]',
      'EPG sources with no eligible channels skipped',
      'event=epg.refresh.idle',
      'count=1',
      'total=1',
    ]]);
  });

  it('logs again when a different source becomes idle', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));
    const sources = [source('http://a', ['a']), source('http://b', ['b'])];
    await EpgService.load(sources, [
      channel({ id: 'a', name: 'Alpha', url: 'http://host/a', playlistIds: ['a'] }),
    ]);
    await EpgService.refresh();
    await EpgService.load(sources, [
      channel({ id: 'b', name: 'Bravo', url: 'http://host/b', playlistIds: ['b'] }),
    ]);
    await EpgService.refresh();

    const idleLogs = info.mock.calls.filter(call => call.includes('event=epg.refresh.idle'));
    expect(idleLogs).toHaveLength(2);
  });

  it('refreshes a source whose only link is a saved mapping', async () => {
    parseXMLTVMock.mockReturnValue(parsed('x', 'Xray', 'Fresh'));
    epgChannelIdsMock.mockReturnValue([`${encodeURIComponent('http://a')}::x`]);
    await EpgService.load(
      [source('http://a', ['a'])],
      [channel({ id: 'b', name: 'Bravo', url: 'http://host/b', playlistIds: ['b'] })],
    );
    fetchXmlMock.mockClear();
    vi.setSystemTime(NOON + 6 * 60 * 60 * 1000);

    expect(EpgService.getNextRefreshDelayMs(6 * 60 * 60 * 1000)).toBe(0);
    await expect(EpgService.refresh()).resolves.toBe(true);
    expect(fetchXmlMock).toHaveBeenCalledTimes(1);
  });

  it('does not re-derive mappings on a refresh with nothing due', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));
    await EpgService.load(
      [source('http://a', ['a'])],
      [channel({ id: 'a', name: 'Alpha', url: 'http://host/a', playlistIds: ['a'] })],
    );
    epgChannelIdsMock.mockClear();

    await expect(EpgService.refresh()).resolves.toBe(true);

    expect(epgChannelIdsMock).not.toHaveBeenCalled();
  });

  it('reports an incomplete refresh when a due source still fails', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Initial'));
    await EpgService.load([source('http://a', ['a'])]);
    vi.setSystemTime(NOON + 6 * 60 * 60 * 1000);
    fetchXmlMock.mockRejectedValueOnce(new Error('down'));

    await expect(EpgService.refresh()).resolves.toBe(false);
  });

  it('force-refreshes a source even when its cached state is fresh', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Initial'));
    await EpgService.load([source('http://a', ['a'])]);
    fetchXmlMock.mockClear();
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Updated'));

    await EpgService.refresh(undefined, true);

    expect(fetchXmlMock).toHaveBeenCalledWith('http://a', expect.any(Number));
  });

  // A 200 error page or an empty body parses as a guide with no programmes.
  it('keeps the programmes it has when a refresh parses an empty guide', async () => {
    const alpha = channel({ id: 'a', name: 'Alpha', url: 'http://host/a', playlistIds: ['a'] });
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Initial'));
    await EpgService.load([source('http://a', ['a'])], [alpha]);
    vi.mocked(setCachedEpg).mockClear();
    parseXMLTVMock.mockReturnValue({ channels: {}, programmes: {}, tzOffsetMinutes: null });

    await EpgService.refresh(undefined, true);

    expect(fetchXmlMock).toHaveBeenCalledTimes(2);
    expect(EpgService.getNowPlaying(`${encodeURIComponent('http://a')}::a`)?.title).toBe('Initial');
    expect(setCachedEpg).not.toHaveBeenCalled();
  });

  it('loads a missing source once when periodic refresh is disabled', async () => {
    epgRefreshIntervalMock.mockReturnValue(null);
    await EpgService.restoreCached([source('http://a', ['a'])]);
    fetchXmlMock.mockClear();
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Initial'));

    await EpgService.refresh();

    expect(fetchXmlMock).toHaveBeenCalledWith('http://a', expect.any(Number));
  });

  describe('program catch-up ids', () => {
    const withIds = (data: ParsedEpg): ParsedEpg => {
      for (const id in data.programmes) {
        data.programmes[id] = data.programmes[id].map(programme => ({ ...programme, catchupId: 'p1' }));
      }
      return data;
    };
    const plain = channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] });
    const bravo = channel({ id: 'b', name: 'Bravo', playlistIds: ['a'] });
    const vodAlpha = { ...plain, catchup: 'vod' };
    // One app launch: restore the cache, then the launch's single refresh.
    const launch = async (channels: Channel[]) => {
      EpgService.reset();
      await EpgService.restoreCached([source('http://a', ['a'])], channels);
      fetchXmlMock.mockClear();
      await EpgService.refresh();
    };
    // Serves the guide the last launch cached on the next one.
    const cacheWritten = () => {
      const calls = vi.mocked(setCachedEpg).mock.calls;
      const [, data, filter] = calls[calls.length - 1];
      vi.mocked(getCachedEpg).mockResolvedValue({ url: 'http://a', timestamp: NOON, data, filter: filter! });
      vi.mocked(setCachedEpg).mockClear();
      fetchXmlMock.mockClear();
      fetchAndParseXMLTVMock.mockClear();
    };

    beforeEach(() => {
      epgRefreshIntervalMock.mockReturnValue(null);
      parseXMLTVMock.mockReturnValue({ ...parsed('a', 'Alpha', 'Cached'), channelCatalogComplete: true });
    });

    it('parses a cached guide again once a channel starts needing ids, keeping only its ids', async () => {
      await launch([plain, bravo]);
      cacheWritten();
      parseXMLTVMock.mockReturnValue(withIds(parsed('a', 'Alpha', 'Fresh')));

      // The same channel, now with a catch-up URL built from program ids.
      EpgService.reset();
      await EpgService.restoreCached([source('http://a', ['a'])], [vodAlpha, bravo]);
      expect(EpgService.getNowPlaying(EpgService.findChannelId(vodAlpha)!)?.title).toBe('Cached');
      expect(EpgService.catchupIdsKnown(vodAlpha)).toBe(false);
      await EpgService.refresh();

      expect(fetchXmlMock).toHaveBeenCalledTimes(1);
      const options = fetchAndParseXMLTVMock.mock.calls[0][2] as XMLTVParseOptions;
      expect([...options.catchupIdChannelIds!]).toEqual(['a']);
      expect([...options.catchupIdChannelNames!]).toEqual(['alpha']);
      expect(EpgService.getNowPlaying(EpgService.findChannelId(vodAlpha)!)?.title).toBe('Fresh');
      expect(EpgService.catchupIdsKnown(vodAlpha)).toBe(true);
    });

    it('keeps the ids of the guide channel a channel needing them is mapped to', async () => {
      parseXMLTVMock.mockReturnValue(parsed('epg.8', 'Bravo', 'Mapped'));
      const mappedId = `${encodeURIComponent('http://a')}::epg.8`;
      channelOverrideMock.mockReturnValue({ epgChannelId: mappedId });
      epgChannelIdsMock.mockReturnValue([mappedId]);
      epgChannelIdsForMock.mockReturnValue([mappedId]);

      await EpgService.load([source('http://a', ['a'])], [vodAlpha]);

      const options = vi.mocked(parseXMLTVWithStats).mock.calls[0][1] as XMLTVParseOptions;
      expect([...options.catchupIdChannelIds!].sort()).toEqual(['a', 'epg.8']);
    });

    it('does not vouch for a channel whose programs carry no ids at all', async () => {
      await launch([vodAlpha]);
      expect(EpgService.getNowPlaying(EpgService.findChannelId(vodAlpha)!)?.title).toBe('Cached');
      expect(EpgService.catchupIdsKnown(vodAlpha)).toBe(false);
    });

    it('parses again when mappings swap between a channel needing ids and a plain one', async () => {
      const x = (id: string) => `${encodeURIComponent('http://a')}::${id}`;
      const vod = { ...vodAlpha, url: 'http://host/a' };
      const plainBravo = { ...bravo, url: 'http://host/b' };
      let mapping: Record<string, string> = { [channelKey(vod)]: x('x1'), [channelKey(plainBravo)]: x('x2') };
      channelOverrideMock.mockImplementation(key => (mapping[key] ? { epgChannelId: mapping[key] } : null));
      epgChannelIdsMock.mockImplementation(() => Object.values(mapping));
      epgChannelIdsForMock.mockImplementation(() => Object.values(mapping));
      await launch([vod, plainBravo]);
      cacheWritten();

      mapping = { [channelKey(vod)]: x('x2'), [channelKey(plainBravo)]: x('x1') };
      await launch([vod, plainBravo]);

      expect(fetchXmlMock).toHaveBeenCalledTimes(1);
      const options = fetchAndParseXMLTVMock.mock.calls[0][2] as XMLTVParseOptions;
      expect(options.catchupIdChannelIds!.has('x2')).toBe(true);
      expect(options.catchupIdChannelIds!.has('x1')).toBe(false);
    });

    it('trusts a cached guide parsed for the same channels needing ids', async () => {
      parseXMLTVMock.mockReturnValue(withIds({ ...parsed('a', 'Alpha', 'Cached'), channelCatalogComplete: true }));
      await launch([vodAlpha, bravo]);
      cacheWritten();

      await launch([vodAlpha, bravo]);

      expect(fetchXmlMock).not.toHaveBeenCalled();
      expect(setCachedEpg).not.toHaveBeenCalled();
      expect(EpgService.catchupIdsKnown(vodAlpha)).toBe(true);
    });
  });

  it('rebuilds derived indexes when an expired source is refreshed', async () => {
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Initial'));
    await EpgService.load([source('http://a', ['a'])]);
    const guideRevision = EpgService.guideRevision;
    const mappingRevision = EpgService.mappingRevision;
    vi.setSystemTime(NOON + CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS);
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Updated'));

    await EpgService.refresh();

    expect(EpgService.guideRevision).not.toBe(guideRevision);
    expect(EpgService.mappingRevision).toBe(mappingRevision + 1);
    const id = EpgService.findChannelId(channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }));
    expect(EpgService.getProgrammeAtStart(id!, h(-1).getTime())?.title).toBe('Updated');
  });

  it('skips a source with no applicable playlist channels', async () => {
    await EpgService.load([source('http://a', ['a'])], [
      channel({ id: 'b', name: 'Bravo', playlistIds: ['b'] }),
    ]);

    expect(getCachedEpg).not.toHaveBeenCalled();
    expect(fetchXmlMock).not.toHaveBeenCalled();
  });

  it('serves a cache whose filter still covers the playlist, including a shrunk one', async () => {
    const channels = [
      channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
      channel({ id: 'b', name: 'Bravo', playlistIds: ['a'] }),
    ];
    parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));
    await EpgService.load([source('http://a', ['a'])], channels);
    expect(vi.mocked(setCachedEpg).mock.calls[0][2]).toEqual({
      ids: ['a', 'b'], names: ['alpha', 'bravo'], key: expect.any(String),
    });

    EpgService.reset();
    fetchXmlMock.mockClear();
    vi.mocked(setCachedEpg).mockClear();
    const cached = parsed('a', 'Alpha', 'Cached');
    const extra = parsed('b', 'Bravo', 'Extra');
    cached.channels.b = extra.channels.b;
    cached.programmes.b = extra.programmes.b;
    cached.channelCatalogComplete = true;
    vi.mocked(getCachedEpg).mockResolvedValue({
      url: 'http://a',
      timestamp: NOON - CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS + 1000,
      data: cached,
      filter: { ids: ['a', 'b'], names: ['alpha', 'bravo'] },
    });

    await EpgService.load([source('http://a', ['a'])], channels.slice(0, 1));

    expect(fetchXmlMock).not.toHaveBeenCalled();
    expect(setCachedEpg).toHaveBeenCalledTimes(1);
    expect(setCachedEpg).toHaveBeenCalledWith(
      'http://a',
      expect.anything(),
      { ids: ['a'], names: ['alpha'], key: expect.any(String) },
      NOON,
      CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS,
      { refreshedAt: NOON - CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS + 1000 },
    );
    const cachedData = vi.mocked(setCachedEpg).mock.calls[0][1];
    expect(Object.keys(cachedData.channels)).toEqual(['a', 'b']);
    expect(Object.keys(cachedData.programmes)).toEqual(['a']);
    const id = EpgService.findChannelId(channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }));
    expect(EpgService.getNowPlaying(id!)?.title).toBe('Cached');

    vi.setSystemTime(NOON + 1001);
    await EpgService.refresh();
    expect(fetchXmlMock).toHaveBeenCalled();
  });

  describe('a cached guide keyed by the filter it was parsed with', () => {
    const ZULU = `${encodeURIComponent('http://a')}::zz`;
    const many = (count: number) => Array.from({ length: count }, (_, i) =>
      channel({ id: `c${String(i)}`, name: `Ch ${String(i)}`, playlistIds: ['a'] }));

    async function cacheFor(channels: Channel[]): Promise<CachedEpgFilter> {
      parseXMLTVMock.mockReturnValue(parsed('c0', 'Ch 0', 'Fresh'));
      await EpgService.load([source('http://a', ['a'])], channels);
      const filter = vi.mocked(setCachedEpg).mock.calls[0][2]!;
      EpgService.reset();
      vi.clearAllMocks();
      return filter;
    }

    function cachedWithExtra(filter: CachedEpgFilter): void {
      const data = parsed('c0', 'Ch 0', 'Cached');
      data.channels.zz = { name: 'Zulu', icon: '' };
      data.programmes.zz = [prog({ title: 'Outside', start: h(-1), stop: h(1) })];
      data.channelCatalogComplete = true;
      vi.mocked(getCachedEpg).mockResolvedValue({
        url: 'http://a', timestamp: NOON, data, filter,
      });
    }

    it('serves it as parsed when the playlist builds the same filter', async () => {
      const channels = many(3);
      cachedWithExtra(await cacheFor(channels));

      await EpgService.restoreCached([source('http://a', ['a'])], channels);

      // Checked against the filter, the cache would lose zz and be rewritten.
      expect(setCachedEpg).not.toHaveBeenCalled();
      expect(EpgService.getProgrammes(ZULU)?.[0]?.title).toBe('Outside');
      expect(EpgService.getNowPlaying(EpgService.findChannelId(channels[0])!)?.title)
        .toBe('Cached');
      expect(EpgService.getNextRefreshDelayMs(CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS))
        .toBeGreaterThan(0);
    });

    it('checks it against the filter once the playlist changed', async () => {
      const channels = many(3);
      cachedWithExtra(await cacheFor(channels));
      const renamed = channels.map((entry, i) =>
        (i === 2 ? channel({ ...entry, name: 'Ch two' }) : entry));

      await EpgService.restoreCached([source('http://a', ['a'])], renamed);

      expect(EpgService.getProgrammes(ZULU)).toBeNull();
      expect(EpgService.getNextRefreshDelayMs(CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS)).toBe(0);
    });

    it('checks a cache by its stored lists once its key no longer matches', async () => {
      const channels = many(3);
      const filter = await cacheFor(channels);
      cachedWithExtra(unpackEpgFilter(packEpgFilter({ ...filter, key: 'stale' }))!);

      await EpgService.restoreCached([source('http://a', ['a'])], channels);

      // The lists still cover the playlist, so the cache serves without a refresh.
      expect(EpgService.getProgrammes(ZULU)).toBeNull();
      expect(EpgService.getNowPlaying(EpgService.findChannelId(channels[0])!)?.title).toBe('Cached');
      expect(EpgService.getNextRefreshDelayMs(CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS))
        .toBeGreaterThan(0);
    });

    it('keeps the stored fingerprint after reordering channels with source names and catch-up ids', async () => {
      const channels = many(3);
      channels[0].sourceName = 'Alpha';
      channels[1].catchup = 'vod';
      const filter = await cacheFor(channels);
      expect(filter.key).toBe('2.1e2u6zi.nxo2ec');
      cachedWithExtra(filter);

      await EpgService.restoreCached([source('http://a', ['a'])], channels.slice().reverse());

      expect(setCachedEpg).not.toHaveBeenCalled();
      expect(EpgService.getProgrammes(ZULU)?.[0]?.title).toBe('Outside');
    });

    it('checks it against the filter once a channel maps to another guide entry', async () => {
      const channels = many(3);
      cachedWithExtra(await cacheFor(channels));
      epgChannelIdsMock.mockReturnValue([ZULU]);

      await EpgService.restoreCached([source('http://a', ['a'])], channels);

      expect(EpgService.getNextRefreshDelayMs(CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS)).toBe(0);
    });

    it('lets the next load of a reordered playlist keep the trusted guide', async () => {
      const channels = many(6000);
      cachedWithExtra(await cacheFor(channels));
      let clock = NOON;
      const now = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 5));
      try {
        const restoring = EpgService.restoreCached([source('http://a', ['a'])], channels);
        await vi.runAllTimersAsync();
        await restoring;
        const moved = channels.slice(1).concat(channels[0]);
        const loading = EpgService.load([source('http://a', ['a'])], moved);
        await vi.runAllTimersAsync();
        await loading;
      } finally {
        now.mockRestore();
      }

      expect(getCachedEpg).toHaveBeenCalledTimes(1);
      expect(fetchXmlMock).not.toHaveBeenCalled();
      expect(EpgService.getProgrammes(ZULU)?.[0]?.title).toBe('Outside');
    });

    it('reloads after a restore that took no key for the source', async () => {
      let clock = NOON;
      const now = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 5));
      try {
        await EpgService.restoreCached([source('http://a', ['a'])], many(6000));
        parseXMLTVMock.mockReturnValue(parsed('c0', 'Ch 0', 'Fresh'));
        const loading = EpgService.load([source('http://a', ['a'])]);
        await vi.runAllTimersAsync();
        await loading;
      } finally {
        now.mockRestore();
      }

      expect(fetchXmlMock).toHaveBeenCalledTimes(1);
    });
  });

  it('serves an unfiltered cache to any filter and keeps data when a refresh comes back empty',
    async () => {
      vi.mocked(getCachedEpg).mockResolvedValue({
        url: 'http://a', timestamp: NOON, data: parsed('a', 'Alpha', 'Cached'),
      });

      await EpgService.load([source('http://a', ['a'])], [
        channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
      ]);
      expect(fetchXmlMock).not.toHaveBeenCalled();

      vi.setSystemTime(NOON + CONFIG.DEFAULT_EPG_REFRESH_INTERVAL_MS + 1);
      parseXMLTVMock.mockReturnValue({
        channels: {}, programmes: {}, tzOffsetMinutes: null,
      });
      await EpgService.refresh();

      expect(fetchXmlMock).toHaveBeenCalled();
      const id = EpgService.findChannelId(channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }));
      expect(EpgService.getProgrammeAtStart(id!, h(-1).getTime())?.title).toBe('Cached');
    });
});

it('keeps every matched Xtream programme across the normal guide ceiling', async () => {
  parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Program'));
  await EpgService.load([source('http://a', ['a'], 'xtream')], [
    channel({ id: 'a', name: 'Alpha', playlistIds: ['a'] }),
  ]);
  expect(vi.mocked(parseXMLTVWithStats).mock.calls[0][1]).toMatchObject({
    paged: true, maxProgrammes: undefined,
  });
});

it('publishes a complete Xtream guide after its cache attempt so Search can reuse the record', async () => {
  let finish!: (value: number) => void;
  const writing = new Promise<void>(resolve => {
    vi.mocked(setCachedEpg).mockImplementationOnce(() => {
      resolve();
      return new Promise(done => { finish = done; });
    });
  });
  fetchXmlMock.mockResolvedValue('xml');
  parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Fresh'));
  const published = vi.fn();
  const loading = EpgService.load([source('http://a', ['a'], 'xtream')], undefined, published);
  await writing;
  expect(published).not.toHaveBeenCalled();
  finish(123);
  await loading;
  expect(published).toHaveBeenCalledTimes(1);
  expect(EpgService.searchGuideSources()?.[0].record?.timestamp).toBe(123);
});

it.each(['manual', 'm3u'] as const)('preserves Xtream paging after merging a %s guide first', async kind => {
  parseXMLTVMock.mockReturnValue(parsed('a', 'Alpha', 'Item'));
  await EpgService.load([source('http://a', [], kind), source('http://a', ['a'], 'xtream')]);
  expect(vi.mocked(parseXMLTVWithStats).mock.calls[0][1]).toMatchObject({ paged: true });
  expect(EpgService.getProgrammeCacheRecords()).toEqual([]);
});

it('uses folded time columns for paged lookups and publishes a fresh version on narrowing', async () => {
  const { XmltvBlocks } = await import('../parsers/xmltv-blocks');
  const sink = new XmltvBlocks();
  for (const id of ['a', 'b']) {
    sink.channel(id, { name: id, icon: '' });
    for (let i = -600; i <= 600; i++) {
      sink.programme(id, prog({ start: h(i), stop: h(i + 2), title: String(i) }));
    }
  }
  const data = await unpackEpgSliced(sink.finish({
    channels: {}, programmes: {}, channelCatalogComplete: true, tzOffsetMinutes: null,
  }), async () => undefined, 1000);
  vi.mocked(getCachedEpg).mockResolvedValueOnce({ url: 'http://a', timestamp: NOON, data });
  const ch = channel({ id: 'a', name: 'a', playlistIds: ['a'] });
  const builds = vi.spyOn(CompactProgrammes.prototype, 'list');
  try {
    await EpgService.restoreCached([source('http://a', ['a'], 'xtream')], [ch]);
    const id = EpgService.findChannelId(ch)!;
    expect(EpgService.getNowPlaying(id)?.title).toBe('-1');
    expect(EpgService.getUpcoming(id, 1)[0].title).toBe('1');
    expect(EpgService.getProgrammesIntersectingRange(id, NOON, h(1).getTime()).map(p => p.title)).toEqual(['-1', '0']);
    expect(EpgService.getProgrammeAtStart(id, h(596).getTime())?.title).toBe('596');
    expect(builds).not.toHaveBeenCalled();
    expect(EpgService.searchGuideSources()?.[0].record?.timestamp).toBeGreaterThan(NOON);
  } finally {
    builds.mockRestore();
  }
});
