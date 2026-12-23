import { expect, it, vi } from 'vitest';
import { coreOptions, measureAfterLeave, measureCustomGroupOrder, runCore, runLargeLoads } from './core.ts';
import { installGuideTimelineFixture, restoreGuideTimelineFixture, runGuideTimelineBenchmark, waitForTimelineGuide } from './guide.ts';
import { runBenchmarkSuites } from './navigation.ts';
import { clearParentalConfig, openParentalControls, runParentalBenchmark } from './parental.ts';
import { installMixedScriptSearchFixture, installM3USearchFixture, runGroupBenchmark, runSettledSearchBenchmark } from './search.ts';
import { installColdLoadFixture, waitForStartupSettled } from './startup.ts';

type Environment = Parameters<typeof runCore>[0];
const options = { ...coreOptions, scale: 4 };
const unexpected = async (): Promise<never> => { throw new Error('Unexpected phase'); };

type Probe = (fn: unknown, arg?: unknown) => unknown;
function pageCall(probe: Probe): Environment['call'] {
  return async (fn, arg) => probe(fn, arg) as never;
}

function environment(probe: Probe): Environment {
  return {
    call: pageCall(probe),
    evaluate: async fn => probe(fn) as never,
    heap: async () => ({ usedSize: 0, totalSize: 0, embedderHeapUsedSize: 0, backingStorageSize: 0 }),
    collect: async () => ({}),
    rendererMemory: () => ({ rssMiB: 20, highWaterMiB: null }),
    installParser: async () => {},
    reload: unexpected, pipeline: unexpected, click: unexpected, largePlaylist: unexpected,
    filteredPlaylist: unexpected, refresh: unexpected, reinstall: unexpected, afterLeave: unexpected,
    preload: unexpected, launch: unexpected,
  };
}

it('runs Timeline without the navigation suite and restores the temporary guide', async () => {
  const io = environment(fn => {
    if (fn === runBenchmarkSuites) throw new Error('Unexpected navigation');
    if (fn === installGuideTimelineFixture) return { original: 'guide1', programmes: 40 };
    if (fn === runGuideTimelineBenchmark) {
      return { channels: 4, openedOn: 'Channel 0', shownRows: 4, rendered: 4, cells: 8, nodes: 20 };
    }
    return undefined;
  });
  io.reload = async () => {};
  const result = await runCore(io, { ...options, partial: ['timeline'] });
  expect(result).toMatchObject({ epg: { timeline: { programmesInGuide: 40 } } });
});

it('runs only the requested large playlist load', async () => {
  const result = await runLargeLoads({
    largePlaylist: unexpected, filteredPlaylist: async () => ({ channels: 3 }), refresh: unexpected,
  }, false, ['filtered']);
  expect(result.largePlaylistFiltered).toEqual({ channels: 3 });
});

it('stops the group startup clock before sampling navigation', async () => {
  let now = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const io = environment(fn => {
    if (fn === measureCustomGroupOrder) {
      now += 400;
      return { customOrderColdMs: 3, customOrderWarmMs: 1, customOrderChangedMs: 2 };
    }
    if (fn !== runGroupBenchmark) return;
    now += 900;
    return {
      channelList: { rendered: 1, totalSize: '476px' },
      sidebar: { rendered: 1, totalSize: '448px' },
      epg: { rendered: 1, totalSize: '264px' },
    };
  });
  io.reload = async () => { now += 25; };
  try {
    const report = await runCore(io, { ...options, partial: ['groups'] });
    expect(report).toMatchObject({ groups: {
      startupMs: 25, totalMs: 925, customOrderColdMs: 3, customOrderWarmMs: 1, customOrderChangedMs: 2,
    } });
  } finally {
    clock.mockRestore();
  }
});

it('clears the throwaway PIN even when opening the manager fails on TV', async () => {
  const steps: string[] = [];
  const io = environment(fn => {
    if (fn === openParentalControls) throw new Error('PIN setup failed');
    if (fn === clearParentalConfig) steps.push('clear');
  });
  io.reload = async () => { steps.push('reload'); };
  await expect(runCore(io, { ...options, partial: ['parental'] })).rejects.toThrow('PIN setup failed');
  expect(steps).toEqual(['reload', 'clear', 'reload']);
});

