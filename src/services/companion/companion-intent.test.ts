// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Channel, Programme, SeriesItem, VodItem } from '../../types';

const { state, run, pageLoads, keyOf } = vi.hoisted(() => ({
  // A channel's stream key: its id, unless entries of one stream share another.
  keyOf: (channel: { id: string; key?: string }): string => channel.key ?? channel.id,
  pageLoads: { vod: vi.fn(async () => [] as unknown[]), series: vi.fn(async () => [] as unknown[]) },
  state: {
    channels: [] as Channel[],
    guide: {} as Record<string, Programme[]>,
    guarded: [] as string[],
    reminders: [] as Array<{ channelKey: string; startMs: number }>,
    recent: [] as string[],
    favorites: [] as string[],
    watchlist: [] as string[],
    // Channels whose aired programs catch-up plays.
    archive: [] as string[],
    movies: [] as VodItem[],
    series: [] as SeriesItem[],
  },
  run: vi.fn(),
}));

vi.mock('../llm/llm-service', () => ({
  LlmService: { run, contextTokens: () => 16000, isReady: () => true },
}));
vi.mock('../playlist-service', async () => {
  const { harness } = await import('../../test/companion-worker');
  return {
    PlaylistService: {
      get channels() { return harness.channels(state.channels); },
      complete: true,
      indexOf: (channel: Channel) => state.channels.indexOf(channel),
      getByIndex: (index: number) => state.channels[index] ?? null,
      indexOfKey: (key: string) => state.channels.findIndex(channel => keyOf(channel) === key),
      indicesOfKey: (key: string) => state.channels.flatMap((channel, index) => (keyOf(channel) === key ? [index] : [])),
      getChannelCacheSource: () => harness.channelSource(),
    },
  };
});
vi.mock('../../workers/app-worker-client', async () => {
  const { harness } = await import('../../test/companion-worker');
  return {
    runAppWorkerTask: (task: string, payload: unknown) => harness.run(task, payload),
    retainAppWorker: () => harness.retain(),
    appWorkerGeneration: () => (harness.running ? harness.generation : null),
  };
});
vi.mock('../search-index-store', () => ({
  persistSearchIndexes: async () => undefined,
  takeDeclinedIndexes: () => undefined,
}));
vi.mock('../channel-customization', () => ({
  ChannelCustomizationService: { epgMappings: () => [], epgOffsets: () => [] },
}));
vi.mock('../../utils/channel', () => ({
  channelKey: (channel: Channel) => keyOf(channel),
  favoriteKey: (channel: Channel) => keyOf(channel),
  channelExactStreamKey: (channel: Channel) => `cid:${keyOf(channel)}`,
}));
vi.mock('../epg-service', async () => {
  const { harness } = await import('../../test/companion-worker');
  return {
    EpgService: {
      get guideRevision() { return harness.guideRevision; },
      mappingRevision: 1,
      searchGuideSources: () => harness.guideSources(),
      searchMatchSample: (channel: Channel) => harness.matchSample(channel),
      programmeShiftMinutes: () => 0,
      programmeCacheOrigin: () => null,
      findChannelId: (channel: Channel) => channel.id,
      getProgrammes: (id: string) => state.guide[id] ?? null,
      scanProgrammes: (id: string) => state.guide[id] ?? null,
      getUnshiftedProgrammes: (id: string) => (state.guide[id] ? { programmes: state.guide[id], offsetMs: 0 } : null),
      getNowPlaying: (id: string) => (state.guide[id] ?? [])
        .find(p => p.start.getTime() <= Date.now() && p.stop.getTime() > Date.now()) ?? null,
      // Sorted, as the guide's time index is, whatever the feed's order.
      getProgrammesStartingInRange: (id: string, from: number, to: number) => (state.guide[id] ?? [])
        .filter(p => p.start.getTime() >= from && p.start.getTime() < to)
        .sort((a, b) => a.start.getTime() - b.start.getTime()),
      getProgrammeAtStart: (id: string, start: number, ordinal = 0) => (state.guide[id] ?? [])
        .filter(p => p.start.getTime() === start)[ordinal] ?? null,
      getSourceUrl: () => null,
    },
  };
});
vi.mock('../program-genres', () => ({
  ProgramGenres: { revision: 1, active: false },
  aiGenreTable: () => null,
  programGenreName: (programme: Programme) => programme.category,
}));
vi.mock('../parental-control', () => ({
  ParentalControlService: {
    get enabled() { return state.guarded.length > 0; },
    concealing: false,
    rulesRevision: 0,
    approvedSources: [],
    subscribe: () => () => undefined,
    protects: (request: { target: { channelKey?: string; itemId?: string } }) =>
      state.guarded.includes(request.target.channelKey ?? request.target.itemId ?? ''),
    liveProtection: () => (state.guarded.length
      ? { allowedKeys: [], protectedKeys: state.guarded.slice(), lockedGroups: [], approvedPlaylists: ['l1'] }
      : null),
    catalogProtection: () => (state.guarded.length
      ? {
        sourceApproved: true, lockedCategories: [], allowedItems: [], protectedItems: state.guarded.slice(),
        uncategorizedLocked: false,
      }
      : null),
  },
  liveParentalRequest: (channel: Channel) => ({ target: { kind: 'live-channel', channelKey: channel.id }, parents: [] }),
  catalogParentalRequest: (_kind: string, item: { id: string }) => ({ target: { kind: 'vod-item', itemId: item.id }, parents: [] }),
  vodParentalRequest: (item: { itemId: string; parentalItemId?: string }) =>
    ({ target: { kind: 'vod-item', itemId: item.parentalItemId ?? item.itemId }, parents: [] }),
  isVodConcealed: () => false,
  isSeriesConcealed: () => false,
}));
vi.mock('../xtream-archive', () => ({
  XtreamArchiveService: {
    isAvailable: (channel: Channel) => state.archive.includes(channel.id),
    load: async () => null,
  },
}));
vi.mock('../reminder-service', () => ({
  ReminderService: {
    has: (key: string, start: number) => state.reminders.some(r => r.channelKey === key && r.startMs === start),
  },
}));
vi.mock('../storage-service', () => ({
  StorageService: {
    getRecentlyWatchedLive: () => state.recent.map(channelKey => ({ channelKey, updatedAt: 1 })),
    getFavorites: () => state.favorites.slice(),
    isWatchlisted: (_account: string, kind: string, id: string) => state.watchlist.includes(`${kind}:${id}`),
  },
}));
vi.mock('../xtream-catalog', async () => {
  const { harness } = await import('../../test/companion-worker');
  return {
    loadAllVodStreams: pageLoads.vod,
    loadAllSeries: pageLoads.series,
    syncAllVodStreams: async () => harness.catalogRef('movies'),
    syncAllSeries: async () => harness.catalogRef('series'),
    getSearchCatalogExpiresAt: async () => Date.now() + 60 * 60 * 1000,
    onCatalogListRefreshed: () => () => undefined,
    forgetAdoptedList: () => undefined,
    isPartialCatalogList: () => false,
    WholeCatalogUnavailable: class extends Error {},
  };
});
vi.mock('../ask-search/catalog-source', async importOriginal => ({
  ...await importOriginal<typeof import('../ask-search/catalog-source')>(),
  askCatalogCategories: async () => ({ names: ['Comedy'], movies: new Map([['Comedy', ['c1']]]), series: new Map() }),
}));
vi.mock('../../utils/frame-slices', () => ({
  onFrameOrTimeout: (run: () => void) => { requestAnimationFrame(run); },
  runInFrameSlices: async (step: () => boolean) => {
    while (!step()) { /* run every slice now */ }
    return true;
  },
}));

import { CompanionAsk, cleanReason, type CompanionAskHost } from './companion-intent';
import { harness } from '../../test/companion-worker';
import type { PlayingSummary, SeekState } from './companion-state';
import type { CompanionReply } from '../../../shared/companion';
import type { VolumeStatus } from '../../../shared/volume';
import { CompanionSearch, programId } from './companion-search';
import { LlmError } from '../llm/client';

const HOUR = 60 * 60 * 1000;

// The list entry a row names for `key`, as the mocked exact stream key.
const cidAt = (key: string): string => `cid:${key}`;
// The id a row carries for a program.
const pidOf = (title: string, start: number, catchupId?: string): string => programId({ title, start, catchupId });
const NOW = Date.UTC(2026, 0, 1, 12);

const channel = (id: string, name: string, group: string): Channel => ({
  id, name, logo: '', group, url: `http://host/${id}`, extras: null, playlistIds: ['l1'],
  catchup: '', catchupSource: '', catchupDays: 0,
});

const programme = (title: string, start: number, stop: number, category = ''): Programme => ({
  title, category, description: '', icon: '', start: new Date(start), stop: new Date(stop),
});

const movie = (id: string, name: string): VodItem => ({
  accountId: 'a1', streamId: id, name, poster: '', rating: '7', categoryId: 'c1', containerExtension: 'mp4', year: 2020,
});

function reply(patch: Record<string, unknown>) {
  return {
    value: {
      action: 'search', track: -1, seconds: 0, channel: -1, types: [], keywords: [], groups: [], categories: [], genres: [],
      time: 'any', from_hour: -1, to_hour: -1, ...patch,
    },
    dropped: 0,
    cached: false,
  };
}

function makeHost(patch: Partial<CompanionAskHost> = {}) {
  const host = {
    account: vi.fn(() => ({ id: 'a1' }) as never),
    playing: vi.fn(() => ({
      kind: 'live' as const, title: 'Sports One', detail: '', channel: state.channels[0], catchupStart: null, paused: false,
    })),
    audioTracks: vi.fn(() => [
      { index: 0, label: 'Track 1', active: true },
      { index: 1, label: 'Track 2', active: false },
    ]),
    previousChannel: vi.fn((): string | null => null),
    selectAudioTrack: vi.fn(),
    subtitleTracks: vi.fn(() => [{ index: 0, label: 'Track 3', active: true }]),
    selectSubtitleTrack: vi.fn(),
    setPaused: vi.fn(),
    playChannel: vi.fn(() => ({ ok: true })),
    playChannelAt: vi.fn(() => ({ ok: true })),
    stepChannel: vi.fn((): CompanionReply => ({ ok: true })),
    openSection: vi.fn((): CompanionReply => ({ ok: true })),
    setFavorite: vi.fn((key: string, on: boolean): CompanionReply => {
      state.favorites = on ? state.favorites.concat(key) : state.favorites.filter(item => item !== key);
      return { ok: true };
    }),
    skipEpisode: vi.fn((): CompanionReply => ({ ok: true })),
    seekState: vi.fn((): SeekState | 'loading' | null => null),
    seekTo: vi.fn((): CompanionReply => ({ ok: true })),
    setWatchlist: vi.fn((): CompanionReply & { full?: true; same?: true } => ({ ok: true })),
    volume: vi.fn(async (): Promise<VolumeStatus> => ({ available: true, volume: 12, muted: false })),
    replay: vi.fn(async (): Promise<CompanionReply> => ({ ok: true })),
    program: vi.fn((key: string, _cid: string, start: number) => {
      state.reminders.push({ channelKey: key, startMs: start });
      return { ok: true, reminder: true };
    }),
    openTitle: vi.fn(() => ({ ok: true })),
    ...patch,
  };
  const search = new CompanionSearch();
  return { host, search, ask: new CompanionAsk(host, search) };
}

const signal = () => new AbortController().signal;
// The arguments a host method was called with.
const calls = (method: unknown) => (method as { mock: { calls: unknown[][] } }).mock.calls;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  run.mockReset();
  harness.reset(() => ({
    channels: state.channels, guide: state.guide, movies: state.movies, series: state.series, accountId: 'a1',
  }));
  state.channels = [
    channel('ch1', 'Sports One', 'Sports'),
    channel('ch2', 'News Two', 'News'),
    channel('ch3', 'Sports Locked', 'Locked group'),
  ];
  state.guide = {
    ch1: [
      programme('Alpha vs Bravo', NOW - HOUR, NOW + HOUR, 'Sports'),
      programme('Alpha vs Charlie', NOW + 6 * HOUR, NOW + 8 * HOUR, 'Sports'),
    ],
    ch2: [programme('Evening news', NOW + 5 * HOUR, NOW + 6 * HOUR, 'News')],
    ch3: [programme('Alpha locked', NOW + 7 * HOUR, NOW + 8 * HOUR, 'Sports')],
  };
  state.guarded = [];
  state.reminders = [];
  state.recent = [];
  state.favorites = [];
  state.watchlist = [];
  state.archive = [];
  state.movies = [];
  state.series = [];
});

