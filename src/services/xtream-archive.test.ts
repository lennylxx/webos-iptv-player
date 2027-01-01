import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Channel } from '../types';

const { getPlaylists, getArchiveListings, getShortEpg } = vi.hoisted(() => ({
  getPlaylists: vi.fn(),
  getArchiveListings: vi.fn(),
  getShortEpg: vi.fn(),
}));

vi.mock('./storage-service', () => ({
  StorageService: { getPlaylists },
}));
vi.mock('./xtream-client', () => ({
  createXtreamClient: () => ({ getArchiveListings, getShortEpg }),
}));

import { CONFIG } from '../config';
import { XtreamEpg } from './xtream-epg';
import { archiveCacheSizeForTests, XtreamArchiveService } from './xtream-archive';

const START = 1709978400;
const channel = (over: Partial<Channel> = {}): Channel => ({
  id: 'ch1',
  name: 'Channel 1',
  logo: '',
  group: 'News',
  url: 'http://host/live/u1/p1/101.ts',
  extras: null,
  playlistIds: ['x1'],
  catchup: 'xtream',
  catchupSource: 'http://host/timeshift/{start}',
  catchupDays: 7,
  catchupAccountId: 'x1',
  catchupStreamId: '101',
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  XtreamArchiveService.clear();
  getPlaylists.mockReturnValue([{
    id: 'x1',
    name: 'Account 1',
    url: 'http://host',
    source: 'xtream',
    xtream: { username: 'u1', password: 'p1' },
  }]);
});

