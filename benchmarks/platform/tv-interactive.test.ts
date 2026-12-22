import { afterEach, expect, it, vi } from 'vitest';
import { generateInteractiveFixture, interactiveWorkload, type InteractiveServer } from '../fixtures/interactive.ts';
import { readInteractiveProbe, readInteractiveProbeStatus, type InteractiveProbeRaw } from '../probes/interactive.ts';
import { runInteractive } from '../suites/interactive.ts';
import type { TvProfileIo } from './tv-environment.ts';
import type { TvClient } from './tv-runner.ts';
import { tvInteractivePage } from './tv-interactive.ts';

vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));
vi.mock('../driver/app-teardown.ts', async original => ({
  ...await original<typeof import('../driver/app-teardown.ts')>(),
  navigateWithoutCache: async () => {},
  stopAppPage: async () => ({ identifier: 'parked' }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const fixture = { liveEntries: 2, movies: 3, series: 2, categories: 1, m3uChannels: 2, epgProgrammes: 2 };

function raw(phase: InteractiveProbeRaw['phase']): InteractiveProbeRaw {
  return {
    done: true, phase, seeded: phase === 'seed', seedCoverage: 'same', error: null, flow: 'm3uWarm', keyLatencies: [20],
    marks: { liveVisible: 5, liveInteractive: 10, liveInteractiveKeyAt: 6, appVisible: 2, appInteractive: 5,
      appInteractiveKeyAt: 3, keysStart: 20, keysEnd: 50, settled: 1 },
    events: {}, gaps: [], longTasks: [], longTaskSupported: true, workerTasks: [['parse', 1, 3, 1]],
    hits: null, channels: 2, programmes: 2, dropped: 0, idb: { reads: 10, commits: 5 },
  };
}

function simulatedTv(fail = false, dirty = false) {
  let phase: InteractiveProbeRaw['phase'] = 'seed';
  const calls: string[] = [];
  let write: (() => void) | undefined;
  const client = {
    on(event: string, listener: () => void) {
      if (event === 'Storage.indexedDBContentUpdated') write = listener;
      return () => { if (write === listener) write = undefined; };
    },
    async call(method: string, params: { source?: string; identifier?: string; expression?: string }) {
      if (method === 'Runtime.evaluate') return {
        result: { value: params.expression?.includes('Object.entries') ? { origin: 'file://', local: [], session: [] } : true },
      };
      if (method === 'Storage.trackIndexedDBForOrigin' || method === 'Storage.untrackIndexedDBForOrigin') return {};
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        const source = params.source!;
        expect(source).toContain('iptv_playlists');
        expect(source).toContain('"fsyncMs":0');
        phase = source.includes('"phase":"seed"') ? 'seed' : 'measure';
        if (dirty && phase === 'measure') write?.();
        calls.push(`${phase}:${source.includes('"appOnly":true') ? 'app' : 'full'}`);
        return { identifier: phase };
      }
      if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
        calls.push(`remove:${params.identifier}`);
      } else if (method === 'Runtime.getHeapUsage') return { usedSize: 1048576 };
      else if (method !== 'HeapProfiler.collectGarbage') throw new Error(method);
      return {};
    },
  } as unknown as TvClient;
  const io = {
    async prepare(options: Parameters<TvProfileIo['prepare']>[0]) {
      calls.push(options.keepBackup ? 'reset' : 'backup');
    },
    async evaluate(_client: TvClient, fn: unknown, value?: { url: string }) {
      if (fn === readInteractiveProbeStatus) return { done: true, pending: [] };
      if (fn === readInteractiveProbe) return raw(fail ? 'seed' : phase);
      if (value) calls.push(new URL(value.url).pathname);
      return 'test-browser';
    },
    async observeTvWorkers() {
      return {
        sampleMemory: async () => ({ usedSize: 1048576 }),
        stop: async () => { calls.push('stop'); return []; },
      };
    },
  } as unknown as TvProfileIo;
  const server: InteractiveServer = {
    origin: 'http://host', fixture: generateInteractiveFixture('http://host', fixture).summary,
    stats: { requests: 0, bytes: 0, byRoute: {}, timeline: {} },
    setNetwork: network => calls.push(`rtt:${network.rttMs}`), changeGuideTitle() {}, async close() {},
  };
  return { calls, server, page: tvInteractivePage(client, io, 'file:///index.html?benchmark-profile') };
}

it('shares the seed across two separate warm launches when storage did not change', async () => {
  const { calls, page, server } = simulatedTv();
  const result = await page.measure(server, 'm3uWarm', '50mbps-rtt50', 'test', 'appOnly');
  expect(result).toHaveProperty('full.raw.heap.totalRetainedMiB', 2);
  expect(result.raw.marks.appInteractive).toBe(5);
  expect(calls).toEqual(['backup', '/list.m3u', 'rtt:0', 'seed:full', 'remove:seed', 'remove:parked',
    'rtt:50', 'measure:app', 'remove:measure', 'stop', 'remove:parked',
    'rtt:50', 'measure:full', 'remove:measure', 'stop']);
});

it('seeds again after a write, without replacing the device backup', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const { calls, page } = simulatedTv(false, true);
  await runInteractive({
    ...interactiveWorkload(), fixture, flows: ['m3uWarm'], rounds: 1, name: 'native', native: true,
    device: { cpuRate: 1, idbCommitMs: 0, idbReadMs: 0, fsyncMs: 0 }, workerThrottle: false,
  }, page.measure);
  expect(calls.filter(s => /^(backup|reset|seed:|measure:)/.test(s))).toEqual([
    'backup', 'seed:full', 'measure:app', 'reset', 'seed:full', 'measure:full',
  ]);
});

it('adds the other link only for warm flows that need account metadata', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const { page } = simulatedTv();
  const result = await runInteractive({
    ...interactiveWorkload(), fixture, flows: ['m3uWarm'], rounds: 1, name: 'native', native: true,
    device: { cpuRate: 1, idbCommitMs: 0, idbReadMs: 0, fsyncMs: 0 }, workerThrottle: false,
  }, async (...args) => {
    const sample = await page.measure(...args);
    args[0].stats.byRoute.account = 1;
    return sample;
  });
  expect(result.config.networkedWarmFlows).toEqual(['m3uWarm']);
  expect(result.suite['50mbps'].m3uWarm).toBeDefined();
});

