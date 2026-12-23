import { setTimeout as delay } from 'node:timers/promises';
import { type InteractiveFlow, type InteractiveFixtureSummary, includesFlow, interactiveBaseFlow, interactivePlaylists, INTERACTIVE_NEEDLE, INTERACTIVE_NETWORKS } from '../fixtures/interactive.ts';
import { readInteractiveProbe, readInteractiveProbeStatus, type InteractiveProbeRaw } from '../probes/interactive.ts';
import { summarizeInteractiveRun } from '../metrics/interactive.ts';
import { aggregateInteractiveRuns } from '../metrics/statistics.ts';
import { decidedInteractive, defaultTolerance, interactiveFloorMs, stableInteractive } from '../metrics/interactive-sampling.ts';
import { readFileSync } from 'node:fs';
import { parseBaseline } from '../baseline/format.ts';
import type { Evaluate } from '../driver/cdp.ts';
import type { watchWarmCache } from '../driver/warm-cache.ts';
import type { InteractiveDevice, InteractiveFixtureOptions, InteractiveServer } from '../fixtures/interactive.ts';
import { withFixtureServer } from '../fixtures/server.ts';
import { workerBusySamples, type WorkerObserver } from '../driver/worker-observer.ts';
import { growthHeap, searchHeapTimeline, type SearchHeapSample } from '../metrics/memory.ts';
import { readGrowthStorage } from '../probes/storage.ts';
import { positiveIntegerEnv } from '../shared/helpers.ts';

export const searchProbe = {
  flow: 'searchSteady', needle: INTERACTIVE_NEEDLE, keyIntervalMs: 500, quietMs: 3000,
  quietMaxBusyMs: 1000, minSettleMs: 6000, settleTimeoutMs: 180000, watchTimeoutMs: 600000,
} as const;

export function interactiveTimeout() {
  return positiveIntegerEnv('BENCHMARK_INTERACTIVE_RUN_TIMEOUT_MS', searchProbe.watchTimeoutMs);
}

interface InteractiveOptions {
  fixture: InteractiveFixtureOptions & { deviceIp?: string; advertisedHost?: string; port?: number };
  device: InteractiveDevice & { fsyncMs: number };
  name: string;
  networks: string[];
  flows: InteractiveFlow[];
  rounds: number;
  minRounds?: number;
  warmNetwork?: string;
  workerThrottle: boolean;
  native?: boolean;
}

interface LaunchResult {
  raw: InteractiveProbeRaw;
  userAgent: string;
  seedCoverage?: string;
}

