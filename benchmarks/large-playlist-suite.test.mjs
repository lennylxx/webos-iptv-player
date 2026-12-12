import { get } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertRefreshCompleted,
  fireRefreshTimers,
  installLargePlaylistSource,
  installRefreshIntervals,
  largePlaylistRefreshRounds,
  readRefreshEvents,
  refreshProgress,
  refreshTimerShimSource,
  runLargePlaylistRefreshBenchmark,
  startLargePlaylistBenchmarkServer,
  summarizeRefreshRounds,
  waitForLargePlaylistChannelCount,
} from './large-playlist-suite.mjs';

const MIB = 1_048_576;
const HOUR = 3_600_000;
const INTERVAL = 6 * HOUR;
const options = { totalEntries: 10, liveEntries: 5, playlistBytes: 4096 };
const runOptions = {
  ...options,
  accountId: 'a1',
  sampleIntervalMs: 1,
  chunkBytes: 1024,
  chunkDelayMs: 0,
  timeoutMs: 1000,
  refreshRounds: 2,
};
const sample = (heapMiB, rssMiB) => ({
  heapUsedBytes: heapMiB * MIB,
  rssBytes: rssMiB === null ? null : rssMiB * MIB,
});
const loadLine = fields => `[Playlist] Playlist load completed event=playlist.load.completed ${fields}`;
const wholeLoad = loadLine('source=network channels=5 all=5 groups=1 epg=0 sources=1 failed=0');
const cacheWritten = '[IdbCache] Playlist cache write completed event=playlist.cache.write.completed channels=5';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('summarizeRefreshRounds', () => {
  it('needs at least two refreshes to measure growth', () => {
    expect(() => summarizeRefreshRounds(options, sample(10, 20), [sample(12, 22)], 12 * MIB, 22 * MIB))
      .toThrow('at least two rounds');
  });

  it('counts growth from the first refresh to the last, not from the load', () => {
    const summary = summarizeRefreshRounds(
      options,
      sample(300, 500),
      [sample(100, 400), sample(150, 450), sample(104, 410)],
      320 * MIB,
      520 * MIB,
    );
    expect(summary.heapGrowthMiB).toBe(4);
    expect(summary.rssGrowthMiB).toBe(10);
    expect(summary.roundHeapMiB).toEqual([100, 150, 104]);
    expect(summary.rounds).toBe(3);
  });

  it('shows a single stale list, which leaves the rounds after it flat, against the load', () => {
    const summary = summarizeRefreshRounds(
      options,
      sample(100, null),
      [sample(130, null), sample(131, null), sample(130, null)],
      131 * MIB,
      null,
    );
    expect(summary.heapGrowthMiB).toBe(0);
    expect(summary.firstRefreshHeapDeltaMiB).toBe(30);
  });

  it('keeps a missing RSS reading null instead of zero', () => {
    const summary = summarizeRefreshRounds(
      options,
      sample(10, null),
      [sample(12, null), sample(13, null)],
      13 * MIB,
      null,
    );
    expect(summary.loadedRssMiB).toBeNull();
    expect(summary.roundRssMiB).toEqual([null, null]);
    expect(summary.rssGrowthMiB).toBeNull();
    expect(summary.peakRssMiB).toBeNull();
  });
});

describe('assertRefreshCompleted', () => {
  it('accepts a whole network refresh', () => {
    expect(() => assertRefreshCompleted(wholeLoad, 5, 1)).not.toThrow();
  });

  it.each([
    ['a cache load', 'source=cache channels=5 all=5 sources=1 failed=0'],
    ['a failed source', 'source=network channels=5 all=5 sources=1 failed=1'],
    ['a short list', 'source=network channels=4 all=4 sources=1 failed=0'],
    ['a count that only starts with the expected one', 'source=network channels=50 all=50 sources=1 failed=0'],
  ])('rejects %s', (_label, fields) => {
    expect(() => assertRefreshCompleted(loadLine(fields), 5, 2))
      .toThrow('Automatic refresh 2 failed');
  });
});