it.each(['unthrottled', '50mbps'])('rejects a cold download on the %s warm link', async link => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const { page } = simulatedTv();
  await expect(runInteractive({
    ...interactiveWorkload(), fixture, flows: ['m3uWarm'], name: 'native', native: true,
    device: { cpuRate: 1, idbCommitMs: 0, idbReadMs: 0, fsyncMs: 0 }, workerThrottle: false,
  }, async (...args) => {
    const result = await page.measure(...args);
    args[0].stats.byRoute[args[2] === link ? '/list.m3u' : 'account'] = 1;
    return result;
  })).rejects.toThrow('fetched provider data');
});

it.each([undefined, 'other'])('rejects an unverifiable or changed second seed: %s', async seedCoverage => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const { page } = simulatedTv(false, true);
  await expect(runInteractive({
    ...interactiveWorkload(), fixture, flows: ['m3uWarm'], name: 'native', native: true,
    device: { cpuRate: 1, idbCommitMs: 0, idbReadMs: 0, fsyncMs: 0 }, workerThrottle: false,
  }, async (...args) => {
    const result = await page.measure(...args);
    return args[4] ? { ...result, seedCoverage } : result;
  })).rejects.toThrow('Cannot verify equivalent warm caches');
});

it('rejects a stale warm navigation and detaches worker observation on failure', async () => {
  const { calls, page, server } = simulatedTv(true);
  await expect(page.measure(server, 'm3uWarm', 'unthrottled', 'test')).rejects.toThrow(/reload/);
  expect(calls.slice(-2)).toEqual(['remove:measure', 'stop']);
});

it('stops stable default warm samples at three but takes five on a timing spike', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  for (const spike of [false, true]) {
    const { calls, page } = simulatedTv();
    let launches = 0;
    const result = await runInteractive({
      ...interactiveWorkload(), fixture, flows: ['m3uWarm'], native: true, name: 'native', workerThrottle: false,
      device: { cpuRate: 1, idbCommitMs: 0, idbReadMs: 0, fsyncMs: 0 },
    }, async (...args) => {
      const result = await page.measure(...args);
      if (++launches === 2 && spike && 'full' in result) result.full.raw.marks.liveInteractive = 500;
      return result;
    });
    const count = spike ? 5 : 3;
    expect(calls.filter(s => s === 'seed:full')).toHaveLength(count);
    expect(result.suite['50mbps']).not.toHaveProperty('m3uWarm');
    expect(result.suite.unthrottled.m3uWarm).toHaveProperty('live.interactiveMs.samples.length', count);
    expect(result.suite.unthrottled.m3uWarm).toHaveProperty('work.projectedReadyMs.samples.length', count);
  }
});