export function runInteractive(
  { fixture, device, name, networks, flows, rounds, minRounds = rounds, warmNetwork, workerThrottle, native }: InteractiveOptions,
  measure: (server: InteractiveServer, flow: InteractiveFlow, network: string, label: string,
    mode?: 'appOnly') => Promise<LaunchResult & { full?: LaunchResult; appRoutes?: Record<string, number> }>,
) {
  const checking = process.env.BENCHMARK_ACTION === 'check' && rounds === 5 && minRounds < rounds;
  const baseline = checking ? parseBaseline(readFileSync(`benchmarks/${native ? 'tv-' : ''}baseline.json`, 'utf8')) : null;
  const saved = baseline?.suites;
  const reference = saved && typeof saved === 'object' && 'interactive' in saved ? saved.interactive : undefined;
  if (checking && !reference) throw new Error('No interactive baseline for this target');
  const tolerance = Number(process.env.BENCHMARK_TOLERANCE ?? defaultTolerance);
  const floorMs = Number(process.env.BENCHMARK_INTERACTIVE_ABSOLUTE_TOLERANCE_MS ?? interactiveFloorMs);
  return withFixtureServer(fixture, async server => {
    console.log(`Interactive fixture: ${JSON.stringify(server.fixture)}`);
    console.log(`Interactive device: ${name} ${JSON.stringify(device)}`);
    let userAgent = '';
    const networkedWarmFlows: string[] = [];
    const unsupported: string[] = [];
    const suite: Record<string, Record<string, unknown>> = {};
    for (const network of networks) {
      const reports: Record<string, unknown> = {};
      const starts = new Map<string, InteractiveProbeRaw>();
      for (const flow of flows) {
        if (!includesFlow(network, flow, warmNetwork, networkedWarmFlows)) continue;
        const warm = interactiveBaseFlow(flow) !== flow;
        // Before the first key, cold launches differ only by their account.
        const account = JSON.stringify(interactivePlaylists(server.origin, flow));
        const runs = [];
        let longTasks = true;
        let workerCpu = true;
        for (let i = 1; i <= rounds; i++) {
          const label = `${network}-${flow}-${i}`;
          // Run the first-key probe before the full pass forces GC. Otherwise
          // clearing compiled code turns a warm app launch into a cold one.
          const first = warm ? await measure(server, flow, network, label, 'appOnly') : undefined;
          const appRoutes = first?.appRoutes ?? server.stats.byRoute;
          const result = first?.full ?? await measure(server, flow, network, label);
          if (first && !first.full && (!first.seedCoverage || first.seedCoverage !== result.seedCoverage)) {
            throw new Error(`Cannot verify equivalent warm caches: ${label}`);
          }
          longTasks &&= result.raw.longTaskSupported;
          workerCpu &&= !!result.raw.workerCpu;
          // The app-only launch resets the request stats.
          const { byRoute, timeline } = server.stats;
          const key = `${account}:${i}`;
          let app = first?.raw ?? starts.get(key);
          if (!app) {
            app = (await measure(server, flow, network, label, 'appOnly')).raw;
            starts.set(key, app);
          }
          if (warm && (network === warmNetwork || networkedWarmFlows.includes(flow))) {
            const routes = [...Object.keys(byRoute), ...Object.keys(appRoutes)];
            if (routes.some(route => route !== '/img' && route !== 'account')) {
              throw new Error(`Warm ${flow} fetched provider data instead of using its cache`);
            }
            if (network === warmNetwork && routes.includes('account') && !networkedWarmFlows.includes(flow)) {
              networkedWarmFlows.push(flow);
              console.log(`Interactive ${flow} checked the account; measuring it on every selected network`);
            }
          }
          if (!(app.marks.appInteractive > 0 && app.marks.appVisible > 0)) {
            throw new Error(`Missing app launch measurements: ${label}`);
          }
          userAgent = result.userAgent;
          const run = withCatalogRequestRates(summarizeInteractiveRun(result.raw, app), byRoute);
          runs.push(run);
          console.log(`Interactive ${network} ${flow} run ${i}/${rounds}: ${JSON.stringify(run)}`);
          console.log(`Interactive requests: ${JSON.stringify(byRoute)}`);
          if (process.env.BENCHMARK_INTERACTIVE_PROFILE_DIR) console.log(`Interactive request timeline: ${JSON.stringify(timeline)}`);
          if (i >= minRounds && i < rounds && (checking
            ? decidedInteractive(reference, network, flow, runs, tolerance, floorMs)
            : stableInteractive(flow, runs))) {
            console.log(`Interactive ${network} ${flow} ${checking ? 'decided' : 'stable'} after ${i} runs`);
            break;
          }
        }
        const report = aggregateInteractiveRuns(runs);
        if (!process.env.BENCHMARK_INTERACTIVE_ALLOW_INCOMPLETE) assertInteractiveFlow(flow, report, server.fixture);
        unsupported.push(...unavailableStats(report, `interactive.${network}.${flow}`, runs.length, {
          longTasks, workerCpu, projection: workerCpu && !native && device.cpuRate > 1 && !workerThrottle,
        }));
        reports[flow] = report;
      }

      suite[network] = reports;
    }
    const config = {
      browser: userAgent, device: name, cpuRate: device.cpuRate, workerThrottle,
      idbLatency: { readMs: device.idbReadMs, commitMs: device.idbCommitMs, fsyncMs: device.fsyncMs },
      runs: rounds, minRounds, warmNetwork, fixture: server.fixture, networks, flows,
      ...(networkedWarmFlows.length && { networkedWarmFlows }),
    };
    return { config, suite, unsupported };
  });
}

