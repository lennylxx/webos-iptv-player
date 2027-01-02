import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaylistRefresher, type PlaylistRefreshHost } from './playlist-refresher';

const { refresh, times } = vi.hoisted(() => ({
  refresh: vi.fn<(url: undefined, opts: { signal: AbortSignal }) => Promise<void>>(),
  times: { interval: 60_000, due: 0 },
}));

vi.mock('./storage-service', () => ({
  StorageService: {
    getPlaylistRefreshIntervalMs: () => times.interval,
    getPlaylists: () => [{ id: 'p1' }],
  },
}));
vi.mock('../utils/playlist', () => ({ isSourceEnabled: () => true }));
vi.mock('./playlist-service', () => ({
  PlaylistService: { refresh, getNextRefreshDelayMs: () => times.due },
}));

function startRefresh(sources: string): {
  refresher: PlaylistRefresher; signal: () => AbortSignal; finish: () => void;
} {
  let signal: AbortSignal | null = null;
  let finish = (): void => {};
  refresh.mockImplementation((_url, opts) => {
    signal = opts.signal;
    return new Promise<void>(resolve => { finish = resolve; });
  });
  const host: PlaylistRefreshHost = {
    loadGeneration: () => 0,
    loading: () => false,
    sourceIds: () => sources,
    apply: vi.fn<PlaylistRefreshHost['apply']>(async () => true),
  };
  const refresher = new PlaylistRefresher(host);
  refresher.schedule(true);
  vi.runOnlyPendingTimers();
  return { refresher, signal: () => signal!, finish: () => finish() };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  refresh.mockReset();
});

describe('PlaylistRefresher.schedule', () => {
  const HOUR = 60 * 60_000;

  afterEach(() => {
    times.interval = 60_000;
    times.due = 0;
  });

  it.each([
    ['half an hour when no source answered and the list is still due', 0, HOUR / 2],
    ['until the list is next due when it was refreshed', 6 * HOUR - 1000, 6 * HOUR - 1000],
  ])('waits %s', async (_when, due, wait) => {
    times.interval = 6 * HOUR;
    const run = startRefresh('a');
    times.due = due;
    run.finish();
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe('PlaylistRefresher.yieldTo', () => {

  it('stops a running refresh of other sources and leaves nothing to wait for', () => {
    const run = startRefresh('a');
    expect(run.refresher.yieldTo('b')).toBeNull();
    expect(run.signal().aborted).toBe(true);
  });

  it('gives a load of the same sources the running list to wait out', async () => {
    const run = startRefresh('a');
    const list = run.refresher.yieldTo('a');
    expect(list).toBeInstanceOf(Promise);
    expect(run.signal().aborted).toBe(false);
    run.finish();
    await expect(list).resolves.toBeUndefined();
  });

  it('has nothing to wait for once no refresh runs', () => {
    expect(new PlaylistRefresher({
      loadGeneration: () => 0,
      loading: () => false,
      sourceIds: () => 'a',
      apply: async () => true,
    }).yieldTo('a')).toBeNull();
  });
});
