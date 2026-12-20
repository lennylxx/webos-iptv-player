// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mocked } from 'vitest';
import type { Channel, Programme, SeriesItem, VodItem } from '../../types';

const { luna } = vi.hoisted(() => ({
  luna: { replies: {} as Record<string, Record<string, unknown> | null> },
}));

const { state, pageLoads } = vi.hoisted(() => ({
  pageLoads: { vod: vi.fn(async () => [] as unknown[]), series: vi.fn(async () => [] as unknown[]) },
  state: {
    channels: [] as Channel[],
    guide: {} as Record<string, Programme[]>,
    guarded: [] as string[],
    reminders: [] as Array<{ channelKey: string; startMs: number; title: string }>,
    movies: [] as VodItem[],
    series: [] as SeriesItem[],
    recent: [] as string[],
    favorites: [] as string[],
    archive: [] as string[],
    progress: [] as Array<{ progStart: number; position: number; completed: boolean; title?: string; catchupId?: string }>,
  },
}));

vi.mock('../playlist-service', async () => {
  const { harness } = await import('../../test/companion-worker');
  return {
    PlaylistService: {
      get channels() { return harness.channels(state.channels); },
      complete: true,
      indexOf: (channel: Channel) => state.channels.indexOf(channel),
      getByIndex: (index: number) => state.channels[index] ?? null,
      indexOfKey: (key: string) => state.channels.findIndex(channel => channel.url === `http://host/${key}`),
      indicesOfKey: (key: string) => state.channels.flatMap((channel, index) => (channel.id === key ? [index] : [])),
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
  channelKey: (channel: Channel) => channel.id,
  channelExactStreamKey: (channel: Channel) => `cid:${channel.url.replace('http://host/', '')}`,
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
      // An entry may name a guide of its own, as a second copy of a stream can.
      findChannelId: (channel: Channel) => channel.extras?.guide ?? channel.id,
    getProgrammes: (id: string) => state.guide[id] ?? null,
    scanProgrammes: (id: string) => state.guide[id] ?? null,
    getUnshiftedProgrammes: (id: string) => (state.guide[id] ? { programmes: state.guide[id], offsetMs: 0 } : null),
    getNowPlaying: (id: string) => (state.guide[id] ?? [])
      .find(p => p.start.getTime() <= Date.now() && p.stop.getTime() > Date.now()) ?? null,
    // The guide's time index keeps programmes starting together in feed order.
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
    protects: (request: { target: { kind: string; channelKey?: string; itemId?: string } }) =>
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
vi.mock('../reminder-service', () => ({
  ReminderService: {
    has: (key: string, start: number) => state.reminders.some(r => r.channelKey === key && r.startMs === start),
    add: (reminder: { channelKey: string; startMs: number; title: string }) => { state.reminders.push(reminder); },
    remove: (key: string, start: number) => {
      state.reminders = state.reminders.filter(r => !(r.channelKey === key && r.startMs === start));
    },
  },
}));
vi.mock('../xtream-archive', () => ({
  XtreamArchiveService: {
    isAvailable: (channel: Channel) => state.archive.includes(channel.id),
    load: vi.fn(async () => null),
  },
}));
vi.mock('../start-over', () => ({ canStartOver: vi.fn(() => false) }));
vi.mock('../xtream-catalog', async () => {
  const { harness } = await import('../../test/companion-worker');
  return {
    loadAllVodStreams: pageLoads.vod,
    loadAllSeries: pageLoads.series,
    syncAllVodStreams: vi.fn(async () => harness.catalogRef('movies')),
    syncAllSeries: vi.fn(async () => harness.catalogRef('series')),
    getSearchCatalogExpiresAt: async () => Date.now() + 60 * 60 * 1000,
    onCatalogListRefreshed: () => () => undefined,
    forgetAdoptedList: () => undefined,
    isPartialCatalogList: () => false,
    WholeCatalogUnavailable: class extends Error {},
  };
});
vi.mock('../storage-service', () => ({
  StorageService: {
    getRecentlyWatchedLive: () => state.recent.map(channelKey => ({ channelKey, updatedAt: 1 })),
    getFavorites: () => state.favorites,
    getCatchupProgressList: () => state.progress,
  },
}));
vi.mock('../../utils/frame-slices', () => ({
  onFrameOrTimeout: (run: () => void) => { requestAnimationFrame(run); },
  runInFrameSlices: async (step: () => boolean, options: { shouldContinue?: () => boolean } = {}) => {
    for (;;) {
      if (options.shouldContinue && !options.shouldContinue()) return false;
      if (step()) return true;
    }
  },
}));

vi.mock('../luna', () => ({
  isLunaAvailable: () => true,
  lunaRequest: (_uri: string, options: {
    method: string;
    onSuccess: (reply: Record<string, unknown>) => void;
    onFailure: (reply: Record<string, unknown>) => void;
  }) => {
    const reply = luna.replies[options.method];
    if (reply) options.onSuccess(reply);
    else options.onFailure({ returnValue: false });
    return { cancel: () => {} };
  },
}));

import { appVolume, CompanionClient, type CompanionHost } from './companion-client';
import { buildCompanionState } from './companion-state';
import { CompanionAsk } from './companion-intent';
import { setServicePort } from '../service-http';
import { harness } from '../../test/companion-worker';
import { CONFIG } from '../../config';
import { programId } from './companion-search';

const NOW = Date.UTC(2026, 0, 1, 20);
const HOUR = 60 * 60 * 1000;

const channel = (id: string, name = id): Channel => ({
  id, name, logo: '', group: 'Group A', url: `http://host/${id}`, extras: null, playlistIds: ['l1'],
  catchup: '', catchupSource: '', catchupDays: 0,
});

const programme = (title: string, start: number, stop: number): Programme => ({
  title, category: '', description: '', icon: '', start: new Date(start), stop: new Date(stop),
});

// The list entry a row names for `key`, as the mocked exact stream key.
const cidAt = (key: string): string => `cid:${key}`;
// The id a row carries for a program.
const pidOf = (title: string, start: number, catchupId?: string): string => programId({ title, start, catchupId });

const account = { id: 'a1', name: 'Alpha', url: 'http://host', source: 'xtream' } as never;

function makeHost(patch: Partial<CompanionHost> = {}): Mocked<CompanionHost> {
  return {
    press: vi.fn(),
    setPaused: vi.fn(),
    busy: vi.fn(() => false),
    section: vi.fn(() => 'live' as const),
    openSection: vi.fn(),
    playChannel: vi.fn(),
    playCatchup: vi.fn(),
    stepChannel: vi.fn(),
    setFavorite: vi.fn(),
    skipEpisode: vi.fn(() => true),
    seekState: vi.fn(() => null),
    seekTo: vi.fn(() => true),
    setWatchlist: vi.fn((): 'added' | 'removed' | 'full' | 'same' => 'added'),
    account: vi.fn(() => account),
    openMovie: vi.fn(),
    openSeries: vi.fn(),
    playing: vi.fn(() => null),
    previousChannel: vi.fn(() => null),
    audioTracks: vi.fn(() => []),
    selectAudioTrack: vi.fn(),
    subtitleTracks: vi.fn(() => []),
    selectSubtitleTrack: vi.fn(),
    aiReady: vi.fn(() => false),
    reminderToast: vi.fn(),
    ...patch,
  } as Mocked<CompanionHost>;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  state.channels = [channel('ch1', 'Alpha Sports'), channel('ch2', 'Bravo News'), channel('ch3', 'Alpha Locked')];
  state.guide = {
    ch1: [programme('Match live', NOW - HOUR, NOW + HOUR), programme('Match later', NOW + 2 * HOUR, NOW + 3 * HOUR)],
    ch2: [programme('Evening news', NOW - HOUR, NOW + HOUR)],
    ch3: [programme('Match locked', NOW + 2 * HOUR, NOW + 3 * HOUR)],
  };
  state.guarded = [];
  state.reminders = [];
  state.movies = [];
  state.series = [];
  state.recent = [];
  state.favorites = [];
  state.archive = [];
  state.progress = [];
  harness.reset(() => ({
    channels: state.channels, guide: state.guide, movies: state.movies, series: state.series, accountId: 'a1',
  }));
});

afterEach(() => {
  vi.useRealTimers();
  setServicePort(null);
});

describe('CompanionClient commands', () => {
  it('presses only the remote keys the TV remote has', async () => {
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(await client.execute({ type: 'key', action: 'up' })).toEqual({ ok: true });
    expect(host.press).toHaveBeenCalledWith('up');
    expect(await client.execute({ type: 'key', action: 'number' })).toEqual({ ok: false, error: 'invalid' });
    expect(host.press).toHaveBeenCalledTimes(1);
  });

  it('pauses and resumes the player itself, which the live preview\'s view would not', async () => {
    const summary = { kind: 'live' as const, title: 'ch1', detail: '', channel: null, catchupStart: null, paused: false };
    const host = makeHost({ playing: vi.fn(() => summary) });
    const client = new CompanionClient(host);
    await client.execute({ type: 'play-pause' });
    expect(host.setPaused).toHaveBeenLastCalledWith(true);
    summary.paused = true;
    await client.execute({ type: 'play-pause' });
    expect(host.setPaused).toHaveBeenLastCalledWith(false);
    expect(host.press).not.toHaveBeenCalled();
    host.playing.mockReturnValue(null);
    expect(await client.execute({ type: 'play-pause' })).toEqual({ ok: false, error: 'idle' });
  });

  it('opens Movies and Series only with an Xtream account', async () => {
    const host = makeHost({ account: vi.fn(() => null) });
    const client = new CompanionClient(host);
    expect(await client.execute({ type: 'section', section: 'movies' })).toEqual({ ok: false, error: 'unavailable' });
    expect(await client.execute({ type: 'section', section: 'epg' })).toEqual({ ok: true });
    expect(host.openSection).toHaveBeenCalledWith('epg');
  });

  it('never tunes a channel parental controls guard', async () => {
    state.guarded = ['ch3'];
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(await client.execute({ type: 'play-channel', key: 'ch3', cid: cidAt('ch3') })).toEqual({ ok: false, error: 'missing' });
    expect(await client.execute({ type: 'play-channel', key: 'ch2', cid: cidAt('ch2') })).toEqual({ ok: true });
    expect(host.playChannel).toHaveBeenCalledWith(1);
  });

  it('tunes the channel at a list place itself, even where its stream sits earlier, never a guarded one', () => {
    state.channels.push(channel('ch1', 'Alpha Sports'));
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(client.playChannelAt(3)).toEqual({ ok: true });
    expect(host.playChannel).toHaveBeenCalledWith(3);
    state.guarded = ['ch3'];
    expect(client.playChannelAt(2)).toEqual({ ok: false, error: 'missing' });
    expect(client.playChannelAt(9)).toEqual({ ok: false, error: 'missing' });
    expect(host.playChannel).toHaveBeenCalledTimes(1);
  });

  it('tunes the list place a row was offered for, while its stream is still there', async () => {
    state.channels.push(channel('ch1', 'Alpha Sports'));
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(await client.execute({ type: 'play-channel', key: 'ch1', cid: cidAt('ch1'), index: 3 })).toEqual({ ok: true });
    expect(host.playChannel).toHaveBeenLastCalledWith(3);
    // A place that now holds another stream: the key decides.
    expect(await client.execute({ type: 'play-channel', key: 'ch1', cid: cidAt('ch1'), index: 1 })).toEqual({ ok: true });
    expect(host.playChannel).toHaveBeenLastCalledWith(0);
  });

  it('steps channels as the TV remote\'s keys, only with a channel on and the TV free', () => {
    let at = 0;
    let moves = true;
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(client.stepChannel(true)).toEqual({ ok: false, error: 'idle' });
    host.playing.mockReturnValueOnce({ kind: 'vod', title: 'Movie One', detail: '', channel: null, catchupStart: null, paused: false } as never);
    expect(client.stepChannel(true)).toEqual({ ok: false, error: 'unavailable' });
    host.playing.mockImplementation(() => ({ kind: 'live', title: '', detail: '', channel: state.channels[at], catchupStart: null, paused: false }) as never);
    host.stepChannel.mockImplementation((up: boolean) => { if (moves) at += up ? 1 : -1; });
    expect(client.stepChannel(true)).toEqual({ ok: true });
    expect(client.stepChannel(false)).toEqual({ ok: true });
    expect(host.stepChannel.mock.calls.map(call => call[0])).toEqual([true, false]);
    // A step that left the channel as it was (a PIN asked, nowhere to go) did nothing.
    moves = false;
    expect(client.stepChannel(true)).toEqual({ ok: false, error: 'missing' });
    host.busy.mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect(client.stepChannel(true)).toEqual({ ok: false, error: 'busy' });
    host.busy.mockReturnValue(true);
    expect(client.stepChannel(true)).toEqual({ ok: false, error: 'busy' });
  });

  it('sets a favorite the phone asks for, never a guarded channel or under a busy TV', async () => {
    state.guarded = ['ch3'];
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(await client.execute({ type: 'favorite', key: 'ch2', on: true })).toEqual({ ok: true });
    expect(host.setFavorite).toHaveBeenLastCalledWith(state.channels[1], true);
    expect(await client.execute({ type: 'favorite', key: 'ch3', on: true })).toEqual({ ok: false, error: 'missing' });
    expect(await client.execute({ type: 'favorite', key: 'ch2', on: 'yes' })).toEqual({ ok: false, error: 'invalid' });
    host.busy.mockReturnValue(true);
    expect(await client.execute({ type: 'favorite', key: 'ch2', on: false })).toEqual({ ok: false, error: 'busy' });
    expect(client.openSection('settings')).toEqual({ ok: false, error: 'busy' });
    expect(host.setFavorite).toHaveBeenCalledTimes(1);
    host.busy.mockReturnValue(false);
    expect(client.openSection('settings')).toEqual({ ok: true });
    expect(host.openSection).toHaveBeenCalledWith('settings');
  });

  it('changes the watchlist only for a title the phone was shown, while the TV is free', async () => {
    const host = makeHost();
    const client = new CompanionClient(host);
    const item = { accountId: 'a1', streamId: 'm1', name: 'Movie One', poster: '', rating: '', categoryId: 'c1', containerExtension: 'mp4' };
    expect(await client.execute({ type: 'watchlist', kind: 'movie', id: 'm1', on: true })).toEqual({ ok: false, error: 'missing' });
    client.search.remember('movie', item as never);
    expect(await client.execute({ type: 'watchlist', kind: 'movie', id: 'm1', on: true })).toEqual({ ok: true });
    expect(host.setWatchlist).toHaveBeenLastCalledWith(account, 'movie', item, true);
    host.setWatchlist.mockReturnValueOnce('full').mockReturnValueOnce('same');
    expect(client.setWatchlist('movie', 'm1', true)).toEqual({ ok: true, full: true });
    expect(client.setWatchlist('movie', 'm1', true)).toEqual({ ok: true, same: true });
    expect(await client.execute({ type: 'watchlist', kind: 'movie', id: 'm1', on: 'yes' })).toEqual({ ok: false, error: 'invalid' });
    host.busy.mockReturnValue(true);
    expect(await client.execute({ type: 'watchlist', kind: 'movie', id: 'm1', on: false })).toEqual({ ok: false, error: 'busy' });
    expect(host.setWatchlist).toHaveBeenCalledTimes(3);
  });

  it('seeks only within what the undo was offered for, and only while the TV is free', async () => {
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(await client.execute({ type: 'seek', position: 10, item: 'live:ch1' })).toEqual({ ok: false, error: 'idle' });
    host.playing.mockReturnValue({ kind: 'live', title: '', detail: '', channel: state.channels[0], catchupStart: null, paused: false } as never);
    expect(await client.execute({ type: 'seek', position: 10, item: 'live:ch1' })).toEqual({ ok: true });
    expect(host.seekTo).toHaveBeenLastCalledWith(10);
    // Another channel now: the undo means nothing here.
    expect(await client.execute({ type: 'seek', position: 10, item: 'live:ch2' })).toEqual({ ok: false, error: 'ended' });
    expect(await client.execute({ type: 'seek', position: 'x', item: 'live:ch1' })).toEqual({ ok: false, error: 'invalid' });
    host.seekTo.mockReturnValueOnce(false);
    expect(await client.execute({ type: 'seek', position: 10, item: 'live:ch1' })).toEqual({ ok: false, error: 'unavailable' });
    host.busy.mockReturnValue(true);
    expect(await client.execute({ type: 'seek', position: 10, item: 'live:ch1' })).toEqual({ ok: false, error: 'busy' });
    expect(host.seekTo).toHaveBeenCalledTimes(2);
  });

  it('steps episodes only while a series plays, or counts down to its next', () => {
    const host = makeHost();
    const client = new CompanionClient(host);
    // Counting down to the next episode, nothing plays, yet the player starts it.
    expect(client.skipEpisode(true)).toEqual({ ok: true });
    host.skipEpisode.mockReturnValue(false);
    expect(client.skipEpisode(true)).toEqual({ ok: false, error: 'idle' });
    host.playing.mockReturnValue({ kind: 'vod', title: '', detail: '', channel: null, catchupStart: null, paused: false,
      vod: { kind: 'movie' } } as never);
    expect(client.skipEpisode(true)).toEqual({ ok: false, error: 'unavailable' });
    host.playing.mockReturnValue({ kind: 'vod', title: '', detail: '', channel: null, catchupStart: null, paused: false,
      vod: { kind: 'episode' } } as never);
    expect(client.skipEpisode(true)).toEqual({ ok: false, error: 'missing' });
    host.skipEpisode.mockReturnValue(true);
    expect(client.skipEpisode(false)).toEqual({ ok: true });
    expect(host.skipEpisode).toHaveBeenLastCalledWith(false);
    host.busy.mockReturnValue(true);
    expect(client.skipEpisode(true)).toEqual({ ok: false, error: 'busy' });
    expect(host.skipEpisode).toHaveBeenCalledTimes(5);
  });

  it('replays an aired program the archive has, from where it was left', async () => {
    const aired = NOW - 3 * HOUR;
    state.guide.ch1.unshift(programme('Match before', aired, NOW - 2 * HOUR));
    const host = makeHost();
    const client = new CompanionClient(host);
    const row = { key: 'ch1', cid: cidAt('ch1'), start: aired, pid: pidOf('Match before', aired) };
    expect(await client.execute({ type: 'replay', ...row })).toEqual({ ok: false, error: 'unavailable' });
    state.archive = ['ch1', 'ch3'];
    state.progress = [{ progStart: aired, position: 600, completed: false }];
    expect(await client.execute({ type: 'replay', ...row })).toEqual({ ok: true });
    expect(host.playCatchup).toHaveBeenCalledWith(0, expect.objectContaining({
      start: aired / 1000, end: (NOW - 2 * HOUR) / 1000, title: 'Match before', resumeSecs: 600,
    }));
    // On air, or never aired, or guarded: nothing to replay.
    expect(await client.execute({ type: 'replay', ...row, start: NOW - HOUR, pid: pidOf('Match live', NOW - HOUR) }))
      .toEqual({ ok: false, error: 'invalid' });
    expect(await client.execute({ type: 'replay', ...row, start: aired + 1 })).toEqual({ ok: false, error: 'missing' });
    state.guarded = ['ch3'];
    expect(await client.execute({ type: 'replay', ...row, key: 'ch3', cid: cidAt('ch3') })).toEqual({ ok: false, error: 'missing' });
    host.busy.mockReturnValue(true);
    expect(await client.execute({ type: 'replay', ...row })).toEqual({ ok: false, error: 'busy' });
    expect(host.playCatchup).toHaveBeenCalledTimes(1);
  });

  it('replays and reminds of the one of two programs starting together the row stands for', async () => {
    const aired = NOW - 3 * HOUR;
    const later = NOW + 3 * HOUR;
    state.guide.ch1.unshift(
      { ...programme('Match part one', aired, NOW - 2 * HOUR), catchupId: 'c1' },
      { ...programme('Match part two', aired, NOW - 2 * HOUR), catchupId: 'c2' },
      programme('Show one', later, later + HOUR),
      programme('Show two', later, later + HOUR),
    );
    state.archive = ['ch1'];
    const host = makeHost();
    const client = new CompanionClient(host);
    const at = { key: 'ch1', cid: cidAt('ch1') };
    expect(await client.execute({ type: 'replay', ...at, start: aired, pid: pidOf('Match part two', aired, 'c2'), ordinal: 1 }))
      .toEqual({ ok: true });
    expect(host.playCatchup).toHaveBeenCalledWith(0, expect.objectContaining({ title: 'Match part two', catchupId: 'c2' }));
    expect(await client.execute({ type: 'program', ...at, start: later, pid: pidOf('Show two', later), ordinal: 1 }))
      .toEqual({ ok: true, reminder: true });
    expect(state.reminders).toEqual([expect.objectContaining({ title: 'Show two' })]);
    // A row for a program the guide no longer lists is refused.
    expect(await client.execute({ type: 'replay', ...at, start: aired, pid: pidOf('Match part three', aired, 'c3'), ordinal: 2 }))
      .toEqual({ ok: false, error: 'missing' });
  });

  it('reminds of, tunes, and replays the very entry a row stands for when a stream is listed twice', async () => {
    const aired = NOW - 3 * HOUR;
    const later = NOW + 4 * HOUR;
    state.channels.push({ ...channel('ch1', 'Alpha Sports East'), extras: { guide: 'ch1b' } });
    state.guide.ch1b = [
      programme('East before', aired, NOW - 2 * HOUR),
      programme('East live', NOW - HOUR, NOW + 2 * HOUR),
      programme('East later', later, later + HOUR),
    ];
    state.archive = ['ch1'];
    const host = makeHost();
    const client = new CompanionClient(host);
    const east = { key: 'ch1', cid: cidAt('ch1'), index: 3 };
    expect(await client.execute({ type: 'program', ...east, start: later, pid: pidOf('East later', later) }))
      .toEqual({ ok: true, reminder: true });
    expect(state.reminders).toEqual([expect.objectContaining({ channelKey: 'ch1', title: 'East later' })]);
    expect(await client.execute({ type: 'program', ...east, start: NOW - HOUR, pid: pidOf('East live', NOW - HOUR) }))
      .toEqual({ ok: true });
    expect(host.playChannel).toHaveBeenLastCalledWith(3);
    expect(await client.execute({ type: 'replay', ...east, start: aired, pid: pidOf('East before', aired) }))
      .toEqual({ ok: true });
    expect(host.playCatchup).toHaveBeenCalledWith(3, expect.objectContaining({ title: 'East before' }));
  });

  it('replays no program the guide stopped listing while the archive loaded', async () => {
    const { XtreamArchiveService } = await import('../xtream-archive');
    const aired = NOW - 3 * HOUR;
    Object.assign(state.channels[0], {
      catchup: 'default', catchupSource: 'http://host/c1?start={utc}', catchupDays: 7, catchupAccountId: 'a1', catchupStreamId: '1',
    });
    state.guide.ch1.unshift(programme('Match before', aired, NOW - 2 * HOUR));
    state.archive = ['ch1'];
    vi.mocked(XtreamArchiveService.load).mockImplementationOnce(async () => {
      // The guide reloaded meanwhile, without the program.
      state.guide.ch1.shift();
      return null;
    });
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(await client.replay('ch1', cidAt('ch1'), aired, pidOf('Match before', aired), async () => true))
      .toEqual({ ok: false, error: 'missing' });
    expect(host.playCatchup).not.toHaveBeenCalled();
  });

  it('replays no program the guide replaced in the same slot while the archive loaded', async () => {
    const { XtreamArchiveService } = await import('../xtream-archive');
    const aired = NOW - 3 * HOUR;
    Object.assign(state.channels[0], {
      catchup: 'default', catchupSource: 'http://host/c1?start={utc}', catchupDays: 7, catchupAccountId: 'a1', catchupStreamId: '1',
    });
    state.guide.ch1.unshift({ ...programme('Match before', aired, NOW - 2 * HOUR), catchupId: 'c1' });
    state.archive = ['ch1'];
    vi.mocked(XtreamArchiveService.load).mockImplementationOnce(async () => {
      state.guide.ch1[0] = { ...programme('Other show', aired, NOW - 2 * HOUR), catchupId: 'c2' };
      return null;
    });
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(await client.replay('ch1', cidAt('ch1'), aired, pidOf('Match before', aired, 'c1'), async () => true))
      .toEqual({ ok: false, error: 'missing' });
    expect(host.playCatchup).not.toHaveBeenCalled();
  });

  it('replays on the entry a list reload rebuilt while the archive loaded, and on none it dropped', async () => {
    const { XtreamArchiveService } = await import('../xtream-archive');
    const aired = NOW - 3 * HOUR;
    const archived = (entry: Channel): Channel => ({ ...entry,
      catchup: 'default', catchupSource: 'http://host/c1?start={utc}', catchupDays: 7, catchupAccountId: 'a1', catchupStreamId: '1',
    } as Channel);
    state.channels = state.channels.map(archived);
    state.guide.ch1.unshift(programme('Match before', aired, NOW - 2 * HOUR));
    state.archive = ['ch1'];
    vi.mocked(XtreamArchiveService.load).mockImplementationOnce(async () => {
      state.channels = state.channels.map(entry => ({ ...entry }));
      return null;
    });
    const host = makeHost();
    const client = new CompanionClient(host);
    const row = ['ch1', cidAt('ch1'), aired, pidOf('Match before', aired)] as const;
    expect(await client.replay(...row, async () => true)).toEqual({ ok: true });
    expect(host.playCatchup).toHaveBeenCalledWith(0, expect.objectContaining({ title: 'Match before' }));
    vi.mocked(XtreamArchiveService.load).mockImplementationOnce(async () => {
      state.channels = state.channels.slice(1);
      return null;
    });
    expect(await client.replay(...row, async () => true)).toEqual({ ok: false, error: 'missing' });
    expect(host.playCatchup).toHaveBeenCalledTimes(1);
  });

  it('replays no program the guide put back on air while the archive loaded, where none can start over', async () => {
    const { XtreamArchiveService } = await import('../xtream-archive');
    const aired = NOW - 3 * HOUR;
    Object.assign(state.channels[0], {
      catchup: 'default', catchupSource: 'http://host/c1?start={utc}', catchupDays: 7, catchupAccountId: 'a1', catchupStreamId: '1',
    });
    state.guide.ch1.unshift(programme('Match before', aired, NOW - 2 * HOUR));
    state.archive = ['ch1'];
    vi.mocked(XtreamArchiveService.load).mockImplementationOnce(async () => {
      // The guide reloaded meanwhile, with the program running past now.
      state.guide.ch1[0] = programme('Match before', aired, NOW + HOUR);
      return null;
    });
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(await client.replay('ch1', cidAt('ch1'), aired, pidOf('Match before', aired), async () => true))
      .toEqual({ ok: false, error: 'invalid' });
    expect(host.playCatchup).not.toHaveBeenCalled();
  });

  it('acts on a row whose program the guide now ends at another time, as the guide now says', async () => {
    const aired = NOW - 3 * HOUR;
    const later = NOW + 3 * HOUR;
    state.guide.ch1.unshift(
      { ...programme('Match before', aired, NOW - 2 * HOUR), catchupId: 'c1' },
      programme('Show later', later, later + HOUR),
    );
    state.archive = ['ch1'];
    const host = makeHost();
    const client = new CompanionClient(host);
    // The rows were shown when the programs ended half an hour later; the
    // guide moved only their ends.
    const at = { key: 'ch1', cid: cidAt('ch1') };
    expect(await client.execute({ type: 'replay', ...at, start: aired, pid: pidOf('Match before', aired, 'c1') }))
      .toEqual({ ok: true });
    expect(host.playCatchup).toHaveBeenCalledWith(0, expect.objectContaining({ end: (NOW - 2 * HOUR) / 1000 }));
    expect(await client.execute({ type: 'program', ...at, start: later, pid: pidOf('Show later', later) }))
      .toEqual({ ok: true, reminder: true });
    expect(state.reminders).toEqual([expect.objectContaining({ startMs: later, stopMs: later + HOUR })]);
  });

  it('acts on no program the guide put in a row\'s slot since the phone listed it', async () => {
    const aired = NOW - 3 * HOUR;
    const later = NOW + 2 * HOUR;
    state.guide.ch1.unshift(programme('Match before', aired, NOW - 2 * HOUR));
    state.archive = ['ch1'];
    const at = { key: 'ch1', cid: cidAt('ch1') };
    state.guide.ch1 = [programme('Other before', aired, NOW - 2 * HOUR), programme('Other live', NOW - HOUR, NOW + HOUR),
      programme('Other later', later, NOW + 3 * HOUR)];
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(await client.execute({ type: 'replay', ...at, start: aired, pid: pidOf('Match before', aired) }))
      .toEqual({ ok: false, error: 'missing' });
    expect(await client.execute({ type: 'program', ...at, start: later, pid: pidOf('Match later', later) }))
      .toEqual({ ok: false, error: 'missing' });
    // A reminder row whose slot now holds another program that has started tunes nothing.
    expect(await client.execute({ type: 'program', ...at, start: NOW - HOUR, pid: pidOf('Match live', NOW - HOUR) }))
      .toEqual({ ok: false, error: 'missing' });
    expect(host.playCatchup).not.toHaveBeenCalled();
    expect(host.playChannel).not.toHaveBeenCalled();
    expect(state.reminders).toEqual([]);
  });

  it('finds a row\'s program by its id wherever the guide now orders it among those starting together', async () => {
    const later = NOW + 3 * HOUR;
    state.guide.ch1.push(programme('Show two', later, later + HOUR), programme('Show one', later, later + HOUR),
      programme('Show one', later, later + 2 * HOUR));
    const host = makeHost();
    const client = new CompanionClient(host);
    const at = { key: 'ch1', cid: cidAt('ch1'), start: later };
    // Listed second, now first.
    expect(await client.execute({ type: 'program', ...at, pid: pidOf('Show two', later), ordinal: 1 }))
      .toEqual({ ok: true, reminder: true });
    expect(state.reminders).toEqual([expect.objectContaining({ title: 'Show two' })]);
    // Of two alike, the ordinal picks.
    state.reminders = [];
    expect(await client.execute({ type: 'program', ...at, pid: pidOf('Show one', later), ordinal: 2 }))
      .toEqual({ ok: true, reminder: true });
    expect(state.reminders).toEqual([expect.objectContaining({ title: 'Show one', stopMs: later + 2 * HOUR })]);
  });

  it('tunes the entry a row names, never another sharing its key', async () => {
    const a = { ...channel('ch1', 'Alpha A'), url: 'http://host/ch1?token=a' };
    const b = { ...channel('ch1', 'Alpha B'), url: 'http://host/ch1?token=b' };
    state.channels = [a, channel('ch2'), b];
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(await client.execute({ type: 'play-channel', key: 'ch1', cid: 'cid:ch1?token=b', index: 2 })).toEqual({ ok: true });
    expect(host.playChannel).toHaveBeenLastCalledWith(2);
    // The list reloads without B, and A now sits where B was.
    state.channels = [channel('ch2'), channel('ch3'), a];
    expect(await client.execute({ type: 'play-channel', key: 'ch1', cid: 'cid:ch1?token=b', index: 2 }))
      .toEqual({ ok: false, error: 'missing' });
    expect(host.playChannel).toHaveBeenCalledTimes(1);
  });

  it('keeps to the one entry of a row\'s key whose token rotated, where the row named the only one', async () => {
    state.channels = [{ ...channel('ch1'), url: 'http://host/ch1?token=new' }, channel('ch2')];
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(await client.execute({ type: 'play-channel', key: 'ch1', cid: 'cid:ch1?token=old' })).toEqual({ ok: true });
    expect(host.playChannel).toHaveBeenLastCalledWith(0);
    // A row offered for one of two entries, or a key two entries now share, can't tell which.
    expect(await client.execute({ type: 'play-channel', key: 'ch1', cid: 'cid:ch1?token=old', index: 0 }))
      .toEqual({ ok: false, error: 'missing' });
    state.channels.push({ ...channel('ch1'), url: 'http://host/ch1?token=other' });
    expect(await client.execute({ type: 'play-channel', key: 'ch1', cid: 'cid:ch1?token=old' })).toEqual({ ok: false, error: 'missing' });
    expect(host.playChannel).toHaveBeenCalledTimes(1);
  });

  it('replays a program on the entry its row names, never another sharing its key', async () => {
    const aired = NOW - 3 * HOUR;
    const a = { ...channel('ch1', 'Alpha A'), url: 'http://host/ch1?token=a' };
    const b = { ...channel('ch1', 'Alpha B'), url: 'http://host/ch1?token=b' };
    state.channels = [a, channel('ch2'), b];
    state.guide.ch1.unshift(programme('Match before', aired, NOW - 2 * HOUR));
    state.archive = ['ch1'];
    const host = makeHost();
    const client = new CompanionClient(host);
    const row = { key: 'ch1', cid: 'cid:ch1?token=b', start: aired, pid: pidOf('Match before', aired), index: 2 };
    expect(await client.execute({ type: 'replay', ...row })).toEqual({ ok: true });
    expect(host.playCatchup).toHaveBeenLastCalledWith(2, expect.objectContaining({ start: aired / 1000 }));
    state.channels = [a];
    expect(await client.execute({ type: 'replay', ...row })).toEqual({ ok: false, error: 'missing' });
    expect(host.playCatchup).toHaveBeenCalledTimes(1);
  });

  it('does not resume another program that started at the same time', async () => {
    const aired = NOW - 3 * HOUR;
    state.guide.ch1.unshift({ ...programme('Match before', aired, NOW - 2 * HOUR), catchupId: 'p2' });
    state.archive = ['ch1'];
    state.progress = [{ progStart: aired, position: 600, completed: false, title: 'Other', catchupId: 'p1' }];
    const host = makeHost();
    const client = new CompanionClient(host);
    const row = { key: 'ch1', cid: cidAt('ch1'), start: aired, pid: pidOf('Match before', aired, 'p2') };
    expect(await client.execute({ type: 'replay', ...row })).toEqual({ ok: true });
    expect(host.playCatchup.mock.calls[0][1]).not.toHaveProperty('resumeSecs');
  });

  it('resumes a program that started at the same time under the same title', async () => {
    const aired = NOW - 3 * HOUR;
    state.guide.ch1.unshift({ ...programme('Match before', aired, NOW - 2 * HOUR), catchupId: 'p2' });
    state.archive = ['ch1'];
    state.progress = [{ progStart: aired, position: 600, completed: false, title: 'Match before', catchupId: 'p1' }];
    const host = makeHost();
    const client = new CompanionClient(host);
    const row = { key: 'ch1', cid: cidAt('ch1'), start: aired, pid: pidOf('Match before', aired, 'p2') };
    expect(await client.execute({ type: 'replay', ...row })).toEqual({ ok: true });
    expect(host.playCatchup).toHaveBeenCalledWith(0, expect.objectContaining({ catchupId: 'p2', resumeSecs: 600 }));
  });

  it('replays the program on air only from an archive that can start it over', async () => {
    const { canStartOver } = await import('../start-over');
    state.archive = ['ch1'];
    const host = makeHost();
    const client = new CompanionClient(host);
    const row = { key: 'ch1', cid: cidAt('ch1'), start: NOW - HOUR, pid: pidOf('Match live', NOW - HOUR) };
    expect(await client.execute({ type: 'replay', ...row })).toEqual({ ok: false, error: 'invalid' });
    vi.mocked(canStartOver).mockReturnValue(true);
    state.progress = [{ progStart: NOW - HOUR, position: 900, completed: false }];
    expect(await client.execute({ type: 'replay', ...row })).toEqual({ ok: true });
    expect(host.playCatchup).toHaveBeenCalledWith(0, expect.objectContaining({ start: (NOW - HOUR) / 1000, resumeSecs: 900 }));
    vi.mocked(canStartOver).mockReturnValue(false);
  });

  it('replays for no phone that left while the archive loaded', async () => {
    const aired = NOW - 3 * HOUR;
    Object.assign(state.channels[0], {
      catchup: 'default', catchupSource: 'http://host/c1?start={utc}', catchupDays: 7, catchupAccountId: 'a1', catchupStreamId: '1',
    });
    state.guide.ch1.unshift(programme('Match before', aired, NOW - 2 * HOUR));
    state.archive = ['ch1'];
    const host = makeHost();
    const client = new CompanionClient(host);
    const wanted = vi.fn(async () => false);
    expect(await client.replay('ch1', cidAt('ch1'), aired, pidOf('Match before', aired), wanted)).toEqual({ ok: false, error: 'cancelled' });
    expect(wanted).toHaveBeenCalled();
    expect(host.playCatchup).not.toHaveBeenCalled();
  });

  it('replays for no phone that left while the row was found, though no archive loads', async () => {
    const aired = NOW - 3 * HOUR;
    state.guide.ch1.unshift(programme('Match before', aired, NOW - 2 * HOUR));
    state.archive = ['ch1'];
    const host = makeHost();
    const client = new CompanionClient(host);
    const wanted = vi.fn(async () => false);
    expect(await client.replay('ch1', cidAt('ch1'), aired, pidOf('Match before', aired), wanted)).toEqual({ ok: false, error: 'cancelled' });
    expect(wanted).toHaveBeenCalled();
    expect(host.playCatchup).not.toHaveBeenCalled();
  });

  it('toggles a future program reminder and tunes one on air', async () => {
    const host = makeHost();
    const client = new CompanionClient(host);
    const later = NOW + 2 * HOUR;
    const row = { key: 'ch1', cid: cidAt('ch1'), start: later, pid: pidOf('Match later', later) };
    expect(await client.execute({ type: 'program', ...row })).toEqual({ ok: true, reminder: true });
    expect(state.reminders).toEqual([expect.objectContaining({ channelKey: 'ch1', startMs: later, title: 'Match later' })]);
    expect(host.reminderToast).toHaveBeenLastCalledWith(true);
    expect(await client.execute({ type: 'program', ...row })).toEqual({ ok: true, reminder: false });
    expect(state.reminders).toEqual([]);
    expect(await client.execute({ type: 'program', ...row, start: NOW - HOUR, pid: pidOf('Match live', NOW - HOUR) }))
      .toEqual({ ok: true });
    expect(host.playChannel).toHaveBeenCalledWith(0);
  });

  it('searches channels, the coming programs, and the catalog, leaving out guarded ones', async () => {
    state.guarded = ['ch3', 'm2'];
    state.movies = [
      { accountId: 'a1', streamId: 'm1', name: 'Alpha Movie', poster: 'javascript:alert(1)', rating: '7', categoryId: 'c1', containerExtension: 'mp4' },
      { accountId: 'a1', streamId: 'm2', name: 'Alpha Hidden', poster: '', rating: '', categoryId: 'c1', containerExtension: 'mp4' },
    ];
    const client = new CompanionClient(makeHost());
    const reply = await client.execute({ type: 'search', query: 'alpha' }) as {
      ok: boolean;
      results: { channels: Array<{ key: string }>; programs: Array<{ title: string }>; titles: Array<{ id: string; poster: string }> };
    };
    expect(reply.ok).toBe(true);
    expect(reply.results.channels.map(row => row.key)).toEqual(['ch1']);
    expect(reply.results.titles).toEqual([expect.objectContaining({ id: 'm1', poster: '' })]);

    const matches = await client.execute({ type: 'search', query: 'match' }) as typeof reply;
    expect(matches.results.programs.map(row => row.title)).toEqual(['Match live', 'Match later']);
  });

  it('opens a searched title on the TV', async () => {
    state.movies = [
      { accountId: 'a1', streamId: 'm1', name: 'Alpha Movie', poster: '', rating: '', categoryId: 'c1', containerExtension: 'mp4' },
    ];
    const host = makeHost();
    const client = new CompanionClient(host);
    expect(await client.execute({ type: 'open-title', kind: 'movie', id: 'm1' })).toEqual({ ok: false, error: 'missing' });
    await client.execute({ type: 'search', query: 'alpha' });
    expect(await client.execute({ type: 'open-title', kind: 'movie', id: 'm1' })).toEqual({ ok: true });
    expect(host.openMovie).toHaveBeenCalledWith(account, state.movies[0]);
  });

  it('never switches views under a prompt or list editing, but still passes keys to it', async () => {
    state.movies = [
      { accountId: 'a1', streamId: 'm1', name: 'Alpha Movie', poster: '', rating: '', categoryId: 'c1', containerExtension: 'mp4' },
    ];
    const host = makeHost({ busy: vi.fn(() => true) });
    const client = new CompanionClient(host);
    await client.execute({ type: 'search', query: 'alpha' });
    expect(await client.execute({ type: 'section', section: 'epg' })).toEqual({ ok: false, error: 'busy' });
    expect(await client.execute({ type: 'play-channel', key: 'ch1', cid: cidAt('ch1') })).toEqual({ ok: false, error: 'busy' });
    expect(await client.execute({ type: 'program', key: 'ch1', cid: cidAt('ch1'), start: NOW - HOUR, pid: pidOf('Match live', NOW - HOUR) }))
      .toEqual({ ok: false, error: 'busy' });
    expect(await client.execute({ type: 'open-title', kind: 'movie', id: 'm1' })).toEqual({ ok: false, error: 'busy' });
    expect(host.openSection).not.toHaveBeenCalled();
    expect(host.playChannel).not.toHaveBeenCalled();
    expect(host.openMovie).not.toHaveBeenCalled();
    expect(await client.execute({ type: 'key', action: 'back' })).toEqual({ ok: true });
  });

  it('removes a reminder without tuning in, even once its program has started', async () => {
    const host = makeHost();
    const client = new CompanionClient(host);
    const start = NOW - HOUR;
    state.reminders = [{ channelKey: 'ch1', startMs: start, title: 'Match live' }];
    expect(await client.execute({ type: 'unremind', key: 'ch1', start })).toEqual({ ok: true, reminder: false });
    expect(state.reminders).toEqual([]);
    expect(host.playChannel).not.toHaveBeenCalled();
  });

  it('opens a title only in the account and under the rules it was found with', async () => {
    state.movies = [
      { accountId: 'a1', streamId: 'm1', name: 'Alpha Movie', poster: '', rating: '', categoryId: 'c1', containerExtension: 'mp4' },
    ];
    const host = makeHost();
    const client = new CompanionClient(host);
    await client.execute({ type: 'search', query: 'alpha' });
    host.account.mockReturnValue({ id: 'a2', name: 'Bravo', url: 'http://host', source: 'xtream' } as never);
    expect(await client.execute({ type: 'open-title', kind: 'movie', id: 'm1' })).toEqual({ ok: false, error: 'missing' });
    host.account.mockReturnValue(account);
    state.guarded = ['m1'];
    expect(await client.execute({ type: 'open-title', kind: 'movie', id: 'm1' })).toEqual({ ok: false, error: 'missing' });
    expect(host.openMovie).not.toHaveBeenCalled();
  });

  it('loads the catalog again after a failed load, not an empty one for minutes', async () => {
    const catalog = await import('../xtream-catalog');
    vi.mocked(catalog.syncAllVodStreams).mockRejectedValueOnce(new Error('network'));
    state.movies = [
      { accountId: 'a1', streamId: 'm1', name: 'Alpha Movie', poster: '', rating: '', categoryId: 'c1', containerExtension: 'mp4' },
    ];
    const client = new CompanionClient(makeHost());
    const first = await client.execute({ type: 'search', query: 'alpha' }) as unknown as { results: { titles: unknown[] } };
    expect(first.results.titles).toEqual([]);
    vi.setSystemTime(Date.now() + CONFIG.SEARCH.INDEX_RETRY_DELAY_MS);
    const second = await client.execute({ type: 'search', query: 'alpha' }) as unknown as { results: { titles: unknown[] } };
    expect(second.results.titles).toHaveLength(1);
    // The phone remote never loads a catalog on the page.
    expect(pageLoads.vod).not.toHaveBeenCalled();
  });

  it('refuses an AI request until the AI is ready', async () => {
    const client = new CompanionClient(makeHost());
    expect(await client.execute({ type: 'ask', text: 'tonight' })).toEqual({ ok: false, error: 'ai-off' });
  });
});

describe('appVolume', () => {
  it('keeps the control after a press the TV took, even when the level reads back empty', async () => {
    luna.replies = { volumeUp: { returnValue: true }, getVolume: null };
    expect(await appVolume('up')).toEqual({ available: true, volume: null, muted: null });
    // A mute the TV took is known even unread, so the next press unmutes.
    luna.replies = { setMuted: { returnValue: true }, getVolume: null };
    expect(await appVolume('mute')).toEqual({ available: true, volume: null, muted: true });
    expect(await appVolume('unmute')).toEqual({ available: true, volume: null, muted: false });
    luna.replies = { setMuted: { returnValue: true }, getVolume: { returnValue: true, volumeStatus: { volume: 7, muteStatus: true } } };
    expect(await appVolume('mute')).toEqual({ available: true, volume: 7, muted: true });
  });

  it('reports a refused press or an unknown action as unavailable', async () => {
    luna.replies = { getVolume: { returnValue: true, volume: 3 } };
    expect((await appVolume('down')).available).toBe(false);
    expect((await appVolume('louder')).available).toBe(false);
  });
});

describe('CompanionClient transport', () => {
  it('sends the state only when it changed, unless a phone says hello', async () => {
    setServicePort(4321);
    const puts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit = {}) => {
      if (init.method === 'PUT') puts.push(String(init.body));
      return new Response('{}');
    }));
    try {
      const client = new CompanionClient(makeHost());
      await client.publish();
      await client.publish();
      expect(puts).toHaveLength(1);
      await client.execute({ type: 'hello' });
      expect(puts).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('asks the service whether the phone still waits before an AI request acts', async () => {
    setServicePort(4321);
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      urls.push(`${init.method ?? 'GET'} ${url}`);
      if (url.endsWith('/companion/requests')) {
        return new Response(JSON.stringify([{ id: 9, command: { type: 'ask', text: 'news', locale: 'en' } }]));
      }
      if (url.endsWith('/companion/requests/9') && !init.method) return new Response('{}', { status: 404 });
      return new Response('{}');
    }));
    let wanted: boolean | null = null;
    const ask = vi.spyOn(CompanionAsk.prototype, 'ask').mockImplementation(async (...args: unknown[]) => {
      wanted = await (args[3] as () => Promise<boolean>)();
      return { ok: false, error: 'cancelled' };
    });
    try {
      await new CompanionClient(makeHost({ aiReady: vi.fn(() => true) })).processRequests();
      await vi.waitFor(() => expect(wanted).toBe(false));
      expect(urls).toContain('GET http://127.0.0.1:4321/companion/requests/9');
    } finally {
      ask.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('replays for no phone whose request timed out while the archive loaded', async () => {
    const { XtreamArchiveService } = await import('../xtream-archive');
    const aired = NOW - 3 * HOUR;
    Object.assign(state.channels[0], {
      catchup: 'default', catchupSource: 'http://host/c1?start={utc}', catchupDays: 7, catchupAccountId: 'a1', catchupStreamId: '1',
    });
    state.guide.ch1.unshift(programme('Match before', aired, NOW - 2 * HOUR));
    state.archive = ['ch1'];
    let gone = false;
    vi.mocked(XtreamArchiveService.load).mockImplementationOnce(async () => {
      gone = true;
      return null;
    });
    setServicePort(4321);
    const replies: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/companion/requests')) {
        return new Response(JSON.stringify([{ id: 9, command: { type: 'replay', key: 'ch1', cid: cidAt('ch1'), start: aired, pid: pidOf('Match before', aired) } }]));
      }
      if (url.endsWith('/companion/requests/9') && !init.method) return new Response('{}', { status: gone ? 404 : 200 });
      if (url.endsWith('/companion/requests/9')) replies.push(String(init.body));
      return new Response('{}');
    }));
    try {
      const host = makeHost();
      await new CompanionClient(host).processRequests();
      await vi.waitFor(() => expect(replies).toHaveLength(1));
      expect(JSON.parse(replies[0])).toEqual({ ok: false, error: 'cancelled' });
      expect(host.playCatchup).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('takes the queued commands and posts each reply back', async () => {
    setServicePort(4321);
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body as string | undefined });
      if (url.endsWith('/companion/requests')) {
        return new Response(JSON.stringify([{ id: 7, command: { type: 'key', action: 'down' } }]));
      }
      return new Response('{}');
    }));
    try {
      const host = makeHost();
      await new CompanionClient(host).processRequests();
      await vi.waitFor(() => expect(calls.some(call => call.url.endsWith('/companion/requests/7'))).toBe(true));
      expect(host.press).toHaveBeenCalledWith('down');
      const reply = calls.find(call => call.url.endsWith('/companion/requests/7'))!;
      expect(reply.method).toBe('POST');
      expect(JSON.parse(reply.body!)).toEqual({ ok: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('buildCompanionState', () => {
  const source = (patch = {}) => ({
    section: () => 'live' as const,
    playing: () => null,
    audioTracks: () => [],
    subtitleTracks: () => [],
    hasCatalog: () => true,
    aiReady: () => false,
    ...patch,
  });

  it('lists recent and favorite channels with what airs now, never guarded ones', () => {
    state.guarded = ['ch3'];
    state.recent = ['ch3', 'ch2'];
    state.favorites = ['ch1', 'missing'];
    const snapshot = buildCompanionState(source());
    expect(snapshot.recent).toEqual([{ key: 'ch2', cid: cidAt('ch2'), name: 'Bravo News', detail: 'Evening news' }]);
    expect(snapshot.favorites).toEqual([{ key: 'ch1', cid: cidAt('ch1'), name: 'Alpha Sports', detail: 'Match live' }]);
    expect(JSON.stringify(snapshot)).not.toContain('http://');
  });

  it('describes what plays with its program, and marks an AI subtitle as in the player menu', () => {
    const playing = { kind: 'live' as const, title: 'Alpha Sports', detail: '', channel: state.channels[0], catchupStart: null, paused: true };
    const snapshot = buildCompanionState(source({
      playing: () => playing,
      audioTracks: () => [{ index: 0, label: 'Track 1', active: true }],
      subtitleTracks: () => [{ index: 2, label: 'Track 2', active: false, aiSource: 'Track 1', aiCode: 'EN' }],
    }));
    expect(snapshot.playing).toEqual({ kind: 'live', title: 'Alpha Sports', detail: 'Match live', paused: true });
    expect(snapshot.audio).toEqual([{ index: 0, label: 'Track 1', active: true, available: true }]);
    expect(snapshot.subtitles[0].label).toBe('Track 2 · ✦ AI · EN');
  });

  it('names the catch-up programme its replay plays, not the first of those starting together', () => {
    const start = Date.now() - 2 * 60 * 60 * 1000;
    state.guide.ch1 = [programme('First Half', start, start + 1000), programme('Second Half', start, start + 2000)];
    const playing = {
      kind: 'catchup' as const, title: 'Alpha Sports', detail: '', channel: state.channels[0], catchupStart: start,
      catchup: { title: 'Second Half', start, stop: start + 2000 }, paused: false,
    };
    expect(buildCompanionState(source({ playing: () => playing })).playing?.detail).toBe('Second Half');
  });

  it('keeps a guarded channel that plays unnamed', () => {
    state.guarded = ['ch3'];
    const playing = { kind: 'live' as const, title: 'Alpha Locked', detail: '', channel: state.channels[2], catchupStart: null, paused: false };
    expect(buildCompanionState(source({ playing: () => playing })).playing)
      .toEqual({ kind: 'live', title: '', detail: '', paused: false });
  });

  it('keeps a guarded movie or episode that plays unnamed', () => {
    state.guarded = ['s9'];
    const vod = {
      url: 'http://host/a', title: 'Series Nine', poster: '', accountId: 'x1', itemId: 'e1',
      kind: 'episode' as const, categoryId: '2', parentalItemId: 's9', subtitles: [], episodeTitle: 'Pilot',
    };
    const playing = { kind: 'vod' as const, title: 'Series Nine', detail: 'Pilot', channel: null, catchupStart: null, paused: false, vod };
    expect(buildCompanionState(source({ playing: () => playing })).playing)
      .toEqual({ kind: 'vod', title: '', detail: '', paused: false });
  });
});