type InteractiveReport = ReturnType<typeof aggregateInteractiveRuns<ReturnType<typeof summarizeInteractiveRun>>>;

function unavailableStats(report: InteractiveReport, prefix: string, rounds: number,
  { longTasks, workerCpu, projection }: { longTasks: boolean; workerCpu: boolean; projection: boolean }) {
  const paths: string[] = [];
  const missing = (group: object, path: string, ...fields: string[]) => {
    for (const field of fields) {
      const summary = { p50: null, p95: null, min: null, max: null };
      Object.assign(group, { [field]: { ...summary, samples: Array<null>(rounds).fill(null) } });
      paths.push(`${prefix}.${path}.${field}.p50`);
    }
  };
  const work = report.work;
  if (!work || !report.idb || !report.heap) throw new Error(`Missing interactive probes: ${prefix}`);
  if (!projection) {
    missing(work, 'work', 'projectedReadyMs');
    missing(work.worker, 'work.worker', 'projectedDelayMs');
  }
  if (!workerCpu || Array.isArray(work.worker.throttle)) missing(work.worker, 'work.worker', 'throttle');
  if (report.search && !('readsPerCatalogRequest' in report.idb)) {
    missing(report.idb, 'idb', 'readsPerCatalogRequest', 'commitsPerCatalogRequest');
  }
  if (!workerCpu) {
    missing(work.worker, 'work.worker', 'beforeReadyMs', 'afterReadyMs', 'cpuMs');
    for (const [name, task] of Object.entries(work.workerTasks)) {
      missing(task, `work.workerTasks.${name}`, 'busyMs', 'beforeReadyMs');
    }
  }
  if (!workerCpu || !longTasks) missing(work.worker, 'work.worker', 'criticalMs');
  if (!longTasks) {
    missing(work.main, 'work.main', 'beforeReadyMs', 'afterReadyMs');
    const groups = {
      'live.loading': report.live.loading, 'live.afterReady': report.live.afterReady,
      'movies.loading': report.movies?.loading, 'movies.afterReady': report.movies?.afterReady,
      'search.typing': report.search?.typing,
    };
    for (const [name, group] of Object.entries(groups)) {
      if (group) missing(group, name, 'maxLongTaskMs', 'longTaskTotalMs');
    }
  }
  return paths;
}

interface ProbeWait {
  timeoutMs?: number;
  settle?: 'all' | 'persist' | 'none' | 'pending';
  sample?(status: ReturnType<typeof readInteractiveProbeStatus>): Promise<void>;
  quiet?(ms: number): boolean | Promise<boolean>;
}

export async function waitForProbe(evaluate: Evaluate, {
  timeoutMs = searchProbe.watchTimeoutMs, settle = 'all', sample, quiet,
}: ProbeWait = {}) {
  const started = Date.now();
  let idleSince: number | undefined;
  for (;;) {
    await delay(250);
    const status = await evaluate(readInteractiveProbeStatus);
    if (status?.error) throw new Error(status.error);
    if (Date.now() - started > timeoutMs) {
      const raw = await evaluate(readInteractiveProbe);
      throw new Error(`Interactive probe timed out: ${JSON.stringify(raw?.marks)}`);
    }
    if (sample) await sample(status);
    if (!status?.done) {
      idleSince = undefined;
      continue;
    }
    if (settle === 'none') break;
    if (settle === 'pending') {
      if (!status.pending.length && (!quiet || await quiet(0))) break;
      continue;
    }
    // Growth follows delayed index writes; writes and footprint need every task to finish.
    if (settle === 'persist' ? status.pending.includes('search.persist') : status.pending.length > 0) {
      idleSince = undefined;
    } else if (idleSince === undefined) idleSince = status.atMs;
    else if (status.atMs - idleSince >= searchProbe.quietMs && (!quiet || await quiet(searchProbe.quietMs))) break;
  }
  const raw = await evaluate(readInteractiveProbe);
  if (!raw) throw new Error('Missing interactive measurements');
  return raw;
}

