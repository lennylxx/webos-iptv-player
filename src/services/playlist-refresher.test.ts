import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaylistRefresher, type PlaylistRefreshHost } from './playlist-refresher';

const { refresh } = vi.hoisted(() => ({
  refresh: vi.fn<(url: undefined, opts: { signal: AbortSignal }) => Promise<void>>(),
}));

vi.mock('./storage-service', () => ({
  StorageService: {
    getPlaylistRefreshIntervalMs: () => 60_000,
    getPlaylists: () => [{ id: 'p1' }],
  },
}));
vi.mock('../utils/playlist', () => ({ isSourceEnabled: () => true }));
vi.mock('./playlist-service', () => ({
  PlaylistService: { refresh, getNextRefreshDelayMs: () => 0 },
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

describe('PlaylistRefresher.yieldTo', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    refresh.mockReset();
  });

  it('holds a timed playlist download during playback startup', async () => {
    let busy = true;
    const host: PlaylistRefreshHost = {
      loadGeneration: () => 0, loading: () => false, sourceIds: () => 'a',
      backgroundDelay: () => busy ? 500 : 0, apply: async () => true,
    };
    const refresher = new PlaylistRefresher(host);
    refresher.schedule(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(refresh).not.toHaveBeenCalled();
    busy = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(refresh).toHaveBeenCalledTimes(1);
    refresher.stop();
  });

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