describe('refreshProgress', () => {
  const target = { from: 1, channels: 5, round: 1, intervalMs: INTERVAL };

  it('waits for the refresher to re-arm after the load, not a timer armed before it', () => {
    const events = ['earlier', wholeLoad, cacheWritten];
    expect(refreshProgress({ events, arms: [{ delay: INTERVAL, events: 1 }] }, target))
      .toEqual({ loaded: true, rearmed: false, cached: true });
    // The guide's timer, armed after the load at its own interval, is not the refresher's.
    expect(refreshProgress({ events, arms: [{ delay: 24 * HOUR, events: 2 }] }, target).rearmed)
      .toBe(false);
    expect(refreshProgress({ events, arms: [{ delay: INTERVAL, events: 2 }] }, target).rearmed)
      .toBe(true);
  });

  it('waits for the cache write the load scheduled', () => {
    const arms = [{ delay: INTERVAL, events: 2 }];
    expect(refreshProgress({ events: ['earlier', wholeLoad], arms }, target).cached).toBe(false);
    expect(refreshProgress({ events: ['earlier', cacheWritten, wholeLoad], arms }, target).cached)
      .toBe(false);
  });

  it('fails a cache write that did not land', () => {
    const events = ['earlier', wholeLoad, '[IdbCache] event=playlist.cache.write.failed operation=write'];
    expect(() => refreshProgress({ events, arms: [] }, target))
      .toThrow('The playlist cache write after refresh 1 did not complete');
  });
});