interface HeapProbe {
  evaluate: Evaluate;
  pageHeap(): Promise<{ usedSize: number; backingStorageSize?: number }>;
  workerHeap(): Promise<{ usedSize: number; backingStorageSize?: number | null }>;
  timeline?: boolean;
  backing?: boolean;
}

export async function waitForHeapProbe(io: HeapProbe, options: Pick<ProbeWait, 'timeoutMs' | 'settle'> = {}) {
  const samples: SearchHeapSample[] = [];
  const heap = { peak: 0, workerPeak: 0, totalPeak: 0 };
  const raw = await waitForProbe(io.evaluate, {
    ...options,
    async sample(status) {
      const { usedSize, backingStorageSize } = await io.pageHeap();
      const worker = await io.workerHeap();
      if (!io.backing || (Number.isFinite(worker.backingStorageSize) && Number.isFinite(backingStorageSize))) {
        heap.peak = Math.max(heap.peak, usedSize);
        heap.workerPeak = Math.max(heap.workerPeak, worker.usedSize);
        heap.totalPeak = Math.max(heap.totalPeak, usedSize + worker.usedSize);
      }
      if (io.timeline && status) {
        const endMs = await io.evaluate(() => performance.now());
        samples.push({
          atMs: status.atMs, endMs, pending: status.pending, pageBytes: usedSize, workerBytes: worker.usedSize,
          ...(io.backing && { pageBackingBytes: backingStorageSize, workerBackingBytes: worker.backingStorageSize }),
        });
      }
    },
  });
  return { raw, samples, heap };
}

export type FlowMode = 'interactive' | 'appOnly' | 'growth';
type WorkerProfiles = Awaited<ReturnType<WorkerObserver['stop']>>;
interface FlowIo {
  evaluate: Evaluate;
  launch(phase: 'seed' | 'measure', appOnly: boolean): Promise<unknown>;
  snapshot(): ReturnType<typeof watchWarmCache>;
  unload(): Promise<unknown>;
  observe(options: { cpuRate: number; profile: boolean }): Promise<WorkerObserver>;
  navigationStart(): Promise<number | null>;
  stopProfiler?(profiles?: WorkerProfiles): Promise<void>;
  pageHeap(collect?: boolean): Promise<{ usedSize: number; backingStorageSize: number }>;
  writeReport(name: string, report: object): Promise<void>;
}

export async function measureInteractiveFlow(server: InteractiveServer, flow: InteractiveFlow, network: string,
  label: string, mode: FlowMode, options: FlowSettings, io: FlowIo) {
  const warm = interactiveBaseFlow(flow) !== flow;
  let seedCoverage: string | undefined;
  if (warm) {
    server.setNetwork(INTERACTIVE_NETWORKS.unthrottled);
    await io.launch('seed', false);
    const seeded = await waitForProbe(io.evaluate, { timeoutMs: options.timeoutMs, settle: 'none' });
    if (seeded.error) throw new Error(`Interactive ${flow} seed launch failed: ${seeded.error}`);
    if (seeded.phase !== 'seed' || !seeded.seeded) throw new Error(`Interactive ${flow} seed launch did not settle with its caches written`);
    seedCoverage = seeded.seedCoverage;
    // Finish seed teardown at full speed before throttling the measured launch.
    await io.unload();
  }
  const sample = (kind: FlowMode) => {
    server.setNetwork(INTERACTIVE_NETWORKS[network]);
    return measureLaunch(flow, label, kind, options, io);
  };
  const snapshot = warm && mode === 'appOnly' ? await io.snapshot() : null;
  if (!snapshot) return { ...await sample(mode), seedCoverage };
  let result, reusable;
  try {
    result = await sample(mode);
    await io.unload();
    reusable = await snapshot.restore();
  } finally {
    await snapshot.close();
  }
  if (!reusable) {
    console.log(`Interactive ${label}: cache changed; seeding the full launch separately`);
    return { ...result, seedCoverage };
  }
  const appRoutes = server.stats.byRoute;
  return { ...result, appRoutes, full: await sample('interactive') };
}

