import { afterEach, expect, it, vi } from 'vitest';
import { retainedCatalogBytes, withCategoryFallback } from '../driver/catalog.ts';
import type { Send } from '../driver/cdp.ts';
import { generateInteractiveFixture, type InteractiveServer } from '../fixtures/interactive.ts';
import { readInteractiveProbe, readInteractiveProbeStatus } from '../probes/interactive.ts';
import { measureCategoryRenewals, runCatalog, runCategoryGrid } from './catalog.ts';

vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));
vi.mock('../fixtures/server.ts', () => ({
  withFixtureServer: async ({ categories }: { categories: number }, run: (server: InteractiveServer) => Promise<unknown>) =>
    run(fixture(categories)),
}));
afterEach(() => vi.unstubAllGlobals());

function fixture(categories: number): InteractiveServer {
  const origin = 'http://host';
  return {
    origin, fixture: generateInteractiveFixture(origin, {
      categories, liveEntries: 2, movies: 3, series: 2, m3uChannels: 1, epgProgrammes: 2,
    }).summary,
    stats: { requests: 0, bytes: 0, byRoute: { 'get_vod_streams&category_id': categories }, timeline: {} },
    setNetwork() {}, changeGuideTitle() {}, async close() {},
  };
}

it.each(['pages', 'renewals', 'renewals,pages', undefined])('only runs selected catalog fixtures: %s', async selection => {
  const pageMetrics = { warmMiB: null, coldMiB: 2, jumpMiB: 1 };
  const renewalMetrics = { renewalTx: 2, renewed: 100 };
  const pages = vi.fn(async () => pageMetrics);
  const renewals = vi.fn(async () => renewalMetrics);
  const report = await runCatalog('1', { pages, renewals }, selection);
  const grid = selection !== 'renewals', refresh = selection !== 'pages';
  expect(pages).toHaveBeenCalledTimes(grid ? 1 : 0);
  expect(renewals).toHaveBeenCalledTimes(refresh ? 1 : 0);
  expect(report.results).toEqual([{ label: 'movies', ...(grid && pageMetrics), ...(refresh && renewalMetrics) }]);
  expect(report.unsupported).toEqual(grid ? ['catalog.movies.warmMiB'] : []);
  expect(report.profiles.movies.categories).toBe(refresh ? 100 : 1);
});

it('requires every category to be renewed even without measuring the grid', async () => {
  await expect(runCatalog('1', {
    async pages() { throw Error('unexpected pages'); },
    async renewals() { return { renewalTx: 1, renewed: 99 }; },
  }, 'renewals')).rejects.toThrow(/Incomplete catalog renewals/);
});

it('continues through all grid jumps without substituting JS-only retention when backing is absent', async () => {
  const targets: string[] = [];
  const send = (async (method: string) => {
    if (method === 'Runtime.getHeapUsage') return { usedSize: 123 };
    if (method !== 'HeapProfiler.collectGarbage') throw new Error(method);
    return {};
  }) as Send;
  const result = await runCategoryGrid(fixture(1), {
    async call<A, R>(_fn: (arg: A) => R | Promise<R>, arg: A) {
      if (arg && typeof arg === 'object' && 'selector' in arg) targets.push(String(arg.selector));
      return { x: 1, y: 1 } as R;
    },
    async click() {},
  }, () => retainedCatalogBytes(send, () => 0));
  expect(result).toEqual({ coldMiB: null, warmMiB: null, jumpMiB: null });
  expect(targets.slice(-3)).toEqual([50000, 99999, 0].map(index => `#view-movies .catalog-grid [data-grid-index="${index}"]`));
});

it('only empties unfiltered movies and releases interception on a failed launch', async () => {
  const calls: string[] = [];
  const send = (async (method: string) => { calls.push(method); }) as Send;
  let pause!: Parameters<Parameters<typeof withCategoryFallback>[2]>[0];
  await expect(withCategoryFallback('http://host', send, listener => {
    pause = listener;
    return () => calls.push('off');
  }, async () => {
    for (const action of ['get_vod_streams', 'get_vod_streams&category_id=0', 'get_series']) {
      pause({ requestId: '1', request: { url: `http://host/player_api.php?action=${action}` } });
    }
    throw Error('launch failed');
  })).rejects.toThrow('launch failed');
  expect(calls).toEqual(['Fetch.enable', 'Fetch.fulfillRequest', 'Fetch.continueRequest', 'Fetch.continueRequest', 'off', 'Fetch.disable']);
});

it('waits for the final renewal transaction in the warm document', async () => {
  const launches: boolean[] = [];
  const probe = { renewalTx: 1, keys: new Set(['one']) };
  vi.stubGlobal('window', { __catalogRenewals: probe });
  const result = await measureCategoryRenewals(fixture(2), 1000, async (cold, measure) => {
    launches.push(cold);
    let polls = 0;
    await measure(async <T>(fn: () => T | Promise<T>) => {
      if (fn === readInteractiveProbeStatus) {
        if (!cold && ++polls === 2) {
          probe.renewalTx++;
          probe.keys.add('two');
        }
        return { done: true, pending: [] } as T;
      }
      if (fn === readInteractiveProbe) return {
        flow: 'searchSteady', marks: { liveInteractive: 1, firstCandidate: 5, firstCandidateTypedAt: 3, settled: 1 },
        events: {}, channels: 2, hits: { channels: 1, movies: 1, series: 1 }, longTasks: [], gaps: [],
      } as T;
      return fn();
    });
  });
  expect(launches).toEqual([true, false]);
  expect(result).toEqual({ renewalTx: 2, renewed: 2 });
});