describe('CompanionAsk', () => {
  it('switches to the audio track the request names, with an undo back', async () => {
    run.mockResolvedValueOnce(reply({ action: 'audio', track: 1 }));
    const { host, ask } = makeHost();
    const result = await ask.ask('english audio', 'en', signal());
    expect(host.selectAudioTrack).toHaveBeenCalledWith(1);
    expect(result).toEqual({
      ok: true,
      done: { kind: 'audio', title: 'Track 2', detail: '', undo: { type: 'audio-track', index: 0 } },
    });
    const sent = JSON.parse(run.mock.calls[0][0].user) as { audio: string[] };
    expect(sent.audio).toEqual(['0: Track 1', '1: Track 2']);
  });

  it('turns subtitles off and offers the previous track back', async () => {
    run.mockResolvedValueOnce(reply({ action: 'subtitles_off' }));
    const { host, ask } = makeHost();
    const result = await ask.ask('no subtitles', 'en', signal());
    expect(host.selectSubtitleTrack).toHaveBeenCalledWith(-1);
    expect(result.done).toEqual({ kind: 'subtitles-off', title: '', detail: '', undo: { type: 'subtitle-track', index: 0 } });
  });

  it('ignores a track number past the list', async () => {
    run.mockResolvedValueOnce(reply({ action: 'audio', track: 7 }));
    const { host, ask } = makeHost();
    expect((await ask.ask('track seven', 'en', signal())).done).toBeUndefined();
    expect(host.selectAudioTrack).not.toHaveBeenCalled();
  });

  it('does nothing once the phone that asked has gone', async () => {
    run.mockResolvedValueOnce(reply({ action: 'remind', keywords: ['Alpha'], types: ['program'] }));
    const { host, ask } = makeHost();
    const result = await ask.ask('remind me of the Alpha match', 'en', signal(), async () => false);
    expect(result).toEqual({ ok: false, error: 'cancelled' });
    expect(host.program).not.toHaveBeenCalled();
  });

  it('does nothing when the phone leaves while the request is still being worked out', async () => {
    run.mockResolvedValueOnce(reply({ action: 'remind', keywords: ['Alpha'], types: ['program'] }));
    const { host, ask } = makeHost();
    // Still there when the model answers; gone by the time it would act.
    const wanted = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValue(false);
    const result = await ask.ask('remind me of the Alpha match', 'en', signal(), wanted);
    expect(result).toEqual({ ok: false, error: 'cancelled' });
    expect(host.program).not.toHaveBeenCalled();
  });

  it('sets a reminder for the next matching program, never on a guarded channel', async () => {
    state.guarded = ['ch3'];
    run.mockResolvedValueOnce(reply({ action: 'remind', keywords: ['Alpha'], types: ['program'] }));
    const { host, ask } = makeHost();
    const result = await ask.ask('remind me of the Alpha match', 'en', signal());
    expect(host.program).toHaveBeenCalledWith('ch1', cidAt('ch1'), NOW + 6 * HOUR, expect.any(String), 0);
    expect(result.done).toEqual({
      kind: 'reminder', title: 'Alpha vs Charlie', detail: 'Sports One', start: NOW + 6 * HOUR,
      undo: { type: 'unremind', key: 'ch1', start: NOW + 6 * HOUR },
    });
    const message = run.mock.calls[0][0].user as string;
    expect(message).not.toContain('Locked group');
  });

  it('goes back to the channel on before the latest switch, though too brief for the history', async () => {
    state.recent = ['ch2'];
    run.mockResolvedValue(reply({ action: 'recent' }));
    const { host, ask } = makeHost({ previousChannel: () => 'ch3' });
    expect((await ask.ask('back to the last channel', 'en', signal())).done).toEqual({ kind: 'tune', title: 'Sports Locked', detail: '' });
    expect(host.playChannel).toHaveBeenLastCalledWith('ch3', cidAt('ch3'));
    // Away from live (a movie, a stop), the player's last live channel goes
    // first, ahead of a history that may not have it yet.
    const stopped = makeHost({ previousChannel: () => 'ch3', playing: () => null });
    state.recent = ['ch2', 'ch1'];
    run.mockResolvedValueOnce(reply({ action: 'recent' }));
    await stopped.ask.ask('back to live', 'en', signal());
    expect(stopped.host.playChannel).toHaveBeenLastCalledWith('ch3', cidAt('ch3'));
    // A word no channel is named ("live") names none to go back to.
    run.mockResolvedValueOnce(reply({ action: 'recent', keywords: ['live'] }));
    await stopped.ask.ask('back to live', 'en', signal());
    expect(stopped.host.playChannel).toHaveBeenCalledTimes(2);
    expect(stopped.host.playChannel).toHaveBeenLastCalledWith('ch3', cidAt('ch3'));
    // Nor does one only a group's name, or some other channel's name, has.
    state.channels.push(channel('ch5', 'Echo', 'Live TV'), channel('ch6', 'Olive', 'Food'));
    run.mockResolvedValueOnce(reply({ action: 'recent', keywords: ['live'] }));
    await stopped.ask.ask('back to live', 'en', signal());
    expect(stopped.host.playChannel).toHaveBeenCalledTimes(3);
    expect(stopped.host.playChannel).toHaveBeenLastCalledWith('ch3', cidAt('ch3'));
    // A channel named but not watched lately is none to go back to.
    run.mockResolvedValueOnce(reply({ action: 'recent', keywords: ['Bravo Four'] }));
    state.channels.push(channel('ch4', 'Bravo Four', 'News'));
    expect(await stopped.ask.ask('back to Bravo Four', 'en', signal()))
      .toEqual({ ok: true, results: { channels: [], programs: [], titles: [] } });
    // A request naming what to go back to still picks it from the rest.
    run.mockResolvedValue(reply({ action: 'recent', groups: ['News'] }));
    await ask.ask('back to the news channel from before', 'en', signal());
    expect(host.playChannel).toHaveBeenLastCalledWith('ch2', cidAt('ch2'));
  });

  it('goes back to a recent channel without telling the AI what was watched', async () => {
    state.recent = ['ch1', 'ch2'];
    run.mockResolvedValueOnce(reply({ action: 'recent', groups: ['News'] }));
    const { host, ask } = makeHost();
    const result = await ask.ask('back to the news channel from before', 'en', signal());
    expect(host.playChannel).toHaveBeenCalledWith('ch2', cidAt('ch2'));
    expect(result.done).toEqual({ kind: 'tune', title: 'News Two', detail: '' });
    expect(run.mock.calls[0][0].user).not.toContain('News Two');
  });

  it('picks movies from the library with the AI\'s reasons, keeping only listed titles', async () => {
    state.movies = [movie('m1', 'Alpha Movie'), movie('m2', 'Bravo Movie'), movie('m3', 'Charlie Movie')];
    run
      .mockResolvedValueOnce(reply({ action: 'search', types: ['movie'], categories: ['Comedy'] }))
      .mockResolvedValueOnce({
        value: { picks: [{ index: 1, reason: 'Light\nand quick.' }, { index: 9, reason: 'Invented' }] },
        dropped: 0,
        cached: false,
      });
    const { ask } = makeHost();
    const result = await ask.ask('something funny', 'zh-CN', signal()) as unknown as {
      results: { titles: Array<{ id: string }> };
      reasons: Record<string, string>;
    };
    expect(result.results.titles.map(title => title.id)).toEqual(['m2']);
    expect(result.reasons).toEqual({ 'movie:m2': 'Light and quick.' });
    const pick = JSON.parse(run.mock.calls[1][0].user) as { language: string; titles: string[] };
    expect(pick.language).toBe('Simplified Chinese');
    expect(pick.titles[0]).toBe('0: Alpha Movie · 2020 · 7');
  });

  it('plays the best pick when asked to start something', async () => {
    state.movies = [movie('m1', 'Alpha Movie'), movie('m2', 'Bravo Movie')];
    run
      .mockResolvedValueOnce(reply({ action: 'play', types: ['movie'], categories: ['Comedy'] }))
      .mockResolvedValueOnce({ value: { picks: [{ index: 0, reason: 'Fun.' }] }, dropped: 0, cached: false });
    const { host, ask } = makeHost();
    const result = await ask.ask('play a comedy', 'en', signal());
    expect(host.openTitle).toHaveBeenCalledWith('movie', 'm1');
    expect(result.done).toEqual({ kind: 'title', title: 'Alpha Movie', detail: '' });
  });

  it('tells the catch-up programme its replay plays among programmes starting together', async () => {
    state.guide.ch1.push(
      programme('First Half', NOW + 12 * HOUR, NOW + 13 * HOUR),
      programme('Second Half', NOW + 12 * HOUR, NOW + 14 * HOUR),
    );
    run.mockResolvedValue(reply({ action: 'info' }));
    const playing: PlayingSummary = {
      kind: 'catchup', title: 'Sports One', detail: '', channel: state.channels[0], catchupStart: NOW + 12 * HOUR,
      catchup: { title: 'Second Half', start: NOW + 12 * HOUR, stop: NOW + 14 * HOUR }, paused: false,
    };
    const { ask } = makeHost({ playing: () => playing });
    expect((await ask.ask('what is this?', 'en', signal())).done).toEqual({
      kind: 'info', title: 'Sports One', detail: 'Second Half', start: NOW + 12 * HOUR, stop: NOW + 14 * HOUR, playing: 'catchup',
    });
  });

  it('tells what plays now and next from the TV\'s own lists, the AI writing none of it', async () => {
    // The feed lists later programs first; next is still the two soonest.
    state.guide.ch1.push(
      programme('Late Show', NOW + 10 * HOUR, NOW + 11 * HOUR),
      programme('Night Talk', NOW + 8 * HOUR, NOW + 9 * HOUR),
    );
    state.guide.ch1.unshift(programme('Overnight', NOW + 20 * HOUR, NOW + 21 * HOUR));
    run.mockResolvedValue(reply({ action: 'info' }));
    let playing: PlayingSummary | null = {
      kind: 'live', title: 'Sports One', detail: '', channel: state.channels[0], catchupStart: null, paused: false,
    };
    const { host, ask } = makeHost({ playing: () => playing });
    const live = await ask.ask('what is on now?', 'en', signal());
    expect(live.done).toEqual({ kind: 'info', title: 'Sports One', detail: 'Alpha vs Bravo', start: NOW - HOUR, stop: NOW + HOUR, playing: 'live' });
    expect(live.results!.programs.map(row => row.title)).toEqual(['Alpha vs Charlie', 'Night Talk']);
    expect(host.playChannel).not.toHaveBeenCalled();
    // Nothing went to the AI about what plays.
    expect(run.mock.calls[0][0].user).not.toContain('Sports One');

    // Catch-up: the program at its start, and nothing next to remind of.
    playing = { kind: 'catchup', title: 'Sports One', detail: '', channel: state.channels[0], catchupStart: NOW + 6 * HOUR, paused: false };
    expect(await ask.ask('what is this?', 'en', signal())).toEqual({ ok: true, done: {
      kind: 'info', title: 'Sports One', detail: 'Alpha vs Charlie', start: NOW + 6 * HOUR, stop: NOW + 8 * HOUR, playing: 'catchup',
    }, results: { channels: [], programs: [], titles: [] } });

    playing = { kind: 'vod', title: 'Movie One', detail: '', channel: null, catchupStart: null, paused: false };
    expect((await ask.ask('what am I watching?', 'en', signal())).done).toEqual({ kind: 'info', title: 'Movie One', detail: '', playing: 'movie' });

    playing = null;
    expect(await ask.ask('what is on?', 'en', signal())).toEqual({ ok: true, done: { kind: 'info', title: '', detail: '', playing: 'none' } });
  });

  it('searches a request that names what to look for, though the AI read it as what plays', async () => {
    run.mockResolvedValue(reply({ action: 'info', keywords: ['Alpha'], types: ['program'] }));
    const { ask } = makeHost();
    const result = await ask.ask('what Alpha matches are on?', 'en', signal());
    expect(result.done).toBeUndefined();
    expect(result.results!.programs.map(row => row.title)).toContain('Alpha vs Charlie');

    // "Now" alone still asks what the TV plays; an hour asks for a time.
    run.mockResolvedValue(reply({ action: 'info', time: 'now' }));
    expect((await ask.ask('what is on now?', 'en', signal())).done?.kind).toBe('info');
    run.mockResolvedValue(reply({ action: 'info', time: 'today', from_hour: 18, to_hour: 20 }));
    expect((await ask.ask('what is on at six?', 'en', signal())).done).toBeUndefined();
  });

  it('names nothing guarded when asked what plays, only its kind', async () => {
    state.guarded = ['ch1', 'e1'];
    run.mockResolvedValue(reply({ action: 'info' }));
    let playing: PlayingSummary = {
      kind: 'live', title: 'Sports One', detail: '', channel: state.channels[0], catchupStart: null, paused: false,
    };
    const { ask } = makeHost({ playing: () => playing });
    expect(await ask.ask('what is on now?', 'en', signal())).toEqual({ ok: true, done: { kind: 'info', title: '', detail: '', playing: 'live' } });
    playing = {
      kind: 'vod', title: 'Series Nine', detail: 'Pilot', channel: null, catchupStart: null, paused: false,
      vod: { kind: 'episode', itemId: 'e1' } as never,
    };
    expect(await ask.ask('what is on now?', 'en', signal())).toEqual({ ok: true, done: { kind: 'info', title: '', detail: '', playing: 'episode' } });
  });

  it('leaves a guarded channel unnamed when it pauses what plays', async () => {
    state.guarded = ['ch3'];
    run.mockResolvedValueOnce(reply({ action: 'pause' }));
    const { host, ask } = makeHost({
      playing: vi.fn(() => ({
        kind: 'live' as const, title: 'Sports Locked', detail: '', channel: state.channels[2], catchupStart: null, paused: false,
      })),
    });
    const result = await ask.ask('pause', 'en', signal());
    expect(host.setPaused).toHaveBeenCalledWith(true);
    expect(result.done).toEqual({ kind: 'playback', title: '', detail: '' });
  });

  it('leaves a guarded movie or episode unnamed when it pauses what plays', async () => {
    state.guarded = ['s9'];
    run.mockResolvedValueOnce(reply({ action: 'pause' }));
    const vod = {
      url: 'http://host/a', title: 'Series Nine', poster: '', accountId: 'x1', itemId: 'e1',
      kind: 'episode' as const, categoryId: '2', parentalItemId: 's9', subtitles: [],
    };
    const { ask } = makeHost({
      playing: vi.fn(() => ({
        kind: 'vod' as const, title: 'Series Nine', detail: '', channel: null, vod, catchupStart: null, paused: false,
      })),
    });
    expect((await ask.ask('pause', 'en', signal())).done).toEqual({ kind: 'playback', title: '', detail: '' });
  });

  it('lets the AI pick from the whole library when asked for movies with nothing that names a title', async () => {
    state.movies = [movie('m1', 'Delta Movie'), { ...movie('m2', 'Echo Movie'), rating: '9', year: 2024 }, movie('m3', 'Foxtrot Movie')];
    for (const keywords of [[], ['2020', 'top rated']]) {
      run.mockReset();
      run.mockResolvedValueOnce(reply({ action: 'search', types: ['movie'], keywords }));
      run.mockResolvedValueOnce({ value: { picks: [{ index: 0, reason: 'Rated highest.' }] }, dropped: 0, cached: false });
      const { ask } = makeHost();
      const result = await ask.ask('recommend a recent top-rated movie', 'en', signal());
      // The best rated and newest go first to the AI, which picks.
      expect(run.mock.calls[1][0].user as string, keywords.join()).toContain('Echo Movie');
      expect(result.results!.titles.map(row => row.name), keywords.join()).toEqual(['Echo Movie']);
    }
  });

  it('lets the phone open the titles the AI picked, without a search first', async () => {
    state.movies = [movie('m1', 'Alpha Movie'), movie('m2', 'Bravo Movie')];
    run
      .mockResolvedValueOnce(reply({ action: 'search', types: ['movie'], categories: ['Comedy'] }))
      .mockResolvedValueOnce({ value: { picks: [{ index: 1, reason: 'Fun.' }] }, dropped: 0, cached: false });
    const { ask, search } = makeHost();
    await ask.ask('something funny', 'en', signal());
    expect(search.findTitle('movie', 'm2', 'a1')).toEqual(state.movies[1]);
  });

  it('opens the title a request names rather than a channel it only loosely matches', async () => {
    state.channels.push(channel('ch4', 'Delta TV', 'Movies'));
    state.movies = [movie('m4', 'Delta')];
    run.mockResolvedValueOnce(reply({ action: 'play', keywords: ['Delta'] }));
    const { host, ask } = makeHost();
    const result = await ask.ask('play Delta', 'en', signal());
    expect(host.playChannel).not.toHaveBeenCalled();
    expect(host.openTitle).toHaveBeenCalledWith('movie', 'm4');
    expect(result.done).toEqual({ kind: 'title', title: 'Delta', detail: '' });
  });

  it('tunes or opens nothing, but lists what it found, when the exact channel lookup cannot answer', async () => {
    state.channels.push(channel('ch4', 'Golf TV', 'Sports'));
    const asked = async (keywords: string[]) => {
      run.mockReset();
      run.mockResolvedValueOnce(reply({ action: 'play', keywords }));
      const { host, ask, search } = makeHost();
      vi.spyOn(search, 'exactChannel').mockResolvedValue(undefined);
      const result = await ask.ask(`play ${keywords[0]}`, 'en', signal());
      expect(host.playChannel, keywords.join()).not.toHaveBeenCalled();
      expect(host.openTitle, keywords.join()).not.toHaveBeenCalled();
      expect(result.done, keywords.join()).toBeUndefined();
      return result.results!;
    };
    // One loose channel alone.
    expect((await asked(['Golf'])).channels.map(row => row.key)).toEqual(['ch4']);
    // A program on air it names.
    expect((await asked(['Bravo'])).programs.map(row => row.title)).toContain('Alpha vs Bravo');
    // A loose channel and a title.
    state.movies = [movie('m4', 'Golf')];
    const both = await asked(['Golf']);
    expect(both.channels.map(row => row.key)).toEqual(['ch4']);
    expect(both.titles.map(row => row.name)).toEqual(['Golf']);
  });

  it('tunes no channel a request only loosely names where an incomplete category list holds a title it names', async () => {
    state.channels.push(channel('ch4', 'Golf TV', 'Sports'));
    // A catalog missing categories, which may hide a better title.
    harness.overrides.set('search.catalog', async payload => ({
      ...await harness.direct('search.catalog', payload) as object,
      incomplete: { movies: true, series: false },
    }));
    const asked = async () => {
      run.mockReset();
      run
        .mockResolvedValueOnce(reply({ action: 'play', keywords: ['Golf'], categories: ['Comedy'] }))
        .mockResolvedValueOnce({ value: { picks: [{ index: 0, reason: 'Fits.' }] }, dropped: 0, cached: false });
      const { host, ask } = makeHost();
      await ask.ask('play the golf comedy', 'en', signal());
      return { named: calls(host.playChannel).map(call => call[0]), opened: calls(host.openTitle).length };
    };
    state.movies = [movie('m1', 'Alpha Movie'), movie('m2', 'Golf Movie')];
    expect(await asked()).toEqual({ named: [], opened: 0 });
    // No title there the words name: the one channel they find tunes.
    state.movies = [movie('m1', 'Alpha Movie')];
    expect(await asked()).toEqual({ named: ['ch4'], opened: 0 });
  });

  describe('once the phone stops waiting during the last lookup', () => {
    // The phone leaves while the worker answers the nth channels question of this kind.
    const leaveDuring = (kind: string, nth = 1) => {
      let asked = 0;
      harness.overrides.set('search.channels', async (payload) => {
        if ((payload as { op: { kind: string } }).op.kind === kind) asked++;
        return harness.direct('search.channels', payload);
      });
      return async () => asked < nth;
    };

    it('tunes no channel the request names exactly', async () => {
      state.channels.push(channel('ch6', 'Delta-7', 'Sports'));
      run.mockResolvedValueOnce(reply({ action: 'play', keywords: ['Delta7'] }));
      const { host, ask } = makeHost();
      // The first finds the programs on a channel named so; the last picks the channel.
      expect(await ask.ask('play Delta7', 'en', signal(), leaveDuring('exact', 2))).toEqual({ ok: false, error: 'cancelled' });
      expect(host.playChannel).not.toHaveBeenCalled();
    });

    it('opens no title the request names', async () => {
      state.movies = [movie('m4', 'Delta')];
      run.mockResolvedValueOnce(reply({ action: 'play', keywords: ['Delta'] }));
      const { host, ask } = makeHost();
      expect(await ask.ask('play Delta', 'en', signal(), leaveDuring('exact', 2))).toEqual({ ok: false, error: 'cancelled' });
      expect(host.openTitle).not.toHaveBeenCalled();
    });

    it('tunes no channel by number', async () => {
      run.mockResolvedValueOnce(reply({ action: 'play', channel: 2 }));
      const { host, ask } = makeHost();
      expect(await ask.ask('channel 2', 'en', signal(), leaveDuring('spoken'))).toEqual({ ok: false, error: 'cancelled' });
      expect(host.playChannelAt).not.toHaveBeenCalled();
    });

    it('tunes no channel by a name with the number', async () => {
      state.channels.push(channel('ch10', 'Delta 99', 'News'));
      run.mockResolvedValueOnce(reply({ action: 'play', channel: 99 }));
      const { host, ask } = makeHost();
      expect(await ask.ask('play Delta 99', 'en', signal(), leaveDuring('spoken'))).toEqual({ ok: false, error: 'cancelled' });
      expect(host.playChannel).not.toHaveBeenCalled();
    });

    it('tunes no channel watched before', async () => {
      state.recent = ['ch1', 'ch2'];
      run.mockResolvedValueOnce(reply({ action: 'recent', keywords: ['News'] }));
      const { host, ask } = makeHost();
      expect(await ask.ask('back to the news channel', 'en', signal(), leaveDuring('exact'))).toEqual({ ok: false, error: 'cancelled' });
      expect(host.playChannel).not.toHaveBeenCalled();
    });

    it('changes no favorite the request names', async () => {
      run.mockResolvedValueOnce(reply({ action: 'favorite_add', keywords: ['news two'] }));
      const { host, ask } = makeHost();
      expect(await ask.ask('favorite News Two', 'en', signal(), leaveDuring('exact'))).toEqual({ ok: false, error: 'cancelled' });
      expect(host.setFavorite).not.toHaveBeenCalled();
    });

    it('changes no volume once the TV answered for its sound', async () => {
      run.mockResolvedValueOnce(reply({ action: 'mute' }));
      const { host, ask } = makeHost();
      let left = false;
      vi.mocked(host.volume).mockImplementationOnce(async () => {
        left = true;
        return { available: true, volume: 12, muted: false };
      });
      expect(await ask.ask('mute', 'en', signal(), async () => !left)).toEqual({ ok: false, error: 'cancelled' });
      expect(calls(host.volume)).toEqual([['status']]);
    });
  });

  // What a request tuned: list places by number, channel keys by name.
  const tuneWith = async (text: string, patch: Record<string, unknown>, picks = false) => {
    run.mockReset();
    run.mockResolvedValueOnce(reply(patch));
    if (picks) run.mockResolvedValueOnce({ value: { picks: [{ index: 0, reason: 'Fits.' }] }, dropped: 0, cached: false });
    const { host, ask } = makeHost();
    const result = await ask.ask(text, 'en', signal());
    return {
      places: calls(host.playChannelAt).map(call => call[0]),
      named: calls(host.playChannel).map(call => call[0]),
      opened: calls(host.openTitle).map(call => call[1]),
      result,
    };
  };

  it('tunes the channel a request gives by number, as the remote\'s digits do', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    // The same stream earlier in the list: the place asked for still wins.
    state.channels.push(channel('ch1', 'Sports One', 'Copy'));
    const byNumber = await tuneWith('channel 4', { action: 'play', channel: 4 });
    expect(byNumber.places).toEqual([3]);
    expect(byNumber.result.done).toEqual({ kind: 'tune', title: 'Sports One', detail: 'Alpha vs Bravo' });
    expect(logged.mock.calls.map(args => args.join(' ')).join('\n')).toContain('path=number');
    // Full-width digits, a number in words (a small model may also give the
    // words as keywords), and a search the AI mislabeled.
    expect((await tuneWith('切到２台', { action: 'play', channel: 2 })).places).toEqual([1]);
    expect((await tuneWith('切到二台', { action: 'play', channel: 2, keywords: ['二台'] })).places).toEqual([1]);
    // The number alone in words is how the request said it, not a title,
    // nor a name of the channels with that digit in theirs.
    state.channels.push(channel('ch12', 'Golf 2', 'Misc'));
    expect((await tuneWith('切到二台', { action: 'play', channel: 2, keywords: ['二'] })).places).toEqual([1]);
    expect((await tuneWith('switch to 2', { action: 'search', channel: 2 })).places).toEqual([1]);
    // A model that echoes the request as a keyword, beside a short channel name.
    state.channels.push(channel('ch9', 'E', 'Kids'));
    expect((await tuneWith('切到2台', { action: 'play', channel: 2, keywords: ['2台 E'] })).places).toEqual([1]);
    logged.mockRestore();
  });

  it('reads a guarded place as an empty one, not as something to hide', async () => {
    state.guarded = ['ch3'];
    const asked = async (number: number) => {
      const { places, named, result } = await tuneWith(`sports on ${String(number)}`, { action: 'play', channel: number, keywords: ['Sports'] });
      return { places, named, result };
    };
    const guarded = await asked(3);
    // Neither tunes the place; both go on to the one channel the words find.
    expect(guarded).toMatchObject({ places: [], named: ['ch1'] });
    expect(guarded).toEqual(await asked(9));
  });

  it('distrusts a channel number the request doesn\'t give, or one that is part of a name or title', async () => {
    state.channels.push(channel('ch4', 'Sports 1 HD', 'Sports'), channel('ch5', 'Alpha-5', 'Sports'));
    // The AI's number isn't in the request.
    expect((await tuneWith('play the 5 o\'clock news', { action: 'play', channel: 1, keywords: ['News'] })).places).toEqual([]);
    expect((await tuneWith('２台的新闻', { action: 'play', channel: 4, keywords: ['News'] })).places).toEqual([]);
    // A channel named with the number, however it's written, tunes by name.
    const loose = await tuneWith('play Sports 1', { action: 'play', channel: 1, keywords: ['Sports 1'] });
    expect(loose).toMatchObject({ places: [], named: ['ch4'] });
    expect(await tuneWith('切到 Alpha5', { action: 'play', channel: 5, keywords: ['Alpha5'] })).toMatchObject({ places: [], named: ['ch5'] });
    // The request names a channel with the number though the AI read only a
    // number: with another channel at that number, both are offered, the
    // longest name said first; a name that is only the number doesn't count.
    state.channels.push(channel('ch6', 'Bravo 4', 'News'), channel('ch7', 'Bravo 4 HD', 'News'), channel('ch8', '2', 'Misc'),
      channel('ch10', 'Delta 99', 'News'));
    const offered = (outcome: { result: { results?: { channels: Array<{ key: string }> } } }) =>
      (outcome.result.results?.channels ?? []).map(row => row.key);
    const both = await tuneWith('play Bravo 4 HD', { action: 'play', channel: 4 });
    expect(both).toMatchObject({ places: [], named: [] });
    expect(offered(both)).toEqual(['ch7', 'ch4']);
    // The row for the number carries its place, so its Play tunes that place.
    expect(both.result.results!.channels.map(row => row.index)).toEqual([undefined, 3]);
    expect(offered(await tuneWith('play bravo-4', { action: 'play', channel: 4 }))).toEqual(['ch6', 'ch4']);
    // With nothing else at that number, or the same channel there, it tunes.
    expect(await tuneWith('play Delta 99', { action: 'play', channel: 99 })).toMatchObject({ places: [], named: ['ch10'] });
    expect(await tuneWith('play Alpha-5', { action: 'play', channel: 5 })).toMatchObject({ places: [], named: ['ch5'] });
    // A number in words reads as digits, so a channel the request then names is offered too.
    state.channels.push(channel('ch11', '5台', 'Misc'));
    expect(offered(await tuneWith('切到五台', { action: 'play', channel: 5 }))).toEqual(['ch11', 'ch5']);
    expect((await tuneWith('切到2台', { action: 'play', channel: 2 })).places).toEqual([1]);
    // A numbered name the request doesn't say stays out of the way.
    expect((await tuneWith('channel 4', { action: 'play', channel: 4 })).places).toEqual([3]);
    // A guarded name reads as no name: the number tunes, as with no such channel.
    state.guarded = ['ch6'];
    expect(await tuneWith('play Bravo 4', { action: 'play', channel: 4 })).toMatchObject({ places: [3], named: [] });
    state.guarded = [];
    // A number that is a title, in a list long enough to have a channel there.
    for (let n = 0; n < 2000; n += 1) state.channels.push(channel(`x${String(n)}`, 'Filler', 'Filler'));
    state.movies = [movie('m9', '4096')];
    expect(await tuneWith('play 4096', { action: 'play', channel: 4096, keywords: ['4096'] }, true))
      .toMatchObject({ places: [], opened: ['m9'] });
  });

  it('tunes a channel the request names however it spaces, marks, or numbers it', async () => {
    state.channels.push(channel('ch6', 'Delta-7', 'Sports'), channel('ch7', 'Echo-15', 'Sports'));
    // A movie the loose match also finds, which a channel named exactly beats.
    state.movies = [movie('m7', 'Delta Seven')];
    // Echo十五 is one the loose search can't find, so the whole list is read.
    for (const [keywords, key] of [[['Delta7'], 'ch6'], [['delta 7'], 'ch6'], [['Delta七'], 'ch6'], [['Ｄｅｌｔａ７'], 'ch6'],
      [['Echo十五'], 'ch7'], [['Echo十五', 'Delta7'], 'ch7']] as const) {
      run.mockReset();
      run.mockResolvedValueOnce(reply({ action: 'play', keywords }));
      const { host, ask } = makeHost();
      await ask.ask(`play ${keywords[0]}`, 'en', signal());
      expect(calls(host.playChannel).map(call => call[0]), keywords.join()).toEqual([key]);
      expect(host.openTitle, keywords.join()).not.toHaveBeenCalled();
    }
  });

  it('tunes the channel a request names before anything on air the loose search finds', async () => {
    state.channels.push(channel('ch6', 'Delta-7', 'Sports'), channel('ch7', 'Foxtrot', 'Sports'));
    // On air elsewhere and found by the loose search, but not what was named.
    state.guide.ch7 = [programme('Delta 7 Preview', NOW - HOUR, NOW + HOUR, 'Sports')];
    run.mockResolvedValueOnce(reply({ action: 'play', keywords: ['Delta7', 'Delta 7'] }));
    const { host, ask } = makeHost({ account: vi.fn(() => null) });
    const result = await ask.ask('play Delta 7', 'en', signal());
    expect(calls(host.playChannel).map(call => call[0])).toEqual(['ch6']);
    expect(result.done).toMatchObject({ kind: 'tune', title: 'Delta-7' });
  });

  it('lists a channel the request only loosely names, and tunes one with a picture quality added', async () => {
    state.channels.push(channel('ch6', 'Delta East', 'News'), channel('ch8', 'Delta North', 'News'), channel('ch7', 'Golf 2 HD', 'Sports'),
      channel('ch9', 'XX: Hotel HD', 'Misc'), channel('ch10', '|XX| India 4K', 'Misc'),
      // Look-alikes the loose search also finds, so only the tag-and-quality rule picks.
      channel('ch11', 'Hotel Plaza', 'Misc'), channel('ch12', 'India Gate', 'Misc'));
    // "Delta" names neither exactly: the search finds both, and the phone picks.
    run.mockResolvedValueOnce(reply({ action: 'play', keywords: ['Delta'] }));
    const { host, ask } = makeHost({ account: vi.fn(() => null) });
    const loose = await ask.ask('play Delta', 'en', signal());
    expect(host.playChannel).not.toHaveBeenCalled();
    expect(loose.results!.channels.map(row => row.key)).toEqual(expect.arrayContaining(['ch6', 'ch8']));
    run.mockResolvedValueOnce(reply({ action: 'play', keywords: ['Golf 2'] }));
    await ask.ask('play Golf 2', 'en', signal());
    expect(host.playChannel).toHaveBeenCalledWith('ch7', cidAt('ch7'));
    // A name with a word and a colon at the front keeps it: "Echo" is the movie.
    state.channels.push(channel('ch13', 'Kilo: Echo', 'Misc'));
    state.movies = [movie('m5', 'Echo')];
    run.mockResolvedValueOnce(reply({ action: 'play', keywords: ['Echo'] }));
    const withAccount = makeHost();
    await withAccount.ask.ask('play Echo', 'en', signal());
    expect(withAccount.host.playChannel).not.toHaveBeenCalled();
    expect(withAccount.host.openTitle).toHaveBeenCalledWith('movie', 'm5');
    // A country tag at the front and a quality at the end, as many lists write them.
    for (const [keyword, key] of [['Hotel', 'ch9'], ['India', 'ch10']]) {
      run.mockResolvedValueOnce(reply({ action: 'play', keywords: [keyword] }));
      await ask.ask(`play ${keyword}`, 'en', signal());
      expect(host.playChannel, keyword).toHaveBeenLastCalledWith(key, cidAt(key));
    }
  });

  it('steps channels, changes the sound, and says plainly what it cannot do', async () => {
    const { host, ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'channel_up' }));
    expect((await ask.ask('next channel', 'en', signal())).done).toMatchObject({ kind: 'tune', title: 'Sports One' });
    expect(host.stepChannel).toHaveBeenCalledWith(true);
    // A movie on has no channel to step from.
    run.mockResolvedValueOnce(reply({ action: 'channel_up' }));
    vi.mocked(host.stepChannel).mockReturnValueOnce({ ok: false, error: 'unavailable' });
    expect((await ask.ask('next channel', 'en', signal())).done).toEqual({ kind: 'unsupported', title: '', detail: '' });
    // Nothing on: says so. A step that went nowhere finds nothing; a busy TV says it is.
    run.mockResolvedValueOnce(reply({ action: 'channel_down' }));
    vi.mocked(host.stepChannel).mockReturnValueOnce({ ok: false, error: 'idle' });
    expect((await ask.ask('channel down', 'en', signal())).done).toEqual({ kind: 'info', title: '', detail: '', playing: 'none' });
    run.mockResolvedValueOnce(reply({ action: 'channel_down' }));
    vi.mocked(host.stepChannel).mockReturnValueOnce({ ok: false, error: 'missing' });
    expect(await ask.ask('channel down', 'en', signal())).toEqual({ ok: true, results: { channels: [], programs: [], titles: [] } });
    run.mockResolvedValueOnce(reply({ action: 'channel_down' }));
    vi.mocked(host.stepChannel).mockReturnValueOnce({ ok: false, error: 'busy' });
    expect(await ask.ask('channel down', 'en', signal())).toEqual({ ok: false, error: 'busy' });

    for (const [action, step] of [['volume_up', 'up'], ['volume_down', 'down'], ['mute', 'mute'], ['unmute', 'unmute']] as const) {
      run.mockResolvedValueOnce(reply({ action }));
      const result = await ask.ask(action, 'en', signal());
      expect(host.volume).toHaveBeenCalledWith('status');
      expect(host.volume).toHaveBeenLastCalledWith(step);
      expect(result).toEqual({ ok: true, done: { kind: 'volume', title: '', detail: '' }, volume: { available: true, volume: 12, muted: false } });
    }
    // Where the TV keeps its sound to itself, the phone can't do it; where it
    // can and didn't answer this time, it may next time.
    vi.mocked(host.volume).mockResolvedValueOnce({ available: false, volume: null, muted: null });
    run.mockResolvedValueOnce(reply({ action: 'mute' }));
    expect((await ask.ask('mute', 'en', signal())).done).toEqual({ kind: 'unsupported', title: '', detail: '' });
    vi.mocked(host.volume).mockResolvedValueOnce({ available: true, volume: 12, muted: false })
      .mockResolvedValueOnce({ available: false, volume: null, muted: null });
    run.mockResolvedValueOnce(reply({ action: 'mute' }));
    expect(await ask.ask('mute', 'en', signal())).toEqual({ ok: false, error: 'unavailable' });

    run.mockResolvedValueOnce(reply({ action: 'unsupported' }));
    expect(await ask.ask('turn off the TV', 'en', signal())).toEqual({ ok: true, done: { kind: 'unsupported', title: '', detail: '' } });
    // Words that name something still find it below the note.
    run.mockResolvedValueOnce(reply({ action: 'unsupported', keywords: ['News'] }));
    const named = await ask.ask('watch yesterday\'s news again', 'en', signal());
    expect(named.done).toEqual({ kind: 'unsupported', title: '', detail: '' });
    expect(named.results!.channels.map(row => row.key)).toContain('ch2');
    expect(host.setPaused).not.toHaveBeenCalled();
  });

  it('tells the AI the language the list is written in, where its script tells it', async () => {
    run.mockResolvedValue(reply({ action: 'search' }));
    const { ask } = makeHost();
    await ask.ask('news', 'en', signal());
    expect(JSON.parse(run.mock.calls[0][0].user as string).names_language).toBeUndefined();
    state.channels = ['频道一', '频道二', 'Alpha'].map((name, n) => channel(`z${String(n)}`, name, 'Misc'));
    const fresh = makeHost();
    await fresh.ask.ask('news', 'en', signal());
    expect(JSON.parse(run.mock.calls[1][0].user as string).names_language).toBe('Chinese');
  });

  it('never takes a program that already aired for one on air, but replays it where it can', async () => {
    state.guide.ch2 = [programme('Delta Report', NOW - 26 * HOUR, NOW - 25 * HOUR)];
    run.mockResolvedValueOnce(reply({ action: 'play', keywords: ['Delta Report'], time: 'yesterday' }));
    const { host, ask } = makeHost({ account: vi.fn(() => null) });
    const result = await ask.ask('play yesterday\'s Delta Report', 'en', signal());
    expect(host.playChannel).not.toHaveBeenCalled();
    // Aired, playing it is a replay; with no catch-up, said so.
    expect(result.done).toEqual({ kind: 'no-replay', title: '', detail: '' });
    expect(result.results!.programs.map(row => [row.title, row.aired, row.replay])).toEqual([['Delta Report', true, false]]);
    state.archive = ['ch2'];
    run.mockResolvedValueOnce(reply({ action: 'play', keywords: ['Delta Report'], time: 'yesterday' }));
    expect((await ask.ask('play yesterday\'s Delta Report', 'en', signal())).done).toMatchObject({ kind: 'replay', title: 'Delta Report' });
    expect(host.replay).toHaveBeenCalledWith('ch2', cidAt('ch2'), NOW - 26 * HOUR, expect.any(String), expect.any(Function), 0);
  });

  it('still tunes a channel the request names exactly', async () => {
    state.channels.push(channel('ch4', 'Delta', 'Movies'));
    state.movies = [movie('m4', 'Delta Movie')];
    run.mockResolvedValueOnce(reply({ action: 'play', keywords: ['Delta'] }));
    const { host, ask } = makeHost();
    await ask.ask('play Delta', 'en', signal());
    expect(host.playChannel).toHaveBeenCalledWith('ch4', cidAt('ch4'));
  });

  it('names a new playlist\'s groups even when it has as many channels as the old one', async () => {
    run.mockResolvedValue(reply({ action: 'search' }));
    const { ask } = makeHost();
    await ask.ask('anything', 'en', signal());
    state.channels = [channel('ch7', 'Echo', 'Echo group'), channel('ch8', 'Foxtrot', 'Foxtrot group'), channel('ch9', 'Golf', 'Golf group')];
    await ask.ask('anything else', 'en', signal());
    expect(run.mock.calls[1][0].user).toContain('Echo group');
  });

  it('reports a spent AI limit apart from other failures', async () => {
    run.mockRejectedValueOnce(new LlmError('cap', 'Daily cap'));
    const { ask } = makeHost();
    expect(await ask.ask('anything', 'en', signal())).toEqual({ ok: false, error: 'limit' });
    run.mockRejectedValueOnce(new LlmError('network', 'Down'));
    expect(await ask.ask('anything', 'en', signal())).toEqual({ ok: false, error: 'failed' });
  });
});