interface FlowSettings { cpuRate: number; workerThrottle: boolean; timeoutMs: number }

async function measureLaunch(flow: InteractiveFlow, label: string, mode: FlowMode,
  { cpuRate, workerThrottle, timeoutMs }: FlowSettings, io: FlowIo) {
  const appOnly = mode === 'appOnly';
  const growth = mode === 'growth';
  const settle = growth ? 'persist' : 'none';
  const workers = await io.observe({ cpuRate: workerThrottle ? cpuRate : 1, profile: !growth });
  let measurement, worker, profiles;
  try {
    await io.launch('measure', appOnly);
    measurement = await waitForHeapProbe({
      evaluate: io.evaluate, pageHeap: io.pageHeap, workerHeap: () => workers.sampleMemory(),
      timeline: !appOnly && flow.startsWith('search'), backing: growth,
    }, { timeoutMs, settle });
    if (measurement.raw.phase !== 'measure') throw new Error(`Interactive ${flow} did not reload for measurement`);
    // Collect before detaching; a worker already stopped by the app retains nothing.
    if (!appOnly) worker = await workers.sampleMemory({ collect: true });
  } finally {
    profiles = await workers.stop();
  }
  const { raw, heap, samples } = measurement;
  if (appOnly) {
    await io.stopProfiler?.();
    return { raw, userAgent: '', growth: null, storage: null };
  }
  if (!worker) throw new Error('Missing worker heap');
  const start = profiles.some(profile => profile.chunks.length) ? await io.navigationStart() : null;
  raw.workerBusy = start === null ? [] : workerBusySamples(profiles.flatMap(profile => profile.chunks), start);
  if (start !== null) raw.workerCpu = {
    cpuMs: profiles.reduce((sum, profile) => sum + profile.cpuMs, 0),
    pausedMs: profiles.reduce((sum, profile) => sum + profile.pausedMs, 0),
    rate: cpuRate, throttled: workerThrottle,
  };
  await io.stopProfiler?.(profiles);
  const page = await io.pageHeap(true);
  const mib = (bytes: number) => Math.round(bytes / 1048576 * 10) / 10;
  raw.heap = {
    peakMiB: mib(Math.max(heap.peak, page.usedSize)), retainedMiB: mib(page.usedSize),
    workerPeakMiB: mib(heap.workerPeak), workerRetainedMiB: mib(worker.usedSize),
    totalPeakMiB: mib(heap.totalPeak), totalRetainedMiB: mib(page.usedSize + worker.usedSize),
  };
  if (samples.length) await io.writeReport(`${label}-heap.json`, searchHeapTimeline(samples, raw));
  return {
    raw, growth: growth ? growthHeap(samples, page, worker) : null,
    storage: growth ? await io.evaluate(readGrowthStorage) : null,
    userAgent: await io.evaluate(() => navigator.userAgent),
  };
}

export function checkedSearch(raw: InteractiveProbeRaw, fixture: InteractiveFixtureSummary) {
  const run = summarizeInteractiveRun(raw);
  assertInteractiveFlow('searchSteady', aggregateInteractiveRuns([run]), fixture);
  if (raw.channels !== fixture.liveEntries || !run.search || run.search.partialCatalogs || !raw.marks.allResults
    || !raw.events['worker.lifecycle.created'] || raw.events['worker.lifecycle.failed']
    || raw.events['search.worker.fallback.used'] || raw.events['search.worker.recovery.failed']) {
    throw new Error('Incomplete search or worker failure');
  }
  return run.search;
}


