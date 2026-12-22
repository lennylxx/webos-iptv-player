import { type AfterLeaveSummary, summarizeAfterLeave } from '../metrics/after-leave.ts';
import { waitForPlaylistLoaded, waitForStartupSettled } from './startup.ts';
import { afterLeaveStep, installPhoneRemoteProbe, setPhoneRemoteProbe, servicePortOrder, readServicePort, watchPhoneLinger, endPhoneLingerWatch } from '../probes/after-leave.ts';
import { staleSearchCatalogRecords, installAfterLeaveGuideFixture, restoreAfterLeaveGuideFixture } from '../fixtures/after-leave.ts';
import { FIXTURE_FORMATS } from '../shared/types.ts';


export type AfterLeaveScenario = 'phone' | 'catalogs' | 'search' | 'guide';

export interface AfterLeaveGuide {
  channels: number;
  programmes: number;
  offsetMinutes: number;
}

export interface AfterLeaveGuideSettings {
  offsets: string | null;
  layout: string | null;
}

export interface AfterLeaveOptions {
  accountId: string;
  epgUrl: string;
  scenarios?: AfterLeaveScenario[];
  guide?: Partial<AfterLeaveGuide>;
  // false where a real bundled service relays the phone's commands (a TV):
  // the phone scenario then posts them to it instead of a preloaded stand-in.
  phoneProbe?: boolean;
  // The ports the service usually listens on, tried after the one its
  // heartbeat reports.
  servicePorts?: number[];
}

export interface AfterLeaveIo {
  installParser(): Promise<void>;
  // `timeoutMs`, when given, bounds how long the page may take to answer.
  evaluate: <Arg, Result>(
    fn: (arg: Arg) => Result | Promise<Result>,
    arg?: Arg,
    timeoutMs?: number,
  ) => Promise<Result>;
  delay: (milliseconds: number) => Promise<void>;
  // Resolves to the script's remover.
  addPreloadScript: (source: string) => Promise<() => Promise<unknown>>;
  reload: () => Promise<unknown>;
  collectGarbage: () => Promise<unknown>;
  pageHeapBytes: () => Promise<number>;
  workers: {
    count(): number;
    sampleHeap(options?: { collect?: boolean }): Promise<number>;
  };
  log?: (message: string) => void;
}

export type AfterLeaveReport = { durationMs: number } & Partial<Record<
  AfterLeaveScenario,
  AfterLeaveSummary & Record<string, number>
>>;

// Memory a view keeps after the user leaves it for Live. Each scenario
// settles on Live, samples the page and Worker heaps after a forced GC, does
// its work, leaves to Live as a user does, and samples again. Browser
// functions run inside the app page via `fn.toString()`, so they stay
// self-contained.

export const AFTER_LEAVE_SCENARIOS: AfterLeaveScenario[] = ['phone', 'catalogs', 'search', 'guide'];

// More channels than the guide's per-channel lookup cache holds, each with a
// day and a half of half-hour programmes, under a source time offset.
export const AFTER_LEAVE_GUIDE = { channels: 2000, programmes: 72, offsetMinutes: 60 };

// The phone remote's search session lingers this long after its last query
// (CONFIG.SEARCH.COMPANION_LINGER_MS), and an idle app Worker then exits.
const PHONE_LINGER_MS = 30_000;

// After leaving, the scenario waits at least `minMs` and until no Worker is
// left, or `maxMs`; a Worker still alive then counts as retained.
const SCENARIO_WAITS = {
  phone: { minMs: PHONE_LINGER_MS + 2_000, maxMs: PHONE_LINGER_MS + 20_000 },
  catalogs: { minMs: 2_000, maxMs: 15_000 },
  search: { minMs: 2_000, maxMs: 15_000 },
  guide: { minMs: 2_000, maxMs: 15_000 },
};
// Before a scenario, the Workers a reload or the last scenario started get
// this long to finish.
const IDLE_WAIT_MS = 30_000;
const STEP_TIMEOUT_MS = 300_000;

export function afterLeaveScenarios(value = process.env.BENCHMARK_AFTER_LEAVE_SCENARIOS) {
  if (value === undefined || value === '') return AFTER_LEAVE_SCENARIOS.slice();
  const names = value.split(',').map(name => name.trim()).filter(Boolean);
  for (const name of names) {
    if (!AFTER_LEAVE_SCENARIOS.some(scenario => scenario === name)) {
      throw new Error(`Unknown after-leave scenario ${name}; expected ${AFTER_LEAVE_SCENARIOS.join(',')}`);
    }
  }
  if (!names.length) throw new Error('BENCHMARK_AFTER_LEAVE_SCENARIOS names no scenario');
  return AFTER_LEAVE_SCENARIOS.filter(name => names.indexOf(name) >= 0);
}