describe('CompanionAsk TV actions', () => {
  const EMPTY = { ok: true, results: { channels: [], programs: [], titles: [] } };

  it('opens the guide or settings, unless something on the TV owns the keys', async () => {
    const { host, ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'open_guide' }));
    expect(await ask.ask('open the guide', 'en', signal()))
      .toEqual({ ok: true, done: { kind: 'section', title: '', detail: '', section: 'epg' } });
    run.mockResolvedValueOnce(reply({ action: 'open_settings' }));
    expect((await ask.ask('settings', 'en', signal())).done).toMatchObject({ kind: 'section', section: 'settings' });
    expect(calls(host.openSection)).toEqual([['epg'], ['settings']]);
    run.mockResolvedValueOnce(reply({ action: 'open_guide' }));
    vi.mocked(host.openSection).mockReturnValueOnce({ ok: false, error: 'busy' });
    expect(await ask.ask('open the guide', 'en', signal())).toEqual({ ok: false, error: 'busy' });
  });

  it('adds the playing channel to favorites, with an undo, and none when already so', async () => {
    const { host, ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'favorite_add' }));
    expect((await ask.ask('add this to favorites', 'en', signal())).done).toEqual({
      kind: 'favorite', title: 'Sports One', detail: '', on: true, undo: { type: 'favorite', key: 'ch1', on: false },
    });
    expect(state.favorites).toEqual(['ch1']);
    run.mockResolvedValueOnce(reply({ action: 'favorite_add' }));
    expect((await ask.ask('add this to favorites', 'en', signal())).done)
      .toEqual({ kind: 'favorite', title: 'Sports One', detail: '', on: true, already: true });
    run.mockResolvedValueOnce(reply({ action: 'favorite_remove' }));
    expect((await ask.ask('remove this favorite', 'en', signal())).done).toMatchObject({
      on: false, undo: { type: 'favorite', key: 'ch1', on: true },
    });
    expect(calls(host.setFavorite)).toEqual([['ch1', true], ['ch1', true], ['ch1', false]]);
  });

  it('neither favorites nor goes live on the channel a rebind put in place of a guarded catch-up', async () => {
    state.guarded = ['ch3'];
    const { host, ask } = makeHost();
    vi.mocked(host.playing).mockReturnValue({
      kind: 'catchup', title: 'Sports One', detail: '', channel: state.channels[0], catchupStart: NOW - HOUR,
      catchup: { title: 'Final', start: NOW - HOUR, stop: NOW + HOUR, channel: state.channels[2] }, paused: false,
    } as never);
    run.mockResolvedValueOnce(reply({ action: 'favorite_add' }));
    expect(await ask.ask('add this to favorites', 'en', signal())).toEqual(EMPTY);
    expect(host.setFavorite).not.toHaveBeenCalled();
    // Nor does it go live on the channel the rebind put in its place.
    run.mockResolvedValueOnce(reply({ action: 'go_live' }));
    expect((await ask.ask('back to live', 'en', signal())).done).toEqual({ kind: 'unsupported', title: '', detail: '' });
    expect(host.playChannel).not.toHaveBeenCalled();
  });

  it('favorites the channel a request names, never a guarded or loosely named one', async () => {
    state.channels.push(channel('ch4', 'News Three', 'News'), channel('ch5', 'Echo', 'Kids'));
    state.guarded = ['ch3'];
    const { host, ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'favorite_add', keywords: ['news two'] }));
    expect((await ask.ask('favorite News Two', 'en', signal())).done).toMatchObject({ kind: 'favorite', title: 'News Two' });
    // A loose name is listed, not taken, though it finds one channel, and says so.
    run.mockResolvedValueOnce(reply({ action: 'favorite_add', keywords: ['news'] }));
    const loose = await ask.ask('favorite news', 'en', signal());
    expect(loose.done).toEqual({ kind: 'pick', title: '', detail: '' });
    expect(loose.results!.channels.map(row => row.name)).toEqual(['News Two', 'News Three']);
    run.mockResolvedValueOnce(reply({ action: 'favorite_add', keywords: ['Sports'] }));
    expect((await ask.ask('favorite the sports channel', 'en', signal())).results!.channels.map(row => row.name))
      .toEqual(['Sports One']);
    run.mockResolvedValueOnce(reply({ action: 'favorite_add', keywords: ['Sports Locked'] }));
    expect(await ask.ask('favorite Sports Locked', 'en', signal())).toEqual(EMPTY);
    // A guarded channel playing is no channel to add.
    state.guarded = ['ch1', 'ch3'];
    run.mockResolvedValueOnce(reply({ action: 'favorite_add' }));
    expect(await ask.ask('add this to favorites', 'en', signal())).toEqual(EMPTY);
    // A group, or a word only a group's name has, names no one channel; nor is it the one playing.
    state.guarded = ['ch3'];
    run.mockResolvedValueOnce(reply({ action: 'favorite_add', groups: ['Sports'] }));
    expect(await ask.ask('add the sports channels to favorites', 'en', signal())).toEqual(EMPTY);
    run.mockResolvedValueOnce(reply({ action: 'favorite_add', keywords: ['Kids'] }));
    expect(await ask.ask('favorite kids', 'en', signal())).toEqual(EMPTY);
    expect(calls(host.setFavorite)).toEqual([['ch2', true]]);
    run.mockResolvedValueOnce(reply({ action: 'favorite_add' }));
    vi.mocked(host.playing).mockReturnValue(null as never);
    expect((await ask.ask('add this to favorites', 'en', signal())).done).toMatchObject({ kind: 'info', playing: 'none' });
    // A movie playing is no channel to add.
    run.mockResolvedValueOnce(reply({ action: 'favorite_add' }));
    vi.mocked(host.playing).mockReturnValue({ kind: 'vod', title: 'Movie One', detail: '', channel: null, catchupStart: null, paused: false } as never);
    expect((await ask.ask('add this to favorites', 'en', signal())).done).toEqual({ kind: 'unsupported', title: '', detail: '' });
  });

  it('favorites or records the channel a request numbers, never a guarded one or the one playing instead', async () => {
    state.guarded = ['ch3'];
    state.channels.push(channel('ch4', 'Delta', 'News'), channel('ch5', 'Bravo 4 East', 'News'));
    const { host, ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'favorite_add', channel: 2 }));
    expect((await ask.ask('add channel 2 to favorites', 'en', signal())).done).toMatchObject({ kind: 'favorite', title: 'News Two' });
    run.mockResolvedValueOnce(reply({ action: 'favorite_add', channel: 3 }));
    expect(await ask.ask('add channel 3 to favorites', 'en', signal())).toEqual(EMPTY);
    // A number other than the request's is the AI's own: the one playing.
    run.mockResolvedValueOnce(reply({ action: 'favorite_add', channel: 2 }));
    expect((await ask.ask('favorite this 4K channel', 'en', signal())).done).toMatchObject({ title: 'Sports One' });
    expect(calls(host.setFavorite)).toEqual([['ch2', true], ['ch1', true]]);
    run.mockResolvedValueOnce(reply({ action: 'record', channel: 2 }));
    expect((await ask.ask('record channel 2', 'en', signal())).results!.programs.map(row => row.title)).toEqual(['Evening news']);
    // A number inside a channel's name places nothing, though the AI read it as a place.
    run.mockResolvedValueOnce(reply({ action: 'favorite_add', channel: 4, keywords: ['Bravo 4'] }));
    const named = await ask.ask('add Bravo 4 to favorites', 'en', signal());
    expect(named.results!.channels.map(row => row.name)).toEqual(['Bravo 4 East']);
    expect(calls(host.setFavorite)).toEqual([['ch2', true], ['ch1', true]]);
  });

  it('steps through the series playing and names the episode it went to', async () => {
    const episode: PlayingSummary = {
      kind: 'vod', title: 'Show One', detail: 'S1 E2', channel: null, catchupStart: null, paused: false,
      vod: { kind: 'episode' } as never,
    };
    const { host, ask } = makeHost({ playing: vi.fn(() => episode) });
    run.mockResolvedValueOnce(reply({ action: 'next_episode' }));
    expect((await ask.ask('next episode', 'en', signal())).done)
      .toEqual({ kind: 'episode', title: 'Show One', detail: 'S1 E2', step: 'next' });
    run.mockResolvedValueOnce(reply({ action: 'previous_episode' }));
    expect((await ask.ask('previous episode', 'en', signal())).done).toMatchObject({ step: 'previous' });
    expect(calls(host.skipEpisode)).toEqual([[true], [false]]);
    // The last episode has none after it.
    run.mockResolvedValueOnce(reply({ action: 'next_episode' }));
    vi.mocked(host.skipEpisode).mockReturnValueOnce({ ok: false, error: 'missing' });
    expect((await ask.ask('next episode', 'en', signal())).done).toEqual({ kind: 'unsupported', title: '', detail: '' });
    // A movie or a channel has no episodes to step through.
    run.mockResolvedValueOnce(reply({ action: 'next_episode' }));
    vi.mocked(host.skipEpisode).mockReturnValueOnce({ ok: false, error: 'unavailable' });
    expect((await ask.ask('next episode', 'en', signal())).done).toEqual({ kind: 'unsupported', title: '', detail: '' });
    run.mockResolvedValueOnce(reply({ action: 'next_episode' }));
    vi.mocked(host.skipEpisode).mockReturnValueOnce({ ok: false, error: 'busy' });
    expect(await ask.ask('next episode', 'en', signal())).toEqual({ ok: false, error: 'busy' });
    run.mockResolvedValueOnce(reply({ action: 'next_episode' }));
    vi.mocked(host.skipEpisode).mockReturnValueOnce({ ok: false, error: 'idle' });
    expect((await ask.ask('next episode', 'en', signal())).done).toMatchObject({ kind: 'info', playing: 'none' });
  });

  it('answers a recording with the programs a reminder can be set for', async () => {
    const { host, ask } = makeHost();
    // Nothing named: what comes next on the channel playing, not what airs now.
    run.mockResolvedValueOnce(reply({ action: 'record' }));
    const current = await ask.ask('record this', 'en', signal());
    expect(current.done).toEqual({ kind: 'record', title: '', detail: '' });
    expect(current.results!.programs.map(row => row.title)).toEqual(['Alpha vs Charlie']);
    // A named program: only those still to start, never a guarded channel's.
    state.guarded = ['ch3'];
    run.mockResolvedValueOnce(reply({ action: 'record', keywords: ['Alpha'] }));
    const named = await ask.ask('record the Alpha match', 'en', signal());
    expect(named.done).toEqual({ kind: 'record', title: '', detail: '' });
    expect(named.results).toEqual({ channels: [], titles: [], programs: [expect.objectContaining({ title: 'Alpha vs Charlie' })] });
    expect(host.program).not.toHaveBeenCalled();
    // A channel named as no title or listing writes it: what comes next there.
    run.mockResolvedValueOnce(reply({ action: 'record', keywords: ['NewsTwo'] }));
    expect((await ask.ask('record NewsTwo', 'en', signal())).results!.programs.map(row => row.title)).toEqual(['Evening news']);
    run.mockResolvedValueOnce(reply({ action: 'record', keywords: ['Sports Locked'] }));
    expect((await ask.ask('record Sports Locked', 'en', signal())).results!.programs).toEqual([]);
    // "Now" is what plays: what comes next instead.
    run.mockResolvedValueOnce(reply({ action: 'record', time: 'now' }));
    expect((await ask.ask('record what is on now', 'en', signal())).results!.programs.map(row => row.title))
      .toEqual(['Alpha vs Charlie']);
    // A named program days ahead, as far as a reminder looks.
    state.guide.ch2.push(programme('News final', NOW + 4 * 24 * HOUR, NOW + 4 * 24 * HOUR + HOUR, 'News'));
    run.mockResolvedValueOnce(reply({ action: 'record', keywords: ['final'] }));
    expect((await ask.ask('record the news final', 'en', signal())).results!.programs.map(row => row.title))
      .toEqual(['News final']);
    // A time alone: what airs then on the channel playing, not on every channel.
    run.mockResolvedValueOnce(reply({ action: 'record', time: 'today' }));
    expect((await ask.ask('record today', 'en', signal())).results!.programs.map(row => row.channel)).toEqual(['Sports One']);
    // A guarded channel playing lists nothing.
    state.guarded = ['ch1'];
    run.mockResolvedValueOnce(reply({ action: 'record' }));
    expect((await ask.ask('record this', 'en', signal())).results!.programs).toEqual([]);
  });
});