it('shares only equivalent cold app launches within one round and network', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const starts: string[] = [];
  const result = await runInteractive({
    ...interactiveWorkload(), fixture, flows: ['searchCold', 'searchSteady', 'm3u'], rounds: 2, minRounds: 2,
    name: 'native', native: true, workerThrottle: false,
    device: { cpuRate: 1, idbCommitMs: 0, idbReadMs: 0, fsyncMs: 0 },
  }, async (_server, flow, _network, label, mode) => {
    if (mode) starts.push(label);
    const sample = raw('measure');
    return { userAgent: 'browser', raw: {
      ...sample, flow, workerBusy: [], hits: { channels: 1, movies: 1, series: 1 },
      marks: { ...sample.marks, appInteractive: starts.length, searchClickAt: 20,
        firstCandidateTypedAt: 21, firstCandidate: 30, allResults: 32 },
      heap: { peakMiB: 1, retainedMiB: 1 },
    } };
  });
  expect(starts).toEqual(['unthrottled', '50mbps'].flatMap(n =>
    ['searchCold-1', 'searchCold-2', 'm3u-1', 'm3u-2'].map(run => `${n}-${run}`)));
  expect(result.suite['50mbps'].searchSteady).toHaveProperty('live.appInteractiveMs.samples', [5, 6]);
});

it('shares the selected rounds and marks every unavailable native statistic without replacing measured zeros', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubEnv('BENCHMARK_INTERACTIVE_RUNS', '2');
  vi.stubEnv('BENCHMARK_INTERACTIVE_NETWORKS', 'unthrottled,50mbps');
  vi.stubEnv('BENCHMARK_INTERACTIVE_FLOWS', 'm3uWarm');
  const { page, calls } = simulatedTv();
  const { suite, unsupported } = await runInteractive({
    ...interactiveWorkload(), fixture, native: true, name: 'native', workerThrottle: false,
    device: { cpuRate: 1, idbCommitMs: 0, idbReadMs: 0, fsyncMs: 0 },
  }, page.measure);
  expect(calls.filter(call => call === 'stop')).toHaveLength(8);
  expect(unsupported).toContain('interactive.unthrottled.m3uWarm.work.projectedReadyMs.p50');
  expect(unsupported).toContain('interactive.50mbps.m3uWarm.work.worker.criticalMs.p50');
  for (const path of unsupported) expect({ interactive: suite }).toHaveProperty(path, null);
  expect(suite.unthrottled.m3uWarm).toMatchObject({
    live: { appInteractiveMs: { samples: [5, 5] }, afterReady: { maxLongTaskMs: { p50: 0 } } },
    idb: { reads: { p50: 10 } }, work: { workerTasks: { parse: { count: { p50: 1 }, busyMs: { p50: null } } } },
  });
});

it.each([true, false])('distinguishes absent catalog rates from measured zero on desktop, throttled=%s',
  async workerThrottle => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { suite, unsupported } = await runInteractive({
      fixture, name: 'test', workerThrottle, networks: ['unthrottled', '50mbps'], flows: ['searchSteadyWarm'], rounds: 1,
      device: { cpuRate: 4, idbCommitMs: 1, idbReadMs: 1, fsyncMs: 1 },
    }, async (server, flow, network) => {
      if (network === '50mbps') server.stats.byRoute['get_vod_streams&category_id'] = 2;
      const sample = raw('measure');
      return {
        userAgent: 'browser', seedCoverage: 'same',
        raw: {
          ...sample, flow, workerBusy: [[1, 2]], workerCpu: { cpuMs: 2, pausedMs: 0, rate: 4, throttled: workerThrottle },
          marks: { ...sample.marks, searchClickAt: 20, firstCandidateTypedAt: 21, firstCandidate: 30, allResults: 32 },
          hits: { channels: 1, movies: 1, series: 1 }, idb: { reads: 4, commits: 0 }, heap: { peakMiB: 1, retainedMiB: 1 },
        },
      };
    });
    const prefix = 'interactive.unthrottled.searchSteadyWarm';
    expect(unsupported).toContain(`${prefix}.idb.readsPerCatalogRequest.p50`);
    expect(unsupported).toContain(`${prefix}.idb.commitsPerCatalogRequest.p50`);
    expect(unsupported.includes(`${prefix}.work.projectedReadyMs.p50`)).toBe(workerThrottle);
    for (const path of unsupported) expect({ interactive: suite }).toHaveProperty(path, null);
    expect(suite['50mbps'].searchSteadyWarm).toMatchObject({
      idb: { catalogRequests: { p50: 2 }, readsPerCatalogRequest: { p50: 2 }, commitsPerCatalogRequest: { p50: 0 } },
      work: { projectedReadyMs: { p50: workerThrottle ? null : 36 } },
    });
  });