// `io.workers` samples the app's Workers: `sampleHeap({ collect })` sums
// their heaps, after a GC in each with `collect`, and `count()` says how many
// run. `io.addPreloadScript` registers a script for every later load and
// resolves to its remover.
export async function runAfterLeaveBenchmark(
  options: AfterLeaveOptions,
  io: AfterLeaveIo,
): Promise<AfterLeaveReport> {
  const scenarios = options.scenarios ?? AFTER_LEAVE_SCENARIOS;
  const guide = { ...AFTER_LEAVE_GUIDE, ...options.guide };
  const started = Date.now();
  const sample = async () => {
    await io.collectGarbage();
    await io.collectGarbage();
    const workerBytes = await io.workers.sampleHeap({ collect: true });
    return { pageBytes: await io.pageHeapBytes(), workerBytes, workers: io.workers.count() };
  };
  const waitForWorkers = async ({ minMs, maxMs }: { minMs: number; maxMs: number }) => {
    const waitStarted = Date.now();
    for (;;) {
      const elapsed = Date.now() - waitStarted;
      if ((elapsed >= minMs && io.workers.count() === 0) || elapsed >= maxMs) return;
      await io.delay(250);
    }
  };
  const load = async () => {
    await io.reload();
    await io.evaluate(waitForPlaylistLoaded, { timeoutMs: 180_000 }, 200_000);
    await io.evaluate(waitForStartupSettled, { timeoutMs: 60_000 }, 90_000);
  };
  const measure = async (scenario: AfterLeaveScenario, stepOptions: { channels?: number; servicePorts?: number[] } = {}) => {
    await io.evaluate(afterLeaveStep, { scenario, step: 'ready' }, 60_000);
    await waitForWorkers({ minMs: 0, maxMs: IDLE_WAIT_MS });
    const before = await sample();
    if (scenario === 'phone') await io.evaluate(watchPhoneLinger, PHONE_LINGER_MS);
    let advanced = false;
    let work, held;
    try {
      work = await io.evaluate(afterLeaveStep, { ...stepOptions, scenario, step: 'work' }, STEP_TIMEOUT_MS);
      held = await sample();
      await io.evaluate(afterLeaveStep, { ...stepOptions, scenario, step: 'leave' }, 60_000);
    } catch (error) {
      if (scenario === 'phone') await io.evaluate(endPhoneLingerWatch, false).catch(() => undefined);
      throw error;
    }
    if (scenario === 'phone') advanced = await io.evaluate(endPhoneLingerWatch, true);
    const { minMs, maxMs } = SCENARIO_WAITS[scenario];
    const skipped = advanced ? PHONE_LINGER_MS : 0;
    await waitForWorkers({ minMs: minMs - skipped, maxMs: maxMs - skipped });
    const after = await sample();
    const result = { ...summarizeAfterLeave({ before, held, after }), ...work };
    io.log?.(`After-leave ${scenario}: ${JSON.stringify(result)}`);
    return result;
  };

  const report: Omit<AfterLeaveReport, 'durationMs'> = {};
  const phoneProbe = scenarios.indexOf('phone') >= 0 && options.phoneProbe !== false;
  const removeProbe = phoneProbe
    ? await io.addPreloadScript(`(${installPhoneRemoteProbe.toString()})()`)
    : null;
  try {
    if (phoneProbe) await io.evaluate(setPhoneRemoteProbe, true);
    await load();
    for (const scenario of ['phone', 'catalogs', 'search'] as const) {
      if (scenarios.indexOf(scenario) < 0) continue;
      if (scenario === 'search') {
        await io.evaluate(staleSearchCatalogRecords, { accountId: options.accountId }, STEP_TIMEOUT_MS);
      }
      const servicePorts = scenario === 'phone' && !phoneProbe
        ? servicePortOrder(await io.evaluate(readServicePort, undefined, 10_000), options.servicePorts)
        : [];
      report[scenario] = await measure(scenario, scenario === 'phone' ? { servicePorts } : {});
    }
    if (scenarios.indexOf('guide') >= 0) {
      await io.installParser();
      const saved = await io.evaluate(installAfterLeaveGuideFixture, {
        playlistKey: FIXTURE_FORMATS.playlistKey,
        epgUrl: options.epgUrl,
        ...guide,
      }, STEP_TIMEOUT_MS);
      try {
        await load();
        report.guide = {
          ...await measure('guide', { channels: guide.channels }),
          channels: guide.channels,
          programmes: guide.programmes,
          offsetMinutes: guide.offsetMinutes,
        };
      } finally {
        await io.evaluate(restoreAfterLeaveGuideFixture, saved, STEP_TIMEOUT_MS);
      }
    }
  } finally {
    if (removeProbe) {
      await io.evaluate(setPhoneRemoteProbe, false).catch(() => undefined);
      await removeProbe();
    }
  }
  return { durationMs: Date.now() - started, ...report };
}