type AfterReady = { keys: { min: number }; settled: boolean[] };
interface FlowReport {
  live: {
    interactiveMs: { p50: number };
    channels: { samples: (number | null)[] } | null[];
    afterReady?: AfterReady;
  };
  movies?: { interactiveMs: { p50: number }; afterReady: AfterReady };
  search?: {
    firstCandidateMs: { p50: number };
    settled?: (boolean | undefined)[];
    partialCatalogs: { samples: number[] };
    hits: Record<string, { samples: number[] }> | null;
  };
}

export function assertInteractiveFlow(
  name: InteractiveFlow,
  report: FlowReport,
  fixture: Pick<InteractiveFixtureSummary, 'm3uChannels' | 'liveEntries'>,
) {
  const flow = interactiveBaseFlow(name);
  const live = report.live;
  const expectedChannels = flow === 'm3u' ? fixture.m3uChannels : fixture.liveEntries;
  if (!live.interactiveMs || !(live.interactiveMs.p50 > 0)) {
    throw new Error(`Interactive ${name} recorded no Live time`);
  }
  // A run that ended away from Live reports no count; aggregating only such
  // runs leaves a plain array instead of a distribution.
  const counts = Array.isArray(live.channels) ? live.channels : live.channels?.samples ?? [];
  for (const count of counts) {
    if (count !== null && count !== expectedChannels) {
      throw new Error(`Interactive ${name} showed ${String(count)} of ${String(expectedChannels)} channels`);
    }
  }
  if (flow === 'xtreamMovies' && !((report.movies?.interactiveMs?.p50 ?? 0) > 0)) {
    throw new Error('Interactive Movies time was not recorded');
  }
  const afterReady = flow === 'm3u' ? live.afterReady : report.movies?.afterReady;
  if ((flow === 'm3u' || flow === 'xtreamMovies') && !((afterReady?.keys?.min ?? 0) > 0)) {
    throw new Error(`Interactive ${name} pressed no keys after it became interactive`);
  }
  const settled = [...(afterReady?.settled ?? []), ...(report.search?.settled ?? [])];
  if (settled.includes(false)) {
    throw new Error(`Interactive ${name} never went quiet; its after-ready numbers are cut short`);
  }
  if (flow === 'searchCold' || flow === 'searchSteady') {
    if (!report.search || !((report.search.firstCandidateMs?.p50 ?? 0) > 0)) {
      throw new Error(`Interactive ${name} recorded no first candidate`);
    }
    // A run whose catalogs loaded only in part reports partialCatalogs and
    // cannot find every movie or series; any other run must find each needle.
    const partial = report.search.partialCatalogs?.samples ?? [];
    for (const kind of ['channels', 'movies', 'series']) {
      report.search.hits![kind].samples.forEach((count, run) => {
        if (kind !== 'channels' && partial[run] > 0) return;
        if (count < 1) throw new Error(`Interactive ${name} found no ${kind} needle`);
      });
    }
  }
}

// A Search load stops at its time budget, so a faster app fetches more
// categories and does more IndexedDB work; per-request rates stay comparable.
function withCatalogRequestRates(
  run: ReturnType<typeof summarizeInteractiveRun>,
  byRoute: Record<string, number>,
) {
  const requests = (byRoute['get_vod_streams&category_id'] ?? 0)
    + (byRoute['get_series&category_id'] ?? 0);
  if (!run.search || !run.idb) return run;
  if (!requests) return { ...run, idb: { ...run.idb, catalogRequests: 0 } };
  const rate = (count: number) => Math.round(count / requests * 100) / 100;
  return { ...run, idb: {
    ...run.idb, catalogRequests: requests,
    readsPerCatalogRequest: rate(run.idb.reads), commitsPerCatalogRequest: rate(run.idb.commits),
  } };
}
