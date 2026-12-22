import { get } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertRefreshCompleted, type LargePlaylistRefreshIo, type RefreshEvents, largePlaylistRefreshRounds, refreshProgress, runLargePlaylistRefreshBenchmark, summarizeRefreshRounds } from './playlist-refresh.ts';
import { fireRefreshTimers, installRefreshIntervals, readRefreshEvents, refreshTimerShimSource, waitForRefreshIdle } from '../probes/playlist-refresh.ts';
import { installLargePlaylistSource, waitForLargePlaylistChannelCount } from '../probes/large-playlist.ts';
import { startLargePlaylistBenchmarkServer } from '../fixtures/large-playlist.ts';
import { chromiumRendererMetrics, tvPlaylistMemory } from '../driver/large-playlist.ts';
import { runLargePlaylistBenchmark, type LargePlaylistIo } from './large-playlist.ts';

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
const sample = (heapMiB: number, rssMiB: number | null) => ({
  heapUsedBytes: heapMiB * MIB,
  rssBytes: rssMiB === null ? null : rssMiB * MIB,
});
const loadLine = (fields: string) => `[Playlist] Playlist load completed event=playlist.load.completed ${fields}`;
const wholeLoad = loadLine('source=network channels=5 all=5 groups=1 epg=0 sources=1 failed=0');
const cacheWritten = '[IdbCache] Playlist cache write completed event=playlist.cache.write.completed channels=5';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('runLargePlaylistBenchmark', () => {
  function page(channels: number) {
    const setItem = vi.fn<(key: string, value: string) => void>();
    vi.stubGlobal('localStorage', { setItem, removeItem: () => {} });
    let count = 0;
    vi.stubGlobal('document', {
      querySelector: (selector: string) => selector === '.channel-list-spacer'
        ? { style: { height: `${String(count * 88)}px` } } : null,
    });
    const waits: unknown[] = [];
    const evaluate: LargePlaylistIo<unknown, unknown>['evaluate'] = async (fn, arg) => {
      if (Object.is(fn, waitForLargePlaylistChannelCount)) waits.push(arg);
      return fn(arg!);
    };
    const io = {
      evaluate,
      reload: async (phase: 'control' | 'playlist') => { count = phase === 'control' ? 1 : channels; },
      collectGarbage: vi.fn(async () => {}),
      delay: async (ms: number) => {
        if (ms === runOptions.sampleIntervalMs) await new Promise<void>(resolve => setImmediate(resolve));
      },
    };
    return { io, waits, setItem };
  }

  it('loads the control and filtered sources, then drains in-flight desktop samples before reporting', async () => {
    const { io, waits, setItem } = page(2);
    const liveCategories = { mode: 'include' as const, ids: ['0', '1'] };
    const result = await runLargePlaylistBenchmark({ ...runOptions, liveCategories, expectedChannels: 2 }, {
      ...io,
      sampleMemory: async phase => {
        const [heap, rss, rendererCount] = phase === 'baseline' ? [10, 20, 1]
          : phase === 'retained' ? [30, 40, 3] : [15, 22, 2];
        return { heapUsedBytes: heap * MIB, rssBytes: rss * MIB, rendererCount };
      },
      rendererMetrics: chromiumRendererMetrics,
    });
    expect(waits).toEqual([{ expected: 1, timeoutMs: 1000 }, { expected: 2, timeoutMs: 1000 }]);
    expect(JSON.parse(setItem.mock.calls[0][1])).toMatchObject([{ source: 'url' }]);
    expect(JSON.parse(setItem.mock.calls[1][1])).toMatchObject([{ source: 'xtream', xtream: { liveCategories } }]);
    expect(io.collectGarbage).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      keptCategories: 2, channels: 2, samples: 3, baselineRendererProcesses: 1, peakRendererProcesses: 3,
      baselineHeapMiB: 10, peakHeapMiB: 30, retainedHeapMiB: 15, retainedHeapDeltaMiB: 5,
      baselineRssMiB: 20, peakRssMiB: 40, peakRssDeltaMiB: 20, retainedRssMiB: 22, retainedRssDeltaMiB: 2,
    });
  });

  it('uses the independent TV peak but the two direct RSS reads for retained growth', async () => {
    const { io } = page(5);
    const readRendererMemory = vi.fn<() => { rssMiB: number; highWaterMiB: number }>()
      .mockReturnValueOnce({ rssMiB: 20, highWaterMiB: 50 })
      .mockReturnValueOnce({ rssMiB: 24.2, highWaterMiB: 51 });
    const stop = vi.fn(async () => ({
      startRssMiB: 21, peakRssMiB: 38, peakRssDeltaMiB: 17, rendererHighWaterMiB: 50,
    }));
    const result = await runLargePlaylistBenchmark(runOptions, {
      ...io,
      ...tvPlaylistMemory({
        heapUsedBytes: async () => 12 * MIB,
        readRendererMemory,
        startProcessSampling: async () => stop,
      }),
    });
    expect(stop).toHaveBeenCalledOnce();
    expect(readRendererMemory).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      baselineRssMiB: 21, peakRssMiB: 38, peakRssDeltaMiB: 17, retainedRssMiB: 24.2,
      retainedRssDeltaMiB: 4.2, rendererHighWaterMiB: 50, baselineRendererProcesses: 1, peakRendererProcesses: 1,
    });
  });

  it('falls back to the TV high-water mark without inventing missing RSS deltas', async () => {
    const { io } = page(5);
    const result = await runLargePlaylistBenchmark(runOptions, {
      ...io,
      ...tvPlaylistMemory({
        heapUsedBytes: async () => MIB,
        readRendererMemory: () => ({ rssMiB: null, highWaterMiB: 30 }),
        startProcessSampling: async () => async () => null,
      }),
    });
    expect(result).toMatchObject({
      baselineRssMiB: null, peakRssMiB: 30, peakRssDeltaMiB: null, retainedRssMiB: null,
      retainedRssDeltaMiB: null, rendererHighWaterMiB: 30,
    });
  });

  it('drains the heap sampler and stops process sampling on a failed reload', async () => {
    const { io } = page(5);
    const events: string[] = [];
    await expect(runLargePlaylistBenchmark(runOptions, {
      ...io,
      reload: async phase => {
        if (phase === 'playlist') throw new Error('reload timed out');
        await io.reload(phase);
      },
      ...tvPlaylistMemory({
        heapUsedBytes: async () => { events.push('heap'); return MIB; },
        readRendererMemory: () => ({ rssMiB: null, highWaterMiB: null }),
        startProcessSampling: async () => async () => { events.push('stop'); return null; },
      }),
    })).rejects.toThrow('reload timed out');
    expect(events).toEqual(['heap', 'heap', 'stop']);
  });

  it('does not leave heap polling running when the process sampler cannot start', async () => {
    const { io } = page(5);
    const heapUsedBytes = vi.fn(async () => MIB);
    await expect(runLargePlaylistBenchmark(runOptions, {
      ...io,
      ...tvPlaylistMemory({
        heapUsedBytes,
        readRendererMemory: () => ({ rssMiB: null, highWaterMiB: null }),
        startProcessSampling: async () => { throw new Error('sampler unavailable'); },
      }),
    })).rejects.toThrow('sampler unavailable');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(heapUsedBytes).toHaveBeenCalledTimes(2);
  });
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
  type Timer = { callback: (...args: unknown[]) => void; delay: number; args: unknown[] };
  const timers = new Map<number, Timer>();
  const logged: unknown[][] = [];
  const window = {
    setTimeout(callback: Timer['callback'], delay: number, ...args: unknown[]) {
      const id = nextId++;
      timers.set(id, { callback, delay, args });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
  };
  const console = {
    log: (...args: unknown[]) => logged.push(['log', ...args]),
    warn: (...args: unknown[]) => logged.push(['warn', ...args]),
    error: (...args: unknown[]) => logged.push(['error', ...args]),
  };
  new Function('window', 'console', refreshTimerShimSource())(window, console);
  vi.stubGlobal('window', window);
  const run = (due: (timer: Timer) => boolean) => {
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
    playlist: {
      timer: null as number | null,
      host: { loading: () => false },
      queue: vi.fn<() => void>(),
      arm(delay: number) {
        this.timer = window.setTimeout(() => {
          this.timer = null;
          if (this.host.loading()) return;
          void this.queue();
        }, delay);
        return this.timer;
      },
    },
    runImmediate: () => run(timer => timer.delay === 0),
    runAll: () => run(() => true),
  };
}

