import { aggregateInteractiveRuns } from '../metrics/statistics.ts';
import { checkedSearch, searchProbe, waitForProbe } from './interactive.ts';
import { installInteractiveProbe } from '../probes/interactive.ts';
import { type InteractiveFixtureOptions, type InteractiveServer } from '../fixtures/interactive.ts';
import { withFixtureServer } from '../fixtures/server.ts';
import { footprintHeap, unsupportedMetrics } from '../metrics/memory.ts';
import type { BrowserDriver } from '../driver/cdp.ts';
import type { WorkerObserver } from '../driver/worker-observer.ts';
import { posterFixture } from '../fixtures/posters.ts';

export type Profile = InteractiveFixtureOptions & {
  programmeTotal: number; runs: number; heap: 'js-and-optional-backing';
};

interface App extends BrowserDriver {
  observe(): Promise<WorkerObserver>;
  launch(preload?: string): Promise<void>;
  retainedRss(): Promise<number | null>;
  posterWidth(): Promise<number>;
}

interface Environment {
  timeoutMs?: number;
  network?: { deviceIp?: string; advertisedHost?: string; port?: number };
  withApp<T>(server: InteractiveServer, work: (app: App) => Promise<T>): Promise<T>;
  allocations(kind: 'm3u' | 'xmltv', origin: string, preflight: boolean): Promise<number>;
}

async function measureHeap(app: App, server: InteractiveServer, profile: Profile, timeoutMs?: number) {
  const probe = { ...searchProbe, watchTimeoutMs: timeoutMs ?? searchProbe.watchTimeoutMs };
  const workers = await app.observe();
  try {
    await app.launch(`(${installInteractiveProbe})(${JSON.stringify(probe)});`);
    const raw = await waitForProbe(app.evaluate, { timeoutMs });
    checkedSearch(raw, server.fixture);
    if (raw.programmes !== profile.programmeTotal || raw.indexedProgrammes !== profile.programmeTotal
      || raw.dropped !== 0) throw new Error('Incomplete footprint search index');
    const worker = await workers.sampleMemory({ collect: true });
    await app.collect();
    const heap = footprintHeap(await app.heap(), worker);
    if (!(heap.pageHeapMiB > 0 && heap.workerHeapMiB > 0)) throw new Error('Incomplete footprint heap');
    return { ...heap, retainedRssMiB: await app.retainedRss(), indexedProgrammes: raw.indexedProgrammes };
  } finally {
    await workers.stop();
  }
}

type Heap = Awaited<ReturnType<typeof measureHeap>>;

export function footprintMedian(samples: Heap[],
  key: 'pageMiB' | 'workerMiB' | 'retainedRssMiB') {
  const values = samples.map(row => row[key]).filter(value => value !== null);
  if (!values.length) return null;
  if (values.length !== samples.length || values.some(value => !(value > 0 && Number.isFinite(value)))) {
    throw new Error(`Incomplete footprint measurement: ${key}`);
  }
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

export function footprintScenes(selection?: string) {
  const names = selection?.split(',');
  const includes = (name: string) => !names || names.includes(name);
  return { heap: includes('heap'), m3u: includes('m3u'), xmltv: includes('xmltv'), poster: includes('poster') };
}

function summarizeHeap(samples: Heap[]) {
  const medians = aggregateInteractiveRuns(samples);
  const optional = {
    pageMiB: footprintMedian(samples, 'pageMiB'), workerMiB: footprintMedian(samples, 'workerMiB'),
    retainedRssMiB: footprintMedian(samples, 'retainedRssMiB'),
  };
  return {
    indexedProgrammes: medians.indexedProgrammes.p50,
    pageHeapMiB: medians.pageHeapMiB.p50, workerHeapMiB: medians.workerHeapMiB.p50,
    ...optional, unsupported: unsupportedMetrics(optional),
  };
}

async function measureSamples(profile: Profile, env: Environment, scenes: ReturnType<typeof footprintScenes>) {
  if (!scenes.heap && !scenes.m3u && !scenes.xmltv) return { samples: [], metrics: {} };
  if (!Number.isSafeInteger(profile.runs) || profile.runs <= 0) throw new Error('Invalid footprint run count');
  return withFixtureServer({ ...profile, ...env.network }, async server => {
    const heaps: Heap[] = [];
    const rows = [];
    let preflight = true;
    const allocate = async (kind: 'm3u' | 'xmltv') => {
      const value = await env.allocations(kind, server.origin, preflight);
      preflight = false;
      if (!(value > 0 && Number.isFinite(value))) throw new Error('Incomplete parser allocations');
      return value;
    };
    for (let i = 0; i < profile.runs; i++) {
      const heap = scenes.heap ? await env.withApp(server, app => measureHeap(app, server, profile, env.timeoutMs)) : null;
      if (heap) heaps.push(heap);
      rows.push({
        ...heap,
        ...(scenes.m3u && { m3uAllocatedMiB: await allocate('m3u') }),
        ...(scenes.xmltv && { xmltvAllocatedMiB: await allocate('xmltv') }),
      });
    }
    const medians = aggregateInteractiveRuns(rows);
    return {
      samples: rows,
      metrics: {
        ...(scenes.heap && summarizeHeap(heaps)),
        ...(medians.m3uAllocatedMiB && { m3uAllocatedMiB: medians.m3uAllocatedMiB.p50 }),
        ...(medians.xmltvAllocatedMiB && { xmltvAllocatedMiB: medians.xmltvAllocatedMiB.p50 }),
      },
    };
  });
}

export async function runFootprint(profile: Profile, env: Environment, scenes = footprintScenes()) {
  if (process.env.BENCHMARK_INTERACTIVE_PROFILE_DIR) throw new Error('Run footprint without CPU profiling');
  const { samples, metrics } = await measureSamples(profile, env, scenes);
  const poster = scenes.poster && await withFixtureServer({ ...posterFixture, ...env.network }, async posters => {
    const posterWidthPx = await env.withApp(posters, app => app.posterWidth());
    if (!Number.isSafeInteger(posterWidthPx) || posterWidthPx <= 0) throw new Error('Incomplete poster width');
    return { posterWidthPx };
  });
  const footprint = { profile, ...metrics, ...poster };
  return { footprint, samples };
}