describe('CompanionAsk replay', () => {
  // Two entries of one stream, each with a guide of its own.
  const entries = (): void => {
    state.channels.push(
      { ...channel('e1', 'Echo East', 'News'), key: 'echo' } as Channel,
      { ...channel('e2', 'Echo West', 'News'), key: 'echo' } as Channel,
    );
  };

  it('looks at the programs of each entry of one stream the request names', async () => {
    entries();
    state.guide.e1 = [programme('Morning talk', NOW + HOUR, NOW + 2 * HOUR)];
    state.guide.e2 = [programme('Evening film', NOW + HOUR, NOW + 2 * HOUR)];
    run.mockResolvedValueOnce(reply({ action: 'search', types: ['program'], keywords: ['Echo East', 'Echo West'] }));
    const { ask } = makeHost();
    const result = await ask.ask('what is on Echo East and Echo West', 'en', signal());
    const rows = result.results!.programs.map(row => [row.title, row.index]);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([['Morning talk', 3], ['Evening film', 4]]));
  });

  it('keeps listing an entry whose catch-up failed once another entry of its stream replays the same time', async () => {
    entries();
    state.guide.e1 = [programme('Final', NOW - 3 * HOUR, NOW - 2 * HOUR)];
    state.guide.e2 = [programme('Final', NOW - 3 * HOUR, NOW - 2 * HOUR)];
    state.archive = ['e1', 'e2'];
    const tried: Array<number | undefined> = [];
    const replay = vi.fn(async (...args: unknown[]): Promise<CompanionReply> => {
      tried.push(args[6] as number | undefined);
      return tried.length === 1 ? { ok: false, error: 'unavailable' } : { ok: true };
    });
    const { ask } = makeHost({ replay });
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Final'] }));
    const result = await ask.ask('replay the final', 'en', signal());
    expect(tried.slice().sort()).toEqual([3, 4]);
    expect(result.done).toMatchObject({ kind: 'replay', title: 'Final' });
    expect(result.results!.programs.map(row => [row.index, row.replay])).toEqual([[tried[0], false]]);
  });

  it('replays the latest aired program the request names that catch-up plays, listing the rest', async () => {
    state.guide.ch1.unshift(
      programme('Alpha vs Delta', NOW - 26 * HOUR, NOW - 24 * HOUR, 'Sports'),
      programme('Alpha vs Echo', NOW - 3 * HOUR, NOW - HOUR, 'Sports'),
    );
    state.guide.ch2.unshift(
      programme('Morning news', NOW - 5 * HOUR, NOW - 4 * HOUR, 'News'),
      programme('Alpha recap', NOW - 2 * HOUR, NOW - 90 * 60 * 1000, 'News'),
    );
    state.archive = ['ch1'];
    const { host, ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Alpha'] }));
    const result = await ask.ask('replay the Alpha match', 'en', signal());
    expect(result.done).toEqual({ kind: 'replay', title: 'Alpha vs Echo', detail: 'Sports One', start: NOW - 3 * HOUR });
    expect(host.replay).toHaveBeenCalledWith('ch1', cidAt('ch1'), NOW - 3 * HOUR, expect.any(String), expect.any(Function), 0);
    // Only what aired, latest first; nothing on air or to come. A later one
    // catch-up doesn't have stays listed.
    expect(result.results!.programs.map(row => [row.title, !!row.replay]))
      .toEqual([['Alpha recap', false], ['Alpha vs Delta', true]]);
    // Aired, but catch-up plays none of it: said so, with what was found.
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['news'] }));
    const none = await ask.ask('replay the news', 'en', signal());
    expect(none.done).toEqual({ kind: 'no-replay', title: '', detail: '' });
    expect(none.results!.programs.map(row => row.title)).toEqual(['Alpha recap', 'Morning news']);
    expect(host.replay).toHaveBeenCalledTimes(1);
    // The archive refused it after all: the next one named plays.
    vi.mocked(host.replay).mockResolvedValueOnce({ ok: false, error: 'unavailable' });
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Alpha'] }));
    expect((await ask.ask('replay the Alpha match', 'en', signal())).done).toMatchObject({ kind: 'replay', title: 'Alpha vs Delta' });
    // Refused for all: said so, each marked.
    vi.mocked(host.replay).mockResolvedValueOnce({ ok: false, error: 'unavailable' })
      .mockResolvedValueOnce({ ok: false, error: 'unavailable' });
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Alpha vs'] }));
    const refused = await ask.ask('replay the Alpha match', 'en', signal());
    expect(refused.done).toEqual({ kind: 'no-replay', title: '', detail: '' });
    expect(refused.results!.programs.filter(row => row.title.startsWith('Alpha vs')).map(row => row.replay)).toEqual([false, false]);
    vi.mocked(host.replay).mockResolvedValueOnce({ ok: false, error: 'busy' });
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Alpha'] }));
    expect(await ask.ask('replay the Alpha match', 'en', signal())).toEqual({ ok: false, error: 'busy' });
  });

  it('keeps the other of two programs starting together listed when one of them replays', async () => {
    const aired = NOW - 3 * HOUR;
    state.guide.ch1.unshift(
      programme('Alpha part one', aired, NOW - 2 * HOUR, 'Sports'),
      programme('Alpha part two', aired, NOW - 2 * HOUR, 'Sports'),
    );
    state.archive = ['ch1'];
    const { host, ask } = makeHost();
    vi.mocked(host.replay).mockResolvedValueOnce({ ok: false, error: 'unavailable' });
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Alpha part'] }));
    const result = await ask.ask('replay the Alpha match', 'en', signal());
    const tried = calls(host.replay).map(call => call[5]);
    expect(tried.slice().sort()).toEqual([0, 1]);
    const [refused, played] = tried[0] === 0 ? ['Alpha part one', 'Alpha part two'] : ['Alpha part two', 'Alpha part one'];
    expect(result.done).toMatchObject({ kind: 'replay', title: played });
    // The one the archive refused stays listed, as no catch-up; the one played goes.
    expect(result.results!.programs.map(row => [row.title, !!row.replay])).toEqual([[refused, false]]);
  });

  it('keeps to the channel a request names, and plays only a program it names', async () => {
    state.guide.ch1.unshift(programme('Alpha vs Echo', NOW - 3 * HOUR, NOW - HOUR, 'Sports'));
    state.guide.ch2.unshift(programme('Alpha recap', NOW - 2 * HOUR, NOW - 90 * 60 * 1000, 'News'));
    state.archive = ['ch1', 'ch2'];
    const { host, ask } = makeHost();
    // A channel alone: its aired programs, listed, none played.
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Sports One'] }));
    const listed = await ask.ask('replay something on Sports One', 'en', signal());
    expect(listed.done).toBeUndefined();
    expect(listed.results!.programs.map(row => row.title)).toEqual(['Alpha vs Echo']);
    // A time alone lists too.
    run.mockResolvedValueOnce(reply({ action: 'replay', time: 'today' }));
    expect((await ask.ask('replay something from today', 'en', signal())).done).toBeUndefined();
    expect(host.replay).not.toHaveBeenCalled();
    // A search of a channel and a time: that channel's programs then, coming
    // ones first, then aired ones with catch-up.
    run.mockResolvedValueOnce(reply({ action: 'search', keywords: ['News Two'], time: 'today' }));
    const today = await ask.ask("what's on News Two today", 'en', signal());
    expect(today.results!.programs.map(row => [row.title, !!row.replay])).toEqual([['Evening news', false], ['Alpha recap', true]]);
  });

  it('keeps a named channel\'s programs to the genre asked, and reminds of none it lacks', async () => {
    state.guide.ch1.push(programme('Alpha talk', NOW + 9 * HOUR, NOW + 10 * HOUR, 'News'));
    const { host, ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'search', keywords: ['Sports One'], genres: ['Sports'], time: 'today' }));
    const sports = await ask.ask('what sports are on Sports One today', 'en', signal());
    expect(sports.results!.programs.map(row => row.title)).not.toContain('Alpha talk');
    // A word inside a title run together counts, as no word start would.
    state.guide.ch1.push(programme('Bigfootball cup', NOW + 30 * HOUR, NOW + 32 * HOUR, 'Sports'));
    run.mockResolvedValueOnce(reply({ action: 'remind', keywords: ['Sports One', 'football'] }));
    expect((await ask.ask('remind me of football on Sports One', 'en', signal())).done)
      .toMatchObject({ kind: 'reminder', title: 'Bigfootball cup' });
    // A genre fills the list with others, but no title named means no reminder.
    run.mockResolvedValueOnce(reply({ action: 'remind', keywords: ['Sports One', 'Hockey'], genres: ['Sports'] }));
    expect((await ask.ask('remind me of hockey on Sports One', 'en', signal())).done).toBeUndefined();
    // Two channels named: both searched.
    run.mockResolvedValueOnce(reply({ action: 'search', keywords: ['Sports One', 'News Two'], time: 'today' }));
    const both = await ask.ask("what's on Sports One and News Two today", 'en', signal());
    expect(new Set(both.results!.programs.map(row => row.channel))).toEqual(new Set(['Sports One', 'News Two']));
    // No program by that name there: its programs are listed, none reminded of.
    run.mockResolvedValueOnce(reply({ action: 'remind', keywords: ['Sports One', 'Hockey'] }));
    const listed = await ask.ask('remind me of hockey on Sports One', 'en', signal());
    expect(listed.done).toBeUndefined();
    expect(listed.results!.programs.length).toBeGreaterThan(0);
    expect(host.program).toHaveBeenCalledTimes(1);
  });

  it('replays a program titled as a channel is named, and one past the first page', async () => {
    state.channels.push(channel('ch6', 'Late', 'News'));
    state.guide.ch2.unshift(programme('Late edition', NOW - 30 * HOUR, NOW - 29 * HOUR, 'News'));
    // Newer matches catch-up lacks fill the first page.
    for (let n = 0; n < 9; n += 1) {
      state.guide.ch1.unshift(programme(`Late show ${String(n)}`, NOW - (20 - n) * HOUR, NOW - (19.5 - n) * HOUR, 'Sports'));
    }
    state.archive = ['ch2'];
    const { host, ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Late'] }));
    expect((await ask.ask('replay late', 'en', signal())).done).toMatchObject({ kind: 'replay', title: 'Late edition' });
    expect(host.replay).toHaveBeenCalledWith('ch2', cidAt('ch2'), NOW - 30 * HOUR, expect.any(String), expect.any(Function), 0);
  });

  it('replays the latest match past the first page, and the last weekday named', async () => {
    // Newer matches catch-up lacks fill the first page.
    for (let n = 0; n < 9; n += 1) {
      state.guide.ch1.unshift(programme(`Final ${String(n)}`, NOW - (20 - n) * HOUR, NOW - (19.5 - n) * HOUR, 'Sports'));
    }
    state.guide.ch2.unshift(programme('Final cut', NOW - 30 * HOUR, NOW - 29 * HOUR, 'News'));
    state.archive = ['ch2'];
    const { host, ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Final'] }));
    expect((await ask.ask('replay the final', 'en', signal())).done).toMatchObject({ kind: 'replay', title: 'Final cut' });
    // A weekday is the last one so far, not the next.
    const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Final cut'], time: days[new Date(NOW - 30 * HOUR).getDay()] }));
    expect((await ask.ask('replay the final cut from that day', 'en', signal())).done).toMatchObject({ kind: 'replay', title: 'Final cut' });
    expect(host.replay).toHaveBeenCalledTimes(2);
  });

  it('tries a few channels\' archives, then lists the rest to try', async () => {
    for (let n = 4; n <= 9; n += 1) {
      const id = `ch${String(n)}`;
      state.channels.push(channel(id, `Channel ${String(n)}`, 'Misc'));
      state.guide[id] = [programme(`Finale ${String(n)}`, NOW - (n + 1) * HOUR, NOW - n * HOUR, 'Misc')];
      state.archive.push(id);
    }
    const { host, ask } = makeHost({ replay: vi.fn(async (): Promise<CompanionReply> => ({ ok: false, error: 'unavailable' })) });
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Finale'] }));
    const result = await ask.ask('replay the finale', 'en', signal());
    expect(host.replay).toHaveBeenCalledTimes(5);
    // The one not tried keeps its catch-up button.
    expect(result.done).toBeUndefined();
    expect(result.results!.programs.filter(row => row.replay).map(row => row.title)).toEqual(['Finale 9']);
  });

  it('replays the hours asked from the day before while today\'s have not ended', async () => {
    const hour = new Date(NOW).getHours();
    const start = new Date(NOW).setMinutes(0, 0, 0) - 24 * HOUR;
    state.guide.ch2.unshift(programme('Hourly bulletin', start, start + 30 * 60 * 1000, 'News'));
    state.archive = ['ch2'];
    const { ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Hourly bulletin'], from_hour: Math.max(0, hour - 1), to_hour: hour + 1 }));
    expect((await ask.ask('replay the hourly bulletin', 'en', signal())).done).toMatchObject({ kind: 'replay', title: 'Hourly bulletin' });
  });

  it('replays a weekday named that has nothing aired yet from the week before, not the day before', async () => {
    const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    state.guide.ch2.unshift(
      programme('Weekly digest', NOW - 7 * 24 * HOUR - 2 * HOUR, NOW - 7 * 24 * HOUR - HOUR, 'News'),
      programme('Weekly digest', NOW - 24 * HOUR - 2 * HOUR, NOW - 24 * HOUR - HOUR, 'News'),
    );
    state.archive = ['ch2'];
    const { host, ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Weekly digest'], time: days[new Date(NOW).getDay()] }));
    await ask.ask('replay the weekly digest from today\'s weekday', 'en', signal());
    expect(host.replay).toHaveBeenCalledWith('ch2', cidAt('ch2'), NOW - 7 * 24 * HOUR - 2 * HOUR, expect.any(String), expect.any(Function), 0);
  });

  it('says catch-up lacks the program named, though others there have it', async () => {
    state.guide.ch1.unshift(
      programme('Recap show', NOW - 5 * HOUR, NOW - 4 * HOUR, 'Sports'),
      programme('Alpha vs Echo', NOW - 3 * HOUR, NOW - HOUR, 'Sports'),
    );
    state.archive = ['ch1'];
    const { ask } = makeHost({ replay: vi.fn(async (): Promise<CompanionReply> => ({ ok: false, error: 'unavailable' })) });
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Sports One', 'Recap'], genres: ['Sports'] }));
    const result = await ask.ask('replay the recap on Sports One', 'en', signal());
    expect(result.done).toEqual({ kind: 'no-replay', title: '', detail: '' });
    // Others on the channel catch-up has keep their button.
    expect(result.results!.programs.some(row => row.replay)).toBe(true);
  });

  it('keeps a word a channel is named only without its tags a title word', async () => {
    state.channels.push(channel('ch7', 'XX: Late HD', 'News'));
    state.guide.ch2.unshift(programme('Late edition', NOW + 2 * HOUR, NOW + 3 * HOUR, 'News'));
    const { ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'search', keywords: ['Late'], time: 'today' }));
    expect((await ask.ask('late programs today', 'en', signal())).results!.programs.map(row => row.title)).toContain('Late edition');
  });

  it('replays nothing for a phone that left, nor on a guarded channel', async () => {
    state.guide.ch3.unshift(programme('Alpha locked old', NOW - 3 * HOUR, NOW - 2 * HOUR, 'Sports'));
    state.archive = ['ch3'];
    state.guarded = ['ch3'];
    const { host, ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Alpha locked'] }));
    expect((await ask.ask('replay Alpha locked', 'en', signal())).results!.programs).toEqual([]);
    state.guarded = [];
    const wanted = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValue(false);
    run.mockResolvedValueOnce(reply({ action: 'replay', keywords: ['Alpha locked'] }));
    expect(await ask.ask('replay Alpha locked', 'en', signal(), wanted)).toEqual({ ok: false, error: 'cancelled' });
    expect(host.replay).not.toHaveBeenCalled();
  });
});

describe('CompanionAsk watchlist', () => {
  const show = (id: string, name: string): SeriesItem => ({
    accountId: 'a1', seriesId: id, name, poster: '', rating: '8', categoryId: 'c2',
  } as SeriesItem);

  it('adds the title a request names exactly, with an undo, and lists one named loosely', async () => {
    state.movies = [
      movie('m1', 'Alpha Movie'), movie('m2', 'Alpha Movie Two'), movie('m3', 'Delta'),
      movie('m4', '|EN| Echo (2010) 4K'), movie('m5', 'Foxtrot 4K'), movie('m6', 'Foxtrot HD'),
    ];
    state.series = [show('s1', 'Bravo Show'), show('s2', 'Delta')];
    const { host, ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add', keywords: ['alpha movie'] }));
    expect((await ask.ask('watch Alpha Movie later', 'en', signal())).done).toEqual({
      kind: 'watchlist', title: 'Alpha Movie', detail: '', on: true,
      undo: { type: 'watchlist', kind: 'movie', id: 'm1', on: false },
    });
    run.mockResolvedValueOnce(reply({ action: 'watchlist_remove', keywords: ['Bravo Show'] }));
    vi.mocked(host.setWatchlist).mockReturnValueOnce({ ok: true, same: true });
    expect((await ask.ask('remove Bravo Show from my list', 'en', signal())).done)
      .toEqual({ kind: 'watchlist', title: 'Bravo Show', detail: '', on: false, already: true });
    expect(calls(host.setWatchlist)).toEqual([['movie', 'm1', true], ['series', 's1', false]]);
    // Found only loosely: listed, with the note that nothing changed.
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add', keywords: ['Alpha'] }));
    const loose = await ask.ask('add alpha to watch later', 'en', signal());
    expect(loose.done).toEqual({ kind: 'pick', title: '', detail: '' });
    expect(loose.results!.titles.map(row => row.id)).toEqual(['m1', 'm2']);
    // Named as it reads without a provider's tags, year, and quality.
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add', keywords: ['Echo'] }));
    expect((await ask.ask('add Echo to watch later', 'en', signal())).done).toMatchObject({ kind: 'watchlist', title: '|EN| Echo (2010) 4K' });
    // One per quality: the viewer's to pick.
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add', keywords: ['Foxtrot'] }));
    expect((await ask.ask('add Foxtrot to watch later', 'en', signal())).results!.titles.map(row => row.id)).toEqual(['m5', 'm6']);
    // A movie and a series of the same name: which one is the viewer's to pick.
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add', keywords: ['Delta'] }));
    const both = await ask.ask('add Delta to watch later', 'en', signal());
    expect(both.done).toEqual({ kind: 'pick', title: '', detail: '' });
    expect(both.results!.titles.map(row => `${row.kind}:${row.id}`)).toEqual(['movie:m3', 'series:s2']);
    // Removing, the one of them on the watchlist.
    state.watchlist = ['series:s2'];
    run.mockResolvedValueOnce(reply({ action: 'watchlist_remove', keywords: ['Delta'] }));
    expect((await ask.ask('remove Delta from watch later', 'en', signal())).done)
      .toMatchObject({ kind: 'watchlist', on: false, undo: { kind: 'series', id: 's2' } });
    // Two titles asked for: neither is taken on its own.
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add', keywords: ['Alpha Movie', 'Bravo Show'] }));
    expect((await ask.ask('add Alpha Movie and Bravo Show', 'en', signal())).done).toEqual({ kind: 'pick', title: '', detail: '' });
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add', keywords: ['Charlie'] }));
    expect(await ask.ask('add charlie to watch later', 'en', signal()))
      .toEqual({ ok: true, results: { channels: [], programs: [], titles: [] } });
    // A full list says so.
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add', keywords: ['Alpha Movie Two'] }));
    vi.mocked(host.setWatchlist).mockReturnValueOnce({ ok: true, full: true });
    expect((await ask.ask('add Alpha Movie Two', 'en', signal())).done).toEqual({ kind: 'watchlist-full', title: '', detail: '' });
    expect(host.setWatchlist).toHaveBeenCalledTimes(5);
  });

  it('adds the movie playing, or the series of the episode playing, and nothing else', async () => {
    state.movies = [movie('m1', 'Alpha Movie')];
    state.series = [show('s1', 'Bravo Show')];
    const playing = (vod: object | null): PlayingSummary => ({
      kind: vod ? 'vod' : 'live', title: '', detail: '', channel: vod ? null : state.channels[0], catchupStart: null, paused: false,
      ...(vod ? { vod: vod as never } : {}),
    });
    const film = makeHost({ playing: vi.fn(() => playing({ kind: 'vod', accountId: 'a1', itemId: 'm1' })) });
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add' }));
    expect((await film.ask.ask('watch this later', 'en', signal())).done).toMatchObject({ kind: 'watchlist', title: 'Alpha Movie' });
    const episode = makeHost({ playing: vi.fn(() => playing({
      kind: 'episode', accountId: 'a1', itemId: 'e1', watchlistOwner: { kind: 'series', itemId: 's1' },
    })) });
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add' }));
    expect((await episode.ask.ask('watch this later', 'en', signal())).done).toMatchObject({ title: 'Bravo Show' });
    expect(calls(episode.host.setWatchlist)).toEqual([['series', 's1', true]]);
    // A kind of title is none to take, nor the one playing: those of it are listed.
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add', categories: ['Comedy'] }));
    const kind = await film.ask.ask('add a comedy to watch later', 'en', signal());
    expect(kind.done).toEqual({ kind: 'pick', title: '', detail: '' });
    expect(kind.results!.titles.map(row => row.id)).toEqual(['m1']);
    expect(film.host.setWatchlist).toHaveBeenCalledTimes(1);
    // A list that didn't load finds nothing this time, though the other did.
    state.movies = [];
    const unloaded = makeHost({ playing: vi.fn(() => playing({ kind: 'vod', accountId: 'a1', itemId: 'm1' })) });
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add' }));
    expect(await unloaded.ask.ask('watch this later', 'en', signal()))
      .toEqual({ ok: true, results: { channels: [], programs: [], titles: [] } });
    const live = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add' }));
    expect((await live.ask.ask('watch this later', 'en', signal())).done).toEqual({ kind: 'unsupported', title: '', detail: '' });
    const noAccount = makeHost({ account: vi.fn(() => null) });
    run.mockResolvedValueOnce(reply({ action: 'watchlist_add', keywords: ['Alpha Movie'] }));
    expect((await noAccount.ask.ask('watch Alpha Movie later', 'en', signal())).done)
      .toEqual({ kind: 'unsupported', title: '', detail: '' });
    expect(live.host.setWatchlist).not.toHaveBeenCalled();
    expect(noAccount.host.setWatchlist).not.toHaveBeenCalled();
  });
});

describe('CompanionAsk seeking', () => {
  const movie: PlayingSummary = {
    kind: 'vod', title: 'Movie One', detail: '', channel: null, catchupStart: null, paused: false,
    vod: { kind: 'vod', accountId: 'a1', itemId: 'm1' } as never,
  };

  it('skips by the length asked, or 30 seconds, kept inside what plays, with an undo back', async () => {
    const { host, ask } = makeHost({
      playing: vi.fn(() => movie),
      seekState: vi.fn(() => ({ position: 600, start: 0, end: 1790, live: false, atLive: false })),
    });
    run.mockResolvedValueOnce(reply({ action: 'seek_forward', seconds: 300 }));
    expect((await ask.ask('forward 5 minutes', 'en', signal())).done).toEqual({
      kind: 'seek', title: '', detail: '', seek: 'by', seconds: 300,
      undo: { type: 'seek', position: 600, item: 'vod:vod:a1:m1' },
    });
    run.mockResolvedValueOnce(reply({ action: 'seek_back' }));
    expect((await ask.ask('back a bit', 'en', signal())).done).toMatchObject({ seek: 'by', seconds: -30 });
    // Past the end lands at it, and says how far it went.
    run.mockResolvedValueOnce(reply({ action: 'seek_forward', seconds: 3600 }));
    expect((await ask.ask('forward an hour', 'en', signal())).done).toMatchObject({ seconds: 1190 });
    run.mockResolvedValueOnce(reply({ action: 'start_over' }));
    expect((await ask.ask('start over', 'en', signal())).done).toMatchObject({ seek: 'start', undo: { position: 600 } });
    expect(calls(host.seekTo)).toEqual([[900], [570], [1790], [0]]);
  });

  it('says what plays can\'t be skipped through, or that nothing plays', async () => {
    const { host, ask } = makeHost();
    run.mockResolvedValueOnce(reply({ action: 'seek_forward' }));
    expect((await ask.ask('skip ahead', 'en', signal())).done).toEqual({ kind: 'unseekable', title: '', detail: '' });
    const idle = makeHost({ playing: vi.fn(() => null) });
    run.mockResolvedValueOnce(reply({ action: 'start_over' }));
    expect((await idle.ask.ask('start over', 'en', signal())).done).toMatchObject({ kind: 'info', playing: 'none' });
    // At the start, back goes nowhere; at the end, forward.
    vi.mocked(host.seekState).mockReturnValue({ position: 0, start: 0, end: 100, live: false, atLive: false });
    run.mockResolvedValueOnce(reply({ action: 'seek_back' }));
    expect((await ask.ask('back 10 seconds', 'en', signal())).done).toEqual({ kind: 'at-start', title: '', detail: '' });
    vi.mocked(host.seekState).mockReturnValue({ position: 100, start: 0, end: 100, live: false, atLive: false });
    run.mockResolvedValueOnce(reply({ action: 'seek_forward' }));
    expect((await ask.ask('skip ahead', 'en', signal())).done).toEqual({ kind: 'at-end', title: '', detail: '' });
    vi.mocked(host.seekState).mockReturnValue({ position: 50, start: 0, end: 100, live: false, atLive: false });
    run.mockResolvedValueOnce(reply({ action: 'seek_forward' }));
    vi.mocked(host.seekTo).mockReturnValueOnce({ ok: false, error: 'busy' });
    expect(await ask.ask('skip ahead', 'en', signal())).toEqual({ ok: false, error: 'busy' });
  });

  it('undoes going live from the second of two programmes starting together by replaying that one', async () => {
    state.guide.ch1 = [
      programme('First Half', NOW - HOUR, NOW + HOUR),
      programme('Second Half', NOW - HOUR, NOW + 2 * HOUR),
    ];
    const live: PlayingSummary = {
      kind: 'live', title: 'Sports One', detail: '', channel: state.channels[0], catchupStart: null, paused: false, session: 7,
    };
    const replaying = (title: string): PlayingSummary => ({
      ...live, kind: 'catchup', catchupStart: NOW - HOUR, session: undefined,
      catchup: { title, start: NOW - HOUR, stop: NOW + 2 * HOUR, channel: state.channels[0] },
    });
    const playing = vi.fn((): PlayingSummary | null => replaying('Second Half'));
    const { host, ask } = makeHost({
      playing,
      seekState: vi.fn((): SeekState | 'loading' | null => ({ position: 500, start: 0, end: 600, live: false, atLive: false })),
    });
    vi.mocked(host.seekTo).mockImplementation(() => {
      playing.mockReturnValue(live);
      return { ok: true };
    });
    run.mockResolvedValueOnce(reply({ action: 'seek_forward', seconds: 300 }));
    expect((await ask.ask('skip ahead five minutes', 'en', signal())).done).toEqual({
      kind: 'seek', title: '', detail: '', seek: 'live',
      undo: { type: 'replay', key: 'ch1', cid: cidAt('ch1'), start: NOW - HOUR, pid: pidOf('Second Half', NOW - HOUR), ordinal: 1, index: 0 },
    });
    // A programme the guide no longer lists at its start has no undo.
    playing.mockReturnValue(replaying('Renamed'));
    run.mockResolvedValueOnce(reply({ action: 'seek_forward', seconds: 300 }));
    expect((await ask.ask('skip ahead five minutes', 'en', signal())).done)
      .toEqual({ kind: 'seek', title: '', detail: '', seek: 'live' });
  });

  it('undoes going live by the catch-up\'s own entry and catch-up id, or not at all', async () => {
    const twin = (catchupId?: string): Programme => ({ ...programme('Final', NOW - HOUR, NOW + HOUR), ...(catchupId ? { catchupId } : {}) });
    state.guide.ch1 = [twin('c1'), twin('c2')];
    const live: PlayingSummary = {
      kind: 'live', title: '', detail: '', channel: state.channels[0], catchupStart: null, paused: false, session: 7,
    };
    // A rebind left another entry playing than the one the catch-up started from.
    const replaying = (entry: Channel, catchupId?: string): PlayingSummary => ({
      ...live, kind: 'catchup', channel: state.channels[1], catchupStart: NOW - HOUR, session: undefined,
      catchup: { title: 'Final', start: NOW - HOUR, stop: NOW + HOUR, channel: entry, ...(catchupId ? { catchupId } : {}) },
    });
    const playing = vi.fn((): PlayingSummary | null => null);
    const { host, ask } = makeHost({
      playing,
      seekState: vi.fn((): SeekState | 'loading' | null => ({ position: 500, start: 0, end: 600, live: false, atLive: false })),
    });
    const skip = async (from: PlayingSummary) => {
      playing.mockReturnValue(from);
      vi.mocked(host.seekTo).mockImplementationOnce(() => {
        playing.mockReturnValue(live);
        return { ok: true };
      });
      run.mockResolvedValueOnce(reply({ action: 'seek_forward', seconds: 300 }));
      return (await ask.ask('skip ahead five minutes', 'en', signal())).done;
    };
    expect(await skip(replaying(state.channels[0], 'c2'))).toEqual({
      kind: 'seek', title: '', detail: '', seek: 'live',
      undo: { type: 'replay', key: 'ch1', cid: cidAt('ch1'), start: NOW - HOUR, pid: pidOf('Final', NOW - HOUR, 'c2'), ordinal: 1, index: 0 },
    });
    const none = { kind: 'seek', title: '', detail: '', seek: 'live' };
    // Of two alike, the one ending when the catch-up did.
    state.guide.ch1 = [twin(), { ...twin(), stop: new Date(NOW + 2 * HOUR) }];
    expect(await skip({ ...replaying(state.channels[0]), catchup: { title: 'Final', start: NOW - HOUR, stop: NOW + 2 * HOUR,
      channel: state.channels[0] } })).toMatchObject({ undo: { pid: pidOf('Final', NOW - HOUR), ordinal: 1 } });
    // A catch-up the guide no longer lists at its start.
    state.guide.ch1 = [twin('c1')];
    expect(await skip(replaying(state.channels[0], 'c2'))).toEqual(none);
    // The entry it started from is gone from the list.
    state.guide.ch1 = [twin('c1'), twin('c2')];
    expect(await skip(replaying(channel('ch1', 'Sports One', 'Sports'), 'c2'))).toEqual(none);
  });

  it('offers no undo naming a guarded catch-up, timeshift, or movie it seeks', async () => {
    state.guarded = ['ch1', 'm1'];
    const live: PlayingSummary = {
      kind: 'live', title: '', detail: '', channel: state.channels[0], catchupStart: null, paused: false, session: 7,
    };
    const playing = vi.fn((): PlayingSummary | null => ({
      ...live, kind: 'catchup', catchupStart: NOW - HOUR, session: undefined,
      catchup: { title: 'Alpha vs Bravo', start: NOW - HOUR, stop: NOW + HOUR, channel: state.channels[0] },
    }));
    const seekState = vi.fn((): SeekState | 'loading' | null => ({ position: 500, start: 0, end: 600, live: false, atLive: false }));
    const { host, ask } = makeHost({ playing, seekState });
    vi.mocked(host.seekTo).mockImplementationOnce(() => {
      playing.mockReturnValue(live);
      return { ok: true };
    });
    run.mockResolvedValueOnce(reply({ action: 'seek_forward', seconds: 300 }));
    expect((await ask.ask('skip ahead five minutes', 'en', signal())).done)
      .toEqual({ kind: 'seek', title: '', detail: '', seek: 'live' });
    // A timeshift back to its edge, and back out of it into the archive.
    seekState.mockReturnValue({ position: 100, start: 0, end: 400, live: true, atLive: false });
    run.mockResolvedValueOnce(reply({ action: 'go_live' }));
    expect((await ask.ask('back to live', 'en', signal())).done).toEqual({ kind: 'seek', title: '', detail: '', seek: 'live' });
    vi.mocked(host.seekTo).mockImplementationOnce(() => {
      playing.mockReturnValue({ ...live, kind: 'catchup', catchupStart: NOW - HOUR });
      return { ok: true };
    });
    run.mockResolvedValueOnce(reply({ action: 'seek_back' }));
    expect((await ask.ask('back a bit', 'en', signal())).done).not.toHaveProperty('undo');
    playing.mockReturnValue({ ...movie, vod: { kind: 'vod', accountId: 'a1', itemId: 'm1' } as never });
    seekState.mockReturnValue({ position: 600, start: 0, end: 1790, live: false, atLive: false });
    run.mockResolvedValueOnce(reply({ action: 'start_over' }));
    expect((await ask.ask('start over', 'en', signal())).done).toEqual({ kind: 'seek', title: '', detail: '', seek: 'start' });
  });

  it('goes back to live from a timeshift, a catch-up, or a movie', async () => {
    const { host, ask } = makeHost({
      playing: vi.fn(() => ({
        kind: 'live' as const, title: 'Sports One', detail: '', channel: state.channels[0], catchupStart: null, paused: false, session: 7,
      })),
      seekState: vi.fn((): SeekState | 'loading' | null => ({ position: 100, start: 0, end: 400, live: true, atLive: false })),
    });
    run.mockResolvedValueOnce(reply({ action: 'go_live' }));
    expect((await ask.ask('back to live', 'en', signal())).done).toEqual({
      kind: 'seek', title: '', detail: '', seek: 'live', undo: { type: 'seek', position: 100, item: 'live:ch1:7' },
    });
    expect(host.seekTo).toHaveBeenLastCalledWith(400);
    // Forward at the live edge, which sits past the latest seek point, is live already.
    vi.mocked(host.seekState).mockReturnValue({ position: 400, start: 0, end: 398, live: true, atLive: false });
    run.mockResolvedValueOnce(reply({ action: 'seek_forward' }));
    expect((await ask.ask('skip ahead', 'en', signal())).done).toEqual({ kind: 'seek', title: '', detail: '', seek: 'live' });
    // Behind the edge by less than the TV's LIVE badge allows is live too.
    vi.mocked(host.seekState).mockReturnValue({ position: 393, start: 0, end: 398, live: true, atLive: true });
    run.mockResolvedValueOnce(reply({ action: 'go_live' }));
    expect((await ask.ask('back to live', 'en', signal())).done).toEqual({ kind: 'seek', title: '', detail: '', seek: 'live' });
    run.mockResolvedValueOnce(reply({ action: 'seek_forward' }));
    expect((await ask.ask('skip ahead', 'en', signal())).done).toEqual({ kind: 'seek', title: '', detail: '', seek: 'live' });
    expect(host.seekTo).toHaveBeenCalledTimes(1);
    // A timeshift starts over at the start of the program on air, an hour back here.
    vi.mocked(host.seekState).mockReturnValue({ position: 4000, start: 0, end: 4000, live: true, atLive: true });
    run.mockResolvedValueOnce(reply({ action: 'start_over' }));
    // Its undo goes back to live, wherever the edge has moved by then.
    expect((await ask.ask('start over', 'en', signal())).done)
      .toMatchObject({ seek: 'start', undo: { position: Number.MAX_SAFE_INTEGER } });
    expect(host.seekTo).toHaveBeenLastCalledWith(400);
    // Before the timeshift, the archive plays the program instead; its undo tunes live.
    const playingNow = host.playing as unknown as ReturnType<typeof vi.fn<() => PlayingSummary | null>>;
    const live = playingNow()!;
    vi.mocked(host.seekTo).mockImplementationOnce(() => {
      playingNow.mockReturnValue({ ...live, kind: 'catchup', catchupStart: NOW - HOUR });
      return { ok: true };
    });
    run.mockResolvedValueOnce(reply({ action: 'start_over' }));
    expect((await ask.ask('start over', 'en', signal())).done)
      .toMatchObject({ seek: 'start', undo: { type: 'play-channel', key: 'ch1' } });
    // A step back the archive starts further behind says how far it went.
    vi.mocked(host.seekTo).mockImplementationOnce(() => {
      playingNow.mockReturnValue({ ...live, kind: 'catchup', catchupStart: NOW - HOUR });
      vi.mocked(host.seekState).mockReturnValue({ position: 3570, start: 0, end: 3570, live: false, atLive: false });
      return { ok: true };
    });
    playingNow.mockReturnValue(live);
    vi.mocked(host.seekState).mockReturnValue({ position: 4000, start: 0, end: 4000, live: true, atLive: true });
    run.mockResolvedValueOnce(reply({ action: 'seek_back', seconds: 10 }));
    expect((await ask.ask('back ten seconds', 'en', signal())).done)
      .toMatchObject({ seek: 'by', seconds: -30, undo: { type: 'play-channel', key: 'ch1' } });
    // Up to now in a catch-up of the program on air goes live; its undo replays it.
    playingNow.mockReturnValue({
      ...live, kind: 'catchup', catchupStart: NOW - HOUR,
      catchup: { title: 'Alpha vs Bravo', start: NOW - HOUR, stop: NOW + HOUR, channel: state.channels[0] },
    });
    vi.mocked(host.seekState).mockReturnValue({ position: 500, start: 0, end: 600, live: false, atLive: false });
    vi.mocked(host.seekTo).mockImplementationOnce(() => {
      playingNow.mockReturnValue(live);
      return { ok: true };
    });
    run.mockResolvedValueOnce(reply({ action: 'seek_forward', seconds: 300 }));
    expect((await ask.ask('skip ahead five minutes', 'en', signal())).done).toEqual({
      kind: 'seek', title: '', detail: '', seek: 'live',
      undo: { type: 'replay', key: 'ch1', cid: cidAt('ch1'), start: NOW - HOUR, pid: pidOf('Alpha vs Bravo', NOW - HOUR), index: 0 },
    });
    playingNow.mockReturnValue(live);
    vi.mocked(host.seekState).mockReturnValue({ position: 4000, start: 0, end: 4000, live: true, atLive: true });
    // With no guide for it, nowhere to start over from.
    state.guide.ch1 = [];
    run.mockResolvedValueOnce(reply({ action: 'start_over' }));
    expect((await ask.ask('start over', 'en', signal())).done).toEqual({ kind: 'unseekable', title: '', detail: '' });
    // A catch-up: its channel live.
    const catchup = makeHost({ playing: vi.fn(() => ({
      kind: 'catchup' as const, title: '', detail: '', channel: state.channels[1], catchupStart: NOW - HOUR, paused: false,
    })) });
    run.mockResolvedValueOnce(reply({ action: 'go_live' }));
    expect((await catchup.ask.ask('back to live', 'en', signal())).done)
      .toEqual({ kind: 'seek', title: 'News Two', detail: '', seek: 'live', playing: 'live' });
    expect(catchup.host.playChannel).toHaveBeenLastCalledWith('ch2', cidAt('ch2'));
    // A guarded channel is none the phone tunes: said plainly.
    vi.mocked(catchup.host.playChannel).mockReturnValueOnce({ ok: false, error: 'missing' });
    run.mockResolvedValueOnce(reply({ action: 'go_live' }));
    expect((await catchup.ask.ask('back to live', 'en', signal())).done).toEqual({ kind: 'unsupported', title: '', detail: '' });
    // A channel that plays a movie file has no broadcast to return to.
    vi.mocked(host.seekState).mockReturnValue({ position: 10, start: 0, end: 1790, live: false, atLive: false });
    run.mockResolvedValueOnce(reply({ action: 'go_live' }));
    expect((await ask.ask('back to live', 'en', signal())).done).toEqual({ kind: 'unsupported', title: '', detail: '' });
    // Just started, it waits for the length a moment, then seeks.
    vi.mocked(host.seekState).mockReturnValueOnce('loading').mockReturnValueOnce('loading')
      .mockReturnValue({ position: 50, start: 0, end: 400, live: false, atLive: false });
    run.mockResolvedValueOnce(reply({ action: 'seek_back' }));
    expect((await ask.ask('back 30 seconds', 'en', signal())).done).toMatchObject({ seek: 'by', seconds: -30 });
    expect(host.seekTo).toHaveBeenLastCalledWith(20);
  });

  it('gives up on a length that does not come, and acts for no phone that left', async () => {
    const { host, ask, search } = makeHost({ seekState: vi.fn((): SeekState | 'loading' | null => 'loading') });
    const away = makeHost({ playing: vi.fn(() => movie), previousChannel: () => 'ch1' });
    // The phone remote's search sessions open first, on real frames.
    await search.use(host.account(), async () => undefined);
    await away.search.use(away.host.account(), async () => undefined);
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout'] });
    for (const action of ['go_live', 'seek_back']) {
      run.mockResolvedValueOnce(reply({ action }));
      const pending = ask.ask('back', 'en', signal());
      await vi.advanceTimersByTimeAsync(3000);
      expect(await pending).toEqual({ ok: false, error: 'unavailable' });
    }
    // The phone gone by the time the length came: nothing moves.
    vi.mocked(host.seekState).mockReturnValueOnce('loading')
      .mockReturnValue({ position: 50, start: 0, end: 400, live: false, atLive: false });
    const wanted = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValue(false);
    run.mockResolvedValueOnce(reply({ action: 'seek_back' }));
    const left = ask.ask('back', 'en', signal(), wanted);
    await vi.advanceTimersByTimeAsync(250);
    expect(await left).toEqual({ ok: false, error: 'cancelled' });
    expect(host.seekTo).not.toHaveBeenCalled();
    // A movie: the live channel watched last.
    run.mockResolvedValueOnce(reply({ action: 'go_live', keywords: ['live'] }));
    expect((await away.ask.ask('back to live', 'en', signal())).done).toMatchObject({ kind: 'tune', title: 'Sports One' });
  });
});

describe('cleanReason', () => {
  it('keeps one short plain line', () => {
    expect(cleanReason('  Fun\u0007 and\n\nlight  ')).toBe('Fun and light');
    expect(cleanReason('x'.repeat(200))).toHaveLength(140);
  });
});