describe('refresh timer shim', () => {
  it('fires only the playlist refresher, not other timers due at the same time', () => {
    const page = shimmedPage();
    const short = vi.fn<() => void>();
    const playlist = vi.fn<(...args: unknown[]) => void>();
    const guide = vi.fn<() => void>();
    page.window.setTimeout(short, HOUR - 1);
    page.window.setTimeout(playlist, INTERVAL - 5, 'a', 'b');
    page.playlist.arm(INTERVAL - 5);
    page.window.setTimeout(guide, 24 * HOUR);
    expect(fireRefreshTimers(INTERVAL)).toBe(1);
    page.runImmediate();
    expect(page.playlist.queue).toHaveBeenCalledOnce();
    expect(playlist).not.toHaveBeenCalled();
    expect(short).not.toHaveBeenCalled();
    expect(guide).not.toHaveBeenCalled();
    page.runAll();
    expect(playlist).toHaveBeenCalledWith('a', 'b');
  });

  it('forgets a cleared timer', () => {
    const page = shimmedPage();
    page.window.clearTimeout(page.playlist.arm(INTERVAL));
    expect(fireRefreshTimers(INTERVAL)).toBe(0);
    page.runAll();
    expect(page.playlist.queue).not.toHaveBeenCalled();
  });

  it('runs a fired timer once, never again on a later fire or its own due time', () => {
    const page = shimmedPage();
    page.playlist.arm(INTERVAL);
    fireRefreshTimers(INTERVAL);
    page.runAll();
    expect(fireRefreshTimers(INTERVAL)).toBe(0);
    page.runAll();
    expect(page.playlist.queue).toHaveBeenCalledTimes(1);
  });

  it('does not fire a long timer again once it ran on its own', () => {
    const page = shimmedPage();
    page.playlist.arm(INTERVAL);
    page.runAll();
    expect(fireRefreshTimers(INTERVAL)).toBe(0);
    page.runAll();
    expect(page.playlist.queue).toHaveBeenCalledTimes(1);
  });

  it('records playlist events at every level, and the refresh timer after the events before it', () => {
    const page = shimmedPage();
    page.console.log('[Playlist]', 'Playlist load completed', 'event=playlist.load.completed', 'failed=0');
    page.console.log('[Playlist]', 'other');
    page.playlist.arm(INTERVAL);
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

  it.each([0, 2])('waits through prewarm and persistence until the real idle exit (built=%s)', async built => {
    const page = shimmedPage();
    const log = page.console.log;
    log('[CacheStorage]', 'event=playlist.cache.write.completed');
    log('[AppWorker]', 'event=worker.lifecycle.created', 'generation=1');
    const done = vi.fn<() => void>();
    const wait = waitForRefreshIdle({ from: 0, timeoutMs: 3000 }).then(done);
    log('[SearchIndex]', 'event=search.index.prewarm.skipped', 'reason=missing', 'source=catalog-cache');
    log('[SearchIndex]', 'event=search.index.prewarm.completed', 'reason=playlist', `built=${String(built)}`, 'skipped=1');
    if (built) log('[SearchIndex]', 'event=search.index.persist.completed', 'count=2');
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    log('[AppWorker]', 'event=worker.lifecycle.terminated', 'reason=idle', 'generation=1');
    await wait;
    expect(done).toHaveBeenCalledOnce();
  });

  it.each([
    [0, 'playlist', 1, 1], [0, 'startup', 2, 1], [0, 'playlist', 2, 2], [1, 'playlist', 2, 1],
  ] as const)('keeps the full wait for partial, unrelated or stale signals (%s %s %s %s)', async (from, reason, count, generation) => {
    const page = shimmedPage();
    const log = page.console.log;
    log('[CacheStorage]', 'event=playlist.cache.write.completed');
    log('[AppWorker]', 'event=worker.lifecycle.created', 'generation=1');
    log('[SearchIndex]', 'event=search.index.prewarm.completed', `reason=${reason}`, 'built=2', 'skipped=0');
    log('[SearchIndex]', 'event=search.index.persist.completed', `count=${String(count)}`);
    log('[AppWorker]', 'event=worker.lifecycle.terminated', 'reason=idle', `generation=${String(generation)}`);
    const done = vi.fn<() => void>();
    const wait = waitForRefreshIdle({ from, timeoutMs: 3000 }).then(done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    page.runAll();
    await wait;
  });
});

// The app's side of a run: each read of the page's events moves a load one
// step on, so the runner has to keep polling until the refresh is done.
function fakeApp(refreshLoad = wholeLoad) {
  const state: RefreshEvents = { events: [], arms: [] };
  let steps: (() => void)[] = [];
  const queue = (round: number) => {
    steps = [
      () => state.events.push(`[IdbCache] event=playlist.cache.write.scheduled round=${String(round)}`),
      () => state.events.push(round ? refreshLoad : wholeLoad),
      () => state.arms.push({ delay: round ? INTERVAL : INTERVAL - 5, events: state.events.length }),
      () => state.events.push(cacheWritten),
    ];
  };
  const samples: { pending: number }[] = [];
  const io: LargePlaylistRefreshIo = {
    evaluate: (async (fn: (...args: never[]) => unknown) => {
      if (fn === readRefreshEvents) {
        const step = steps.shift();
        if (step) step();
        return { events: state.events.slice(), arms: state.arms.slice() };
      }
      if (fn === fireRefreshTimers) {
        queue(samples.length);
        return 1;
      }
      if (fn === installLargePlaylistSource || fn === installRefreshIntervals || fn === waitForLargePlaylistChannelCount || fn === waitForRefreshIdle) {
        return undefined;
      }
      throw new Error(`Unexpected page function ${fn.name}`);
    }) as LargePlaylistRefreshIo['evaluate'],
    delay: () => new Promise<void>(resolve => setImmediate(resolve)),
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