describe('XtreamArchiveService', () => {
  it('caches a missing account as unavailable until sources change', async () => {
    getPlaylists.mockReturnValueOnce([]);
    await XtreamArchiveService.load(channel());
    expect(XtreamArchiveService.getCached(channel())).toBeNull();
    await XtreamArchiveService.load(channel());
    expect(getArchiveListings).not.toHaveBeenCalled();
    XtreamArchiveService.clear();
    getArchiveListings.mockResolvedValueOnce([]);
    await XtreamArchiveService.load(channel());
    expect(getArchiveListings).toHaveBeenCalledTimes(1);
  });

  it('cancels stale guide prefetches but keeps a request joined by a replay', async () => {
    const signals: AbortSignal[] = [];
    const finish: Array<() => void> = [];
    getArchiveListings.mockImplementation((_id, signal: AbortSignal) => new Promise(resolve => {
      signals.push(signal);
      finish.push(() => resolve([]));
      signal.addEventListener('abort', () => resolve(null));
    }));
    const first = XtreamArchiveService.load(channel(), 'guide');
    const second = XtreamArchiveService.load(channel({ catchupStreamId: '102' }), 'guide');
    expect(signals[0].aborted).toBe(true);
    await first;
    expect(XtreamArchiveService.getCached(channel())).toBeUndefined();
    const replay = XtreamArchiveService.load(channel({ catchupStreamId: '102' }));
    const third = XtreamArchiveService.load(channel({ catchupStreamId: '103' }), 'guide');
    expect(signals[1].aborted).toBe(false);
    finish.forEach(done => done());
    await Promise.all([second, replay, third]);
    expect(getArchiveListings).toHaveBeenCalledTimes(3);
  });

  it('promotes a queued guide request when the viewer confirms replay', async () => {
    const release: Array<() => void> = [];
    getArchiveListings.mockImplementation(() => new Promise(resolve => release.push(() => resolve([]))));
    const ch = (id: string) => channel({ catchupStreamId: id });
    const first = XtreamArchiveService.load(ch('1'));
    const second = XtreamArchiveService.load(ch('2'));
    const preview = XtreamArchiveService.load(ch('3'), 'player');
    const guide = XtreamArchiveService.load(ch('4'), 'guide');
    const replay = XtreamArchiveService.load(ch('4'));
    release[0]();
    await first;
    expect(getArchiveListings.mock.calls[2][0]).toBe('4');
    release[1]();
    await second;
    release[2]();
    release[3]();
    await Promise.all([preview, guide, replay]);
  });

  it('loads guide listings for a shared live-only row without an archive account', async () => {
    const ch = channel({ playlistIds: ['m', 'x1'], liveAccountId: 'x1', liveStreamId: '101',
      catchupAccountId: undefined, catchupStreamId: undefined });
    getShortEpg.mockResolvedValue([]);
    getArchiveListings.mockResolvedValue([]);
    await XtreamEpg.short(ch);
    await XtreamEpg.load(ch, 'full');
    expect(getShortEpg).toHaveBeenCalledWith('101', expect.anything());
    expect(getArchiveListings).toHaveBeenCalledWith('101', expect.anything());
  });

  it('keeps archive titles out of the live guide when the streams differ', async () => {
    const ch = channel({ liveStreamId: '101', catchupStreamId: '999' });
    getArchiveListings.mockImplementation(async (id: string) => [
      { start: START, stop: START + 60, title: id, hasArchive: id === '999' },
    ]);
    await XtreamArchiveService.load(ch);
    expect(XtreamEpg.cached(ch, 'full')).toBeUndefined();
    expect((await XtreamEpg.load(ch, 'full'))?.programmes[0].title).toBe('101');
    expect(XtreamArchiveService.getCached(ch)?.get(START)).toBe(true);
  });

  it('looks up live listings by catalog ID and archive availability by archive ID', async () => {
    const ch = channel({ liveStreamId: '101', catchupStreamId: '999' });
    getShortEpg.mockResolvedValue([]);
    getArchiveListings.mockResolvedValue([]);
    await XtreamEpg.short(ch);
    await XtreamArchiveService.load(ch);
    expect(getShortEpg).toHaveBeenCalledWith('101', expect.anything());
    expect(getArchiveListings).toHaveBeenCalledWith('999', expect.anything());
  });

  it('shares an in-flight archive with the guide and skips a redundant short request', async () => {
    const now = Math.floor(Date.now() / 1000);
    getArchiveListings.mockResolvedValue([
      { start: now, stop: now + 60, title: 'Now', hasArchive: false },
      { start: now - 60, stop: now, hasArchive: true },
    ]);
    const ch = channel();
    const [flags, full, short] = await Promise.all([
      XtreamArchiveService.load(ch), XtreamEpg.load(ch, 'full'), XtreamEpg.short(ch),
    ]);
    expect(flags?.get(now - 60)).toBe(true);
    expect(full?.programmes.map(p => p.title)).toEqual(['Now']);
    expect(short).toBe(full);
    expect(getArchiveListings).toHaveBeenCalledTimes(1);
    expect(getShortEpg).not.toHaveBeenCalled();
  });

  it('does not use short listings to decide archive availability or request a generic playlist', async () => {
    getShortEpg.mockResolvedValue([{ start: START, stop: START + 60, title: 'A', hasArchive: false }]);
    const ch = channel({ catchupAccountId: undefined, catchup: '', catchupDays: 0 });
    await Promise.all([XtreamEpg.short(ch), XtreamEpg.short(ch)]);
    expect(XtreamArchiveService.getCached(channel())).toBeUndefined();
    expect((await XtreamEpg.short(channel({ catchupAccountId: undefined, playlistIds: ['m1'] })))?.programmes).toEqual([]);
    expect(getShortEpg).toHaveBeenCalledTimes(1);
  });

  it('drops a late response after the account changes', async () => {
    let finish!: () => void;
    getArchiveListings.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve([]); }));
    const pending = XtreamArchiveService.load(channel());
    const short = XtreamEpg.short(channel());
    XtreamArchiveService.clear();
    finish();
    await pending;
    expect(await short).toBeNull();
    expect(getShortEpg).not.toHaveBeenCalled();
    expect(XtreamArchiveService.getCached(channel())).toBeUndefined();
  });

  it('limits downloads per account and reuses empty short results until expiry', async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const held = new Promise<never[]>(resolve => { finish = () => resolve([]); });
      getShortEpg.mockResolvedValue([]).mockReturnValueOnce(held).mockReturnValueOnce(held);
      const channels = ['101', '102', '103'].map(catchupStreamId => channel({ catchupStreamId }));
      const loads = channels.map(ch => XtreamEpg.short(ch));
      expect(getShortEpg).toHaveBeenCalledTimes(2);
      finish();
      await Promise.all(loads);
      await XtreamEpg.short(channels[0]);
      expect(getShortEpg).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(CONFIG.XTREAM.SHORT_EPG_TTL_MS);
      await XtreamEpg.short(channels[0]);
      expect(getShortEpg).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses explicit has_archive flags as authoritative availability', async () => {
    getArchiveListings.mockResolvedValue([
      { start: START, stop: START + 3600, hasArchive: true },
      { start: START + 3600, stop: START + 7200, hasArchive: false },
    ]);
    const ch = channel();
    await XtreamArchiveService.load(ch);
    expect(XtreamArchiveService.isAvailable(ch, START * 1000, START * 1000 + 1000)).toBe(true);
    expect(XtreamArchiveService.isAvailable(ch, (START + 3600) * 1000, START * 1000 + 1000)).toBe(false);
  });

  it('counts "no archive" on a program still airing as unknown', async () => {
    getArchiveListings.mockResolvedValue([{ start: START, stop: START + 3600, hasArchive: false }]);
    const ch = channel();
    await XtreamArchiveService.load(ch);
    expect(XtreamArchiveService.isAvailable(ch, START * 1000, START * 1000 + 1000)).toBe(false);
    expect(XtreamArchiveService.isAvailable(ch, START * 1000, START * 1000 + 1000, undefined, true)).toBe(true);
  });

  it('forgets "no archive" on a program that ends after the listing was asked for', async () => {
    const at = (seconds: number): number => (START + seconds) * 1000;
    vi.useFakeTimers({ now: at(3590) });
    onTestFinished(() => { vi.useRealTimers(); });
    let answer!: () => void;
    const rows = [
      { start: START - 3600, stop: START, hasArchive: false },
      { start: START, stop: START + 3600, hasArchive: false },
    ];
    getArchiveListings.mockReturnValueOnce(new Promise(resolve => { answer = () => resolve(rows); }));
    const ch = channel();
    const loading = XtreamArchiveService.load(ch);
    await vi.advanceTimersByTimeAsync(20_000); // it ends while the answer is on its way
    answer();
    await loading;
    expect(XtreamArchiveService.isAvailable(ch, at(0))).toBe(true);
    expect(XtreamArchiveService.isAvailable(ch, at(-3600))).toBe(false);

    vi.advanceTimersByTime(CONFIG.XTREAM.ARCHIVE_TTL_MS);
    getArchiveListings.mockResolvedValueOnce(rows);
    await XtreamArchiveService.load(ch);
    expect(XtreamArchiveService.isAvailable(ch, at(0))).toBe(false);
  });

  it('matches small timestamp differences between XMLTV and Xtream EPG', async () => {
    getArchiveListings.mockResolvedValue([
      { start: START + 30, stop: START + 3630, hasArchive: true },
    ]);
    const ch = channel();
    await XtreamArchiveService.load(ch);
    expect(XtreamArchiveService.isAvailable(ch, START * 1000, START * 1000 + 1000)).toBe(true);
  });

  it('falls back to channel-level catch-up when the endpoint fails or omits flags', async () => {
    const failed = channel();
    getArchiveListings.mockResolvedValueOnce(null);
    await XtreamArchiveService.load(failed);
    expect(XtreamArchiveService.isAvailable(failed, START * 1000, START * 1000 + 1000)).toBe(true);

    XtreamArchiveService.clear();
    getArchiveListings.mockResolvedValueOnce([
      { start: START, stop: START + 3600, hasArchive: null },
    ]);
    await XtreamArchiveService.load(failed);
    expect(XtreamArchiveService.isAvailable(failed, START * 1000, START * 1000 + 1000)).toBe(true);
  });

  it('falls back to channel-level catch-up for an empty or windowed response', async () => {
    getArchiveListings.mockResolvedValue([]);
    const ch = channel();
    await XtreamArchiveService.load(ch);
    expect(XtreamArchiveService.isAvailable(ch, START * 1000, START * 1000 + 1000)).toBe(true);
  });

  it('allows an XMLTV program absent from a partial Xtream listing response', async () => {
    getArchiveListings.mockResolvedValue([
      { start: START, stop: START + 3600, hasArchive: true },
    ]);
    const ch = channel();
    await XtreamArchiveService.load(ch);
    expect(XtreamArchiveService.isAvailable(
      ch,
      (START + 7200) * 1000,
      START * 1000 + 1000,
    )).toBe(true);
  });

  it('deduplicates concurrent requests and caches the result', async () => {
    getArchiveListings.mockResolvedValue([
      { start: START, stop: START + 3600, hasArchive: true },
    ]);
    const ch = channel();
    await Promise.all([
      XtreamArchiveService.load(ch),
      XtreamArchiveService.load(ch),
    ]);
    await XtreamArchiveService.load(ch);
    expect(getArchiveListings).toHaveBeenCalledTimes(1);
  });

  it('drops expired entries of channels not asked about again when caching another', async () => {
    vi.useFakeTimers();
    try {
      getArchiveListings.mockResolvedValue([{ start: START, stop: START + 3600, hasArchive: true }]);
      await XtreamArchiveService.load(channel({ catchupStreamId: '101' }));
      await XtreamArchiveService.load(channel({ catchupStreamId: '102' }));
      expect(archiveCacheSizeForTests()).toBe(2);
      vi.advanceTimersByTime(CONFIG.XTREAM.ARCHIVE_TTL_MS);
      const fresh = channel({ catchupStreamId: '103' });
      await XtreamArchiveService.load(fresh);
      expect(archiveCacheSizeForTests()).toBe(1);
      expect(XtreamArchiveService.getCached(fresh)).not.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps generic M3U catch-up independent of the Xtream endpoint', () => {
    const ch = channel({ catchup: 'default', catchupAccountId: undefined, catchupStreamId: undefined });
    expect(XtreamArchiveService.isAvailable(ch, START * 1000, START * 1000 + 1000)).toBe(true);
  });

  it('offers M3U catch-up types that need no catchup-source', () => {
    const generic = { catchupSource: '', catchupAccountId: undefined, catchupStreamId: undefined };
    const at = START * 1000 + 1000;
    expect(XtreamArchiveService.isAvailable(channel({ ...generic, catchup: 'shift' }), START * 1000, at))
      .toBe(true);
    expect(XtreamArchiveService.isAvailable(channel({ ...generic, catchup: 'append' }), START * 1000, at))
      .toBe(false);
  });

  it('needs a program catch-up id when the channel URL is built from one', () => {
    const generic = { catchupAccountId: undefined, catchupStreamId: undefined };
    const at = START * 1000 + 1000;
    const vod = channel({ ...generic, catchup: 'vod', catchupSource: '' });
    expect(XtreamArchiveService.isAvailable(vod, START * 1000, at)).toBe(false);
    expect(XtreamArchiveService.isAvailable(vod, START * 1000, at, 'p1')).toBe(true);
    const template = channel({ ...generic, catchup: 'default', catchupSource: 'http://host/a/{catchup-id}' });
    expect(XtreamArchiveService.isAvailable(template, START * 1000, at)).toBe(false);
    const shift = channel({ ...generic, catchup: 'shift', catchupSource: '' });
    expect(XtreamArchiveService.isAvailable(shift, START * 1000, at)).toBe(true);
  });

  it('rejects programs older than the advertised retention window', () => {
    const now = START * 1000 + 8 * 86400000;
    expect(XtreamArchiveService.isAvailable(channel(), START * 1000, now)).toBe(false);
  });
});