it('disables parental controls before replacing the guide, then restores the original guide', async () => {
  const steps: string[] = [];
  const original = { id: 'guide1' };
  const io = environment((fn, arg) => {
    if (fn === runBenchmarkSuites) return { epg: {} };
    if (fn === openParentalControls) steps.push('pin');
    if (fn === clearParentalConfig) steps.push('disabled');
    if (fn === waitForTimelineGuide) steps.push('guide visible');
    if (fn === runParentalBenchmark) {
      steps.push('parental');
      const rendered = { groups: 1, items: 1, groupExtent: 256, itemExtent: 256 };
      return { live: { rendered }, vod: { rendered } };
    }
    if (fn === installGuideTimelineFixture) {
      steps.push('install');
      return { original, programmes: 40 };
    }
    if (fn === waitForStartupSettled) steps.push('settle');
    if (fn === runGuideTimelineBenchmark) {
      steps.push('timeline');
      return { channels: 4, openedOn: 'Channel 0', shownRows: 4, rendered: 4, cells: 8, nodes: 20 };
    }
    if (fn === restoreGuideTimelineFixture) {
      expect(arg).toBe(original);
      steps.push('restore');
    }
    return undefined;
  });
  io.reload = async () => { steps.push('reload'); };
  const report = await runCore(io, { ...options, partial: ['core', 'parental'] });
  expect(report).toMatchObject({ epg: { timeline: { programmesInGuide: 40 } } });
  expect(steps).toEqual(['settle', 'reload', 'pin', 'parental', 'disabled', 'reload', 'install', 'reload',
    'guide visible', 'settle', 'timeline', 'restore']);
});

it('restores the guide if Timeline fails before the first sample', async () => {
  const restore = vi.fn<(value: unknown) => void>();
  const io = environment((fn, arg) => {
    if (fn === runBenchmarkSuites) return { epg: {} };
    if (fn === installGuideTimelineFixture) return { original: 'guide1' };
    if (fn === waitForTimelineGuide) throw new Error('Guide timeout');
    if (fn === restoreGuideTimelineFixture) restore(arg);
    return undefined;
  });
  io.reload = async () => {};
  await expect(runCore(io, { ...options, partial: ['core'] })).rejects.toThrow('Guide timeout');
  expect(restore).toHaveBeenCalledWith('guide1');
});

it('keeps interception outside the cold timing and reinstalls separately before each memory and search phase', async () => {
  const steps: string[] = [];
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const io = environment(fn => {
    if (fn === installColdLoadFixture) steps.push('cold');
    if (fn === installMixedScriptSearchFixture) {
      steps.push('mixed');
      return { channels: 4, programmes: 3, guideTitle: 'guide1', expected: { shorka: [1], football: [2] } };
    }
    if (fn === installM3USearchFixture) steps.push('m3u');
    if (fn === runSettledSearchBenchmark) {
      steps.push('sample');
      return { programmes: 3, shorka: { channels: [1] }, football: { channels: [2] } };
    }
    if (fn === waitForStartupSettled) steps.push('settle');
    return undefined;
  });
  io.withColdPlaylist = async measure => {
    now += 100;
    const result = await measure();
    now += 100;
    return result;
  };
  io.reload = async () => { now += 12; };
  io.evaluate = async () => ({ channels: 4, rendered: 4 }) as never;
  io.reinstall = async extra => {
    steps.push('install');
    const fixture = await extra?.();
    steps.push('accounting');
    return { url: '/', fixture };
  };
  io.afterLeave = async () => { steps.push('after leave'); };
  io.preload = async () => {
    steps.push('probe');
    return async () => { steps.push('remove'); };
  };
  io.launch = async (_, first) => { steps.push(first ? 'first' : 'second'); };
  try {
    const report = await runCore(io, { ...options, partial: ['coldLoad', 'afterLeave', 'settledSearch'] });
    expect(report).toMatchObject({ coldLoad: { readyMs: 12 } });
    expect(steps).toEqual(['settle', 'cold', 'install', 'accounting', 'after leave',
      'install', 'mixed', 'accounting', 'probe', 'first', 'settle', 'sample',
      'm3u', 'second', 'settle', 'sample', 'remove']);
  } finally {
    clock.mockRestore();
  }
});

it('preserves the settled search error when removing the probe also fails', async () => {
  const io = environment(fn => fn === installMixedScriptSearchFixture
    ? { channels: 4, programmes: 3, guideTitle: 'guide1', expected: { shorka: [1], football: [2] } }
    : undefined);
  io.reinstall = async extra => ({ url: '/', fixture: await extra?.() });
  io.preload = async () => async () => { throw new Error('Cleanup failed'); };
  io.launch = async () => { throw new Error('Launch failed'); };
  await expect(runCore(io, { ...options, partial: ['settledSearch'] })).rejects.toThrow(
    'Launch failed (removing the worker probe also failed: Cleanup failed)',
  );
});

it('stops observing workers when the after-leave page cannot load', async () => {
  const stop = vi.fn(async () => {});
  await expect(measureAfterLeave({ scenarios: ['search'] }, {
    workers: { count: () => 0, sampleHeap: unexpected, stop },
    installParser: unexpected,
    evaluate: unexpected, addPreloadScript: unexpected, collectGarbage: unexpected, pageHeapBytes: unexpected,
    reload: async () => { throw new Error('Load failed'); },
  })).rejects.toThrow('Load failed');
  expect(stop).toHaveBeenCalledOnce();
});