// A page with numbered timers that the test runs by hand.
function shimmedPage() {
  let nextId = 1;
  const timers = new Map();
  const logged = [];
  const window = {
    setTimeout(callback, delay, ...args) {
      const id = nextId++;
      timers.set(id, { callback, delay, args });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };
  const console = {
    log: (...args) => logged.push(['log', ...args]),
    warn: (...args) => logged.push(['warn', ...args]),
    error: (...args) => logged.push(['error', ...args]),
  };
  new Function('window', 'console', refreshTimerShimSource())(window, console);
  vi.stubGlobal('window', window);
  const run = (due) => {
    for (const [id, timer] of [...timers]) {
      if (!due(timer)) continue;
      timers.delete(id);
      timer.callback(...timer.args);
    }
  };
  return {
    window,
    console,
    logged,
    runImmediate: () => run(timer => timer.delay === 0),
    runAll: () => run(() => true),
  };
}

describe('refresh timer shim', () => {
  it('fires only timers of an hour or more due by the given delay, with their arguments', () => {
    const page = shimmedPage();
    const short = vi.fn();
    const playlist = vi.fn();
    const guide = vi.fn();
    page.window.setTimeout(short, HOUR - 1);
    page.window.setTimeout(playlist, INTERVAL - 5, 'a', 'b');
    page.window.setTimeout(guide, 24 * HOUR);
    expect(fireRefreshTimers(INTERVAL)).toBe(1);
    page.runImmediate();
    expect(playlist).toHaveBeenCalledWith('a', 'b');
    expect(short).not.toHaveBeenCalled();
    expect(guide).not.toHaveBeenCalled();
  });

  it('forgets a cleared timer', () => {
    const page = shimmedPage();
    const long = vi.fn();
    page.window.clearTimeout(page.window.setTimeout(long, HOUR));
    expect(fireRefreshTimers(INTERVAL)).toBe(0);
    page.runAll();
    expect(long).not.toHaveBeenCalled();
  });

  it('runs a fired timer once, never again on a later fire or its own due time', () => {
    const page = shimmedPage();
    const long = vi.fn();
    page.window.setTimeout(long, HOUR);
    fireRefreshTimers(INTERVAL);
    page.runAll();
    expect(fireRefreshTimers(INTERVAL)).toBe(0);
    page.runAll();
    expect(long).toHaveBeenCalledTimes(1);
  });

  it('does not fire a long timer again once it ran on its own', () => {
    const page = shimmedPage();
    const long = vi.fn();
    page.window.setTimeout(long, HOUR);
    page.runAll();
    expect(fireRefreshTimers(INTERVAL)).toBe(0);
    page.runAll();
    expect(long).toHaveBeenCalledTimes(1);
  });

  it('records playlist events at every level, and each long timer after the events before it', () => {
    const page = shimmedPage();
    page.console.log('[Playlist]', 'Playlist load completed', 'event=playlist.load.completed', 'failed=0');
    page.console.log('[Playlist]', 'other');
    page.window.setTimeout(() => {}, INTERVAL);
    page.console.warn('[Playlist]', 'event=playlist.load.completed', 'failed=1');
    page.console.error('[IdbCache]', 'event=playlist.cache.write.failed');
    expect(readRefreshEvents()).toEqual({
      events: [
        '[Playlist] Playlist load completed event=playlist.load.completed failed=0',
        '[Playlist] event=playlist.load.completed failed=1',
        '[IdbCache] event=playlist.cache.write.failed',
      ],
      arms: [{ delay: INTERVAL, events: 1 }],
    });
    expect(page.logged.map(([level]) => level)).toEqual(['log', 'log', 'warn', 'error']);
  });
});

// The app's side of a run: each read of the page's events moves a load one
// step on, so the runner has to keep polling until the refresh is done.
function fakeApp(refreshLoad = wholeLoad) {
  const state = { events: [], arms: [] };
  let steps = [];
  const queue = (round) => {
    steps = [
      () => state.events.push(`[IdbCache] event=playlist.cache.write.scheduled round=${String(round)}`),
      () => state.events.push(round ? refreshLoad : wholeLoad),
      () => state.arms.push({ delay: round ? INTERVAL : INTERVAL - 5, events: state.events.length }),
      () => state.events.push(cacheWritten),
    ];
  };
  const samples = [];
  const io = {
    evaluate: async (fn) => {
      if (fn === readRefreshEvents) {
        const step = steps.shift();
        if (step) step();
        return { events: state.events.slice(), arms: state.arms.slice() };
      }
      if (fn === fireRefreshTimers) {
        queue(samples.length);
        return 1;
      }
      if ([installLargePlaylistSource, installRefreshIntervals, waitForLargePlaylistChannelCount].includes(fn)) {
        return undefined;
      }
      throw new Error(`Unexpected page function ${fn.name}`);
    },
    delay: () => new Promise(resolve => setImmediate(resolve)),
    addPreloadScript: vi.fn(async () => async () => {}),
    reload: async () => { queue(0); },
    collectGarbage: async () => {},
    sampleMemory: async () => {
      samples.push({ pending: steps.length });
      return sample(10, null);
    },
    samplePeak: async () => sample(10, null),
  };
  return { io, samples };
}

describe('runLargePlaylistRefreshBenchmark', () => {
  it('samples each round only once the refresher re-armed and the cache write landed', async () => {
    const { io, samples } = fakeApp();
    const result = await runLargePlaylistRefreshBenchmark({ ...runOptions, refreshRounds: 3 }, io);
    expect(result.rounds).toBe(3);
    expect(samples).toEqual([{ pending: 0 }, { pending: 0 }, { pending: 0 }, { pending: 0 }]);
  });

  it('refuses fewer than two rounds before it starts', async () => {
    const { io } = fakeApp();
    await expect(runLargePlaylistRefreshBenchmark({ ...runOptions, refreshRounds: 1 }, io))
      .rejects.toThrow('at least 2');
    expect(io.addPreloadScript).not.toHaveBeenCalled();
  });

  it('reports a failed refresh with the failed shim removal alongside', async () => {
    const { io } = fakeApp(loadLine('source=network channels=5 all=5 sources=1 failed=1'));
    io.addPreloadScript = async () => async () => { throw new Error('the TV did not answer'); };
    await expect(runLargePlaylistRefreshBenchmark(runOptions, io)).rejects.toThrow(
      /Automatic refresh 1 failed: .*failed=1 \(removing the timer shim also failed: the TV did not answer\)/,
    );
  });
});

describe('largePlaylistRefreshRounds', () => {
  it('rejects a single round from the environment', () => {
    vi.stubEnv('BENCHMARK_LARGE_PLAYLIST_REFRESH_ROUNDS', '1');
    expect(() => largePlaylistRefreshRounds()).toThrow('at least 2');
    vi.stubEnv('BENCHMARK_LARGE_PLAYLIST_REFRESH_ROUNDS', '3');
    expect(largePlaylistRefreshRounds()).toBe(3);
  });
});

describe('startLargePlaylistBenchmarkServer', () => {
  it('closes at once with a paced playlist response still streaming', async () => {
    const server = await startLargePlaylistBenchmarkServer({
      totalEntries: 1000,
      liveEntries: 10,
      playlistBytes: 1000 * 400,
      chunkBytes: 1024,
      chunkDelayMs: 60_000,
    });
    const request = get(`${server.origin}/get.php`);
    request.on('error', () => {});
    await new Promise((resolve) => {
      request.on('response', response => response.once('data', resolve));
    });
    const started = Date.now();
    const outcome = await Promise.race([
      server.close().then(() => 'closed'),
      new Promise(resolve => setTimeout(resolve, 2000, 'pending')),
    ]);
    request.destroy();
    expect(outcome).toBe('closed');
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
