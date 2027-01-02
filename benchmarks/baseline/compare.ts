import {
  afterLeaveMetricPaths, coreDiagnostics, coreUnsupported, interactiveDiagnostics, interactiveMetrics, interactivePaths,
  launchMetrics, leaveDiagnostics, performanceMetricPaths, scenePaths,
} from './paths.ts';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { formatBaseline, parseBaseline } from './format.ts';
import { checkVersion } from '../report/version.ts';
import { reportDirectory } from '../report/writer.ts';
import { modes, workload } from '../fixtures/logos.ts';
import { sceneNames } from '../cli/scenes.ts';
import { checkHost, compareHosts, type DesktopHost } from '../metrics/desktop-host.ts';
import { selectedSuite, reportName, suites } from '../cli/registry.ts';
import { budgetFails, budgetRows, formatBudget, type BudgetSuites } from '../metrics/memory-budget.ts';
import {
  countAllowance, defaultTolerance, exceedsAllowance, heapAllowanceMiB, interactiveFloor, interactiveFloorMs,
  verifyInteractiveSamples,
} from '../metrics/interactive-sampling.ts';
import { INTERACTIVE_DEFAULT_NETWORKS, INTERACTIVE_FLOWS } from '../fixtures/interactive.ts';
import { footprintProfile, selectedGrowthCases } from '../fixtures/profiles.ts';
import { assertProfileSupport, profileBaseline, type ProfileReport } from './profile-baseline.ts';

type ProfileCases = ReturnType<typeof profileBaseline>['cases'];
interface Report {
  host?: DesktopHost;
  hosts?: Record<string, DesktopHost>;
  [field: string]: unknown;
  target: string;
  cpuRate?: number;
  device?: { userAgent: string; modelName: string; sdkVersion: string; screen: string };
  partialSuites?: string[];
  unsupported?: string[];
  interactive?: {
    networks: string[]; flows: string[]; workerThrottle?: boolean; cpuRate?: number;
    warmNetwork?: string; networkedWarmFlows?: string[]; runs?: number; minRounds?: number;
  };
  memoryGrowth?: ProfileCases;
  cacheWrites?: ProfileCases;
  catalog?: ProfileCases;
  logos?: typeof workload & { browser: string; pngBytes: number };
  suites: BudgetSuites & {
    logos?: object;
    unsupported?: string[];
    memory?: {
      footprint?: {
        unsupported: string[];
        profile: { browserVersion: string; programmeTotal: number; modelName?: string };
        indexedProgrammes: number;
      };
      afterLeave?: Record<string, Record<string, number>>;
      largePlaylistRefresh?: Record<string, number>;
    };
  };
}

const root = process.cwd();
const tv = process.argv.includes('--tv');
const suite = selectedSuite(process.env, process.argv.slice(2));
if (suites[suite].mode !== 'report') throw new Error(`No comparable report for ${suite}`);
const interactive = suite === 'interactive';
const afterLeave = suite === 'after-leave';
const growth = suite === 'memory-growth';
const writes = suite === 'cache-writes';
const catalog = suite === 'catalog';
const logos = suite === 'logos';
const footprintOnly = suite === 'footprint';
const section = growth ? 'memoryGrowth' : writes ? 'cacheWrites' : catalog ? 'catalog' : null;
const latestPath = path.join(root, reportDirectory(), reportName(tv ? 'tv' : 'desktop', suite));
const baselinePath = process.env.BENCHMARK_CANDIDATE ?? path.join(root, 'benchmarks', `${tv ? 'tv-' : ''}baseline.json`);
const all = process.env.BENCHMARK_ALL === '1';
const update = process.argv.includes('--update');
const focused = Boolean(process.env.BENCHMARK_SCENE || process.env.BENCHMARK_NETWORK);
if (focused && (all || update)) throw new Error('A scene report cannot replace a full baseline');
const tolerance = Number(process.env.BENCHMARK_TOLERANCE ?? defaultTolerance);
const absoluteToleranceMs = Number(process.env.BENCHMARK_ABSOLUTE_TOLERANCE_MS ?? '3');
const frameToleranceMs = Number(process.env.BENCHMARK_FRAME_TOLERANCE_MS ?? '17');
const interactiveAbsoluteToleranceMs = Number(
  process.env.BENCHMARK_INTERACTIVE_ABSOLUTE_TOLERANCE_MS ?? interactiveFloorMs,
);
if (!Number.isFinite(tolerance) || tolerance < 0) {
  throw new Error('BENCHMARK_TOLERANCE must be a non-negative number');
}
if (!Number.isFinite(absoluteToleranceMs) || absoluteToleranceMs < 0) {
  throw new Error('BENCHMARK_ABSOLUTE_TOLERANCE_MS must be a non-negative number');
}
if (!Number.isFinite(frameToleranceMs) || frameToleranceMs < 0) {
  throw new Error('BENCHMARK_FRAME_TOLERANCE_MS must be a non-negative number');
}
if (!Number.isFinite(interactiveAbsoluteToleranceMs) || interactiveAbsoluteToleranceMs < 0) {
  throw new Error('BENCHMARK_INTERACTIVE_ABSOLUTE_TOLERANCE_MS must be a non-negative number');
}

// Every Worker left running after a view is left is one too many: the count
// allowance of one would let a Worker that never exits pass.
const workerCountAllowance = 0;
const isInteractive = (metricPath: string) => metricPath.startsWith('interactive.');
const isAfterLeave = (metricPath: string) => metricPath.startsWith('memory.afterLeave.');
const isWorkerCount = (metricPath: string) => isAfterLeave(metricPath) && metricPath.endsWith('.workersAfter');
const isHeap = (metricPath: string) => /MiB(?:\.p50)?$/.test(metricPath);
// A frame time moves in whole frames, so one missed vsync is not a regression.
const isFrame = (metricPath: string) => !isInteractive(metricPath)
  && /\.frame\.|FrameMs$|FrameGapMs$/.test(metricPath);
// Cold launches jitter by tens of milliseconds, so a 3ms floor would be noise.
const allowance = (metricPath: string, diagnostic: boolean) => {
  if (logos) {
    if (metricPath.endsWith('.requests')) return 1;
    if (metricPath.endsWith('.fillMs')) return frameToleranceMs;
    if (metricPath.endsWith('.slowFrames')) return countAllowance;
    return absoluteToleranceMs;
  }
  if (diagnostic) {
    if (metricPath.endsWith('Bytes')) return heapAllowanceMiB * 1048576;
    if (/(?:workersHeld|peakRendererProcesses)$/.test(metricPath)) return 0;
    if (/(?:\.count|Count|framesOver50Ms|\.rendered|^nodes)$/.test(metricPath)) return countAllowance;
  }
  if (catalog) return metricPath.endsWith('MiB') ? heapAllowanceMiB : 0;
  if (growth && metricPath.endsWith('Bytes')) return 0;
  if (growth && metricPath.endsWith('.ask1000Ms')) return absoluteToleranceMs;
  if (growth) return metricPath.endsWith('MiB') ? heapAllowanceMiB : interactiveAbsoluteToleranceMs;
  if (writes) return 0;
  if (isInteractive(metricPath)) return interactiveFloor(metricPath, interactiveAbsoluteToleranceMs);
  if (isWorkerCount(metricPath)) return workerCountAllowance;
  if (isHeap(metricPath)) return heapAllowanceMiB;
  // The normal 3 ms floor would hide rebuilding the rank index on every sort.
  if (metricPath.startsWith('groups.customOrder')) return Math.min(absoluteToleranceMs, 0.5);
  if (launchMetrics.includes(metricPath) || metricPath === 'startup.settle.settledMs') return interactiveAbsoluteToleranceMs;
  if (isFrame(metricPath)) return frameToleranceMs;
  return absoluteToleranceMs;
};

// GC leaves the page within a fraction of a MiB across runs. The normal
// 8 MiB floor would hide a separate copy of every archive account and zone.
// Compare in hundredths of a MiB; floating-point subtraction can fail an exact 10% increase.
const footprintLimits = new Map<string, (a: number, b: number) => boolean>([
  ['memory.footprint.pageHeapMiB', (a, b) => b > a + 125],
  ['memory.footprint.workerHeapMiB', (a, b) => b * 100 > a * 105],
  ['memory.footprint.pageMiB', (a, b) => b > a + 125],
  ['memory.footprint.workerMiB', (a, b) => b * 100 > a * 105],
  ['memory.footprint.m3uAllocatedMiB', (a, b) => b * 100 > a * 110],
  ['memory.footprint.xmltvAllocatedMiB', (a, b) => b * 100 > a * 110],
  ['memory.footprint.posterWidthPx', (a, b) => b > a],
]);

function measurement(report: Report, metricPath: string) {
  let value: unknown = report.suites;
  const parts = metricPath.split('.');
  // Worker task names such as "search.index" are a single map key.
  const tasks = parts.indexOf('workerTasks');
  if (tasks !== -1) {
    const name = parts.slice(tasks + 1, -2);
    parts.splice(tasks + 1, name.length, name.join('.'));
  }
  for (const part of parts) {
    if (!value || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function metric(report: Report, metricPath: string) {
  const value = measurement(report, metricPath);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

async function readReport<T = Report>(file: string): Promise<T> {
  const report = JSON.parse(await readFile(file, 'utf8'));
  checkVersion(report);
  if (report.target !== profileTarget) throw new Error(`Report target mismatch: expected ${profileTarget}`);
  if (all && report.partialSuites !== undefined) throw new Error('A full benchmark cannot use a partial report');
  return report;
}
const readBaseline = async () => parseBaseline(await readFile(baselinePath, 'utf8')) as Report;
const inputs = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
if (inputs.length && !section) {
  throw new Error('Saved report paths require --growth or --cache-writes or --catalog');
}
const profileTarget = tv ? 'webos-tv' : 'desktop-chromium';
const profiles = section ? profileBaseline(section, await Promise.all(
  (inputs.length ? inputs : [latestPath]).map(readReport<ProfileReport>),
), profileTarget) : null;
const selection = process.env.BENCHMARK_CASE;
if (profiles && selection) {
  const requested = selectedGrowthCases(selection).map(point => point.label);
  if (!isDeepStrictEqual(requested.sort(), Object.keys(profiles.cases).sort())) {
    throw new Error(`Profile selection mismatch: expected ${selection}`);
  }
}
const latest: Report = profiles && section
  ? { target: profileTarget, suites: { [section]: profiles.cases } } : await readReport(latestPath);
if (!tv && latest.host !== undefined) {
  checkHost(latest.host, interactive ? latest.interactive?.cpuRate : footprintOnly ? 1 : latest.cpuRate);
}
const partialSuites = Array.isArray(latest.partialSuites) ? latest.partialSuites : null;
if ((all || update) && interactive) {
  const additional = latest.interactive?.networkedWarmFlows ?? [];
  if (!Array.isArray(additional) || additional.some(flow => !INTERACTIVE_FLOWS.some(f => f === flow && f.endsWith('Warm')))
    || additional.length !== new Set(additional).size) throw new Error('Invalid warm flow coverage');
  const matches = (names: string[] | undefined, expected: string[]) =>
    Array.isArray(names) && names.length === expected.length && expected.every(name => names.includes(name));
  if (!matches(latest.interactive?.networks, INTERACTIVE_DEFAULT_NETWORKS)
    || !matches(latest.interactive?.flows, INTERACTIVE_FLOWS)
    || (latest.interactive?.warmNetwork !== undefined && latest.interactive.warmNetwork !== INTERACTIVE_DEFAULT_NETWORKS[0])) {
    throw new Error('Incomplete interactive report: expected the default networks and flows');
  }
}
const interactiveMetricPaths = interactivePaths(latest.interactive, interactiveMetrics);
const scenes = process.env.BENCHMARK_SCENE?.split(',');
const logoPaths = (fields: string[]) => (scenes ?? sceneNames.logos).flatMap(scene =>
  modes.flatMap(mode => fields.map(field => `logos.${scene}.${mode}.${field}`)));
if (logos) {
  const profile = latest.logos;
  if (!profile || !profile.browser || profile.browser !== latest.browser || !(profile.pngBytes > 0)
    || !isDeepStrictEqual(profile, { ...workload, browser: latest.browser, pngBytes: profile.pngBytes })) {
    throw new Error('Invalid logos workload');
  }
  for (const key of logoPaths(['frameP95', 'handlerP95', 'requests', 'fillMs', 'slowFrames'])) {
    const value = metric(latest, key);
    if (value === null || value < 0 || (key.endsWith('.requests') && !key.includes('.none.') && !value)) {
      throw new Error(`Incomplete logos report: missing or invalid ${key}`);
    }
  }
}
const selectedPaths = (paths: string[]) => scenes ? scenePaths(paths, scenes, afterLeave) : paths;
const diagnostics = new Set(logos ? logoPaths(['slowFrames']) : suite === 'core' ? selectedPaths(coreDiagnostics) : afterLeave ? selectedPaths(leaveDiagnostics)
  : interactive ? interactivePaths(latest.interactive, interactiveDiagnostics) : []);
// A run limited to some scenarios (BENCHMARK_AFTER_LEAVE_SCENARIOS) gates those.
const metricPaths = logos ? logoPaths(['frameP95', 'handlerP95', 'requests', 'fillMs'])
  : footprintOnly ? [...footprintLimits.keys()] : profiles ? profiles.paths : interactive ? interactiveMetricPaths
  : afterLeave ? scenes ? selectedPaths(afterLeaveMetricPaths) : afterLeaveMetricPaths.filter(metricPath =>
    latest.suites?.memory?.afterLeave?.[metricPath.split('.')[2]])
    : scenes ? selectedPaths(performanceMetricPaths) : [...performanceMetricPaths, ...footprintLimits.keys()];
const footprint = latest.suites?.memory?.footprint;
const unsupported = new Set<string>();
if (suite === 'core') {
  const missing = coreUnsupported(latest.suites);
  if (!isDeepStrictEqual(latest.suites.unsupported ?? [], missing)) {
    throw new Error('Invalid unsupported core metrics');
  }
  for (const key of missing) unsupported.add(key);
}
if (interactive) {
  const declared = latest.unsupported ?? [];
  if (!Array.isArray(declared) || new Set(declared).size !== declared.length) throw new Error('Invalid unsupported metrics');
  for (const key of declared) {
    if (typeof key !== 'string' || !key.startsWith('interactive.') || measurement(latest, key) !== null
      || !/\.(?:projectedReadyMs|projectedDelayMs|throttle|beforeReadyMs|afterReadyMs|criticalMs|cpuMs|busyMs|maxLongTaskMs|longTaskTotalMs|readsPerCatalogRequest|commitsPerCatalogRequest)\.p50$/.test(key)) {
      throw new Error(`Invalid unsupported interactive metric: ${key}`);
    }
    if (interactiveMetricPaths.includes(key) || diagnostics.has(key)) unsupported.add(key);
  }
}
if (footprintOnly || footprint || ((all || update) && suite === 'core' && !partialSuites)) {
  const browser = footprint?.profile?.browserVersion;
  const optional = ['pageMiB', 'workerMiB', 'retainedRssMiB'];
  const missing = optional.filter(key => measurement(latest, `memory.footprint.${key}`) === null);
  for (const key of missing) unsupported.add(`memory.footprint.${key}`);
  diagnostics.add('memory.footprint.retainedRssMiB');
  if (!footprint || latest.target !== profileTarget || typeof browser !== 'string' || !browser.trim()
    || (tv && browser !== latest.device?.userAgent)
    || !isDeepStrictEqual(footprint.profile, tv && latest.device
      ? footprintProfile(browser, latest.device) : footprintProfile(browser))
    || footprint.indexedProgrammes !== footprint.profile.programmeTotal
    || !Array.isArray(footprint.unsupported) || !isDeepStrictEqual([...footprint.unsupported].sort(), missing.sort())
    || [...footprintLimits.keys(), 'memory.footprint.retainedRssMiB'].some(key => {
      if (unsupported.has(key)) return false;
      const value = metric(latest, key);
      return value === null || !Number.isFinite(value) || value <= 0;
    })) throw new Error(`Incomplete ${tv ? 'TV' : 'desktop'} memory footprint`);
}
if (unsupported.size) console.log(`Unsupported: ${[...unsupported].join(', ')}`);
if (((all || focused) && (suite === 'core' || afterLeave || interactive)) || (update && interactive)) {
  const required = focused ? metricPaths : interactive ? interactiveMetricPaths : afterLeave ? afterLeaveMetricPaths
    : [...performanceMetricPaths, ...coreDiagnostics];
  if (!required.length) throw new Error(`No comparable metrics for ${suite}`);
  for (const key of required) {
    if (unsupported.has(key)) continue;
    if (!Number.isFinite(metric(latest, key))) throw new Error(`Incomplete ${suite} report: missing ${key}`);
  }
}
if (update && partialSuites) {
  throw new Error(
    `The latest report ran only ${partialSuites.join(',')}; `
      + 'update the baseline from a full run without --phases',
  );
}
const reference = profiles || interactive || afterLeave || logos ? await readBaseline() : null;
if (reference && (interactive || afterLeave || logos)) {
  if (reference.target !== latest.target) throw new Error('Baseline target mismatch');
  if (tv && (!latest.device || !isDeepStrictEqual(reference.device, latest.device))) {
    throw new Error('TV device mismatch');
  }
}
if (profiles && reference?.target !== profileTarget) throw new Error(`Expected a ${profileTarget} baseline`);
if (profiles && reference && section && tv) {
  for (const [label, { profile }] of Object.entries(profiles.cases)) {
    const model = reference[section]?.[label]?.profile?.modelName ?? reference.device?.modelName;
    if (profile.modelName !== model) throw new Error(`TV model mismatch: ${label}`);
  }
}
if (update) {
  let report = latest;
  let savedHosts = reference?.hosts;
  const measuredLeave = Object.keys(latest.suites.memory?.afterLeave ?? {});
  if (profiles && reference && section) {
    report = reference;
    report[section] = { ...report[section], ...profiles.cases };
  } else if (footprintOnly && footprint) {
    report = await readBaseline();
    savedHosts = report.hosts;
    if (report.target !== latest.target) throw new Error('Memory footprint target mismatch');
    if (tv && report.device?.modelName !== footprint.profile.modelName) throw new Error('TV model mismatch');
    report.suites.memory = { ...report.suites.memory, footprint };
  } else if (logos && reference) {
    report = reference;
    report.logos = latest.logos;
    report.suites.logos = latest.suites.logos;
  } else if (interactive && reference) {
    report = reference;
    report.unsupported = [...unsupported].sort();
    report.interactive = latest.interactive;
    report.suites.interactive = latest.suites.interactive;
  } else if (afterLeave && reference) {
    if (!tv && reference.cpuRate !== latest.cpuRate) {
      throw new Error(`CPU rate mismatch: baseline=${reference.cpuRate}, latest=${latest.cpuRate}`);
    }
    report = reference;
    // A run limited to some scenarios keeps the others' baselines.
    report.suites.memory = {
      ...report.suites.memory,
      afterLeave: { ...report.suites.memory?.afterLeave, ...latest.suites.memory!.afterLeave },
    };
  } else {
    const previous: Partial<Report> = await readBaseline().catch(error => {
      if (error.code === 'ENOENT') return {};
      throw error;
    });
    if (previous.target && previous.target !== profileTarget) throw new Error('Baseline target mismatch');
    savedHosts = previous.hosts;
    if (tv && previous.device && previous.device.modelName !== latest.device?.modelName) throw new Error('TV model mismatch');
    const savedScenarios = previous.suites?.memory?.afterLeave;
    if (!all && savedScenarios) {
      report.suites.memory = {
        ...latest.suites.memory,
        afterLeave: { ...savedScenarios, ...latest.suites.memory?.afterLeave },
      };
    }
    if (previous.interactive) {
      report = {
        ...latest,
        interactive: previous.interactive,
        unsupported: previous.unsupported,
        suites: { ...latest.suites, interactive: previous.suites!.interactive },
      };
    }
    // Render traces run separately, with their own build and workload metadata.
    if (previous.render) report.render = previous.render;
    if (previous.memoryGrowth) report.memoryGrowth = previous.memoryGrowth;
    if (previous.cacheWrites) report.cacheWrites = previous.cacheWrites;
    if (previous.catalog) report.catalog = previous.catalog;
    if (previous.logos) {
      report.logos = previous.logos;
      report.suites.logos = previous.suites?.logos;
    }
  }
  if (!tv && !profiles) {
    const hosts = { ...savedHosts };
    const keys: string[] = afterLeave ? [] : [suite];
    if (suite === 'core' && latest.suites.memory?.footprint) keys.push('footprint');
    if (suite === 'core' || afterLeave) {
      for (const scenario of measuredLeave) keys.push(`after-leave.${scenario}`);
    }
    for (const key of keys) {
      if (latest.host) hosts[key] = latest.host;
      else delete hosts[key];
    }
    delete report.host;
    if (Object.keys(hosts).length) report.hosts = hosts;
    else delete report.hosts;
  }
  await mkdir(path.dirname(baselinePath), { recursive: true });
  await writeFile(baselinePath, formatBaseline(report));
  console.log(`Updated ${path.relative(root, baselinePath)}`);
  process.exit(0);
}

function tvContext(runs: ProfileCases[string]['diagnostics']) {
  if (!runs) return 'not recorded';
  return runs.map(run => {
    if (!run) return 'not recorded';
    const { preceding, startCache, startRssMiB, peakRssDeltaMiB } = run;
    const fields = [preceding.length ? `after ${preceding.join(',')}` : 'first'];
    if (startCache) fields.push(`cache ${startCache.bytes} bytes, ${startCache.entries} entries`);
    if (Number.isFinite(startRssMiB) && Number.isFinite(peakRssDeltaMiB)) {
      fields.push(`RSS start ${startRssMiB} MiB, peak increase ${peakRssDeltaMiB} MiB`);
    }
    return fields.join('; ');
  }).join(' | ');
}

const baseline: Report = profiles && section && reference
  ? { target: profileTarget, suites: { [section]: reference[section] } } : reference ?? await readBaseline();
if (logos && !isDeepStrictEqual(baseline.logos, latest.logos)) {
  throw new Error('Missing or incompatible logos baseline; run update logos for this target');
}
if (!tv && !profiles) {
  const keys = new Set(metricPaths.map(key => isAfterLeave(key) ? `after-leave.${key.split('.')[2]}`
    : key.startsWith('memory.footprint.') ? 'footprint' : suite));
  for (const key of keys) {
    compareHosts(baseline.hosts?.[key], latest.host, key === 'footprint');
  }
}
if (profiles && reference && section) {
  for (const [label, current] of Object.entries(profiles.cases)) {
    const previous = reference[section]?.[label];
    if (!previous) throw new Error(`Missing ${section} baseline for ${label}`);
    if (!tv) {
      for (const row of [previous, current]) {
        if (row.hosts !== undefined && (!Array.isArray(row.hosts) || !row.hosts.length || row.hosts.length !== row.runs)) {
          throw Error('Desktop environment not comparable: incomplete profile calibration');
        }
      }
      for (const before of previous.hosts ?? [undefined]) {
        for (const after of current.hosts ?? [undefined]) compareHosts(before, after);
      }
    }
    assertProfileSupport(section, label, previous, current);
    if (!isDeepStrictEqual(previous.profile, current.profile) || previous.programmesKept !== current.programmesKept) {
      throw new Error(`${section}.${label} profile mismatch`);
    }
    if (tv && (previous.diagnostics || current.diagnostics)) {
      const before = tvContext(previous.diagnostics);
      const after = tvContext(current.diagnostics);
      console.log(`${label} (diagnostic only): ${before === after ? after : `${before} -> ${after}`}`);
    }
  }
}
if (baseline.target !== latest.target) {
  throw new Error(`Target mismatch: baseline=${baseline.target}, latest=${latest.target}`);
}
if (footprint && !isDeepStrictEqual(footprint.profile, baseline.suites?.memory?.footprint?.profile)) {
  throw new Error('Memory footprint profile mismatch');
}
if (footprint && !isDeepStrictEqual([...(baseline.suites.memory?.footprint?.unsupported ?? [])].sort(),
  [...footprint.unsupported].sort())) throw new Error('Memory footprint metric support mismatch');
if (interactive && focused) {
  const config = latest.interactive;
  const saved = baseline.interactive;
  const flows = process.env.BENCHMARK_SCENE?.split(',') ?? INTERACTIVE_FLOWS;
  const networks = process.env.BENCHMARK_NETWORK?.split(',') ?? INTERACTIVE_DEFAULT_NETWORKS;
  const available = new Set(interactivePaths(saved, interactiveMetrics));
  if (!config || !saved || !isDeepStrictEqual(config.flows, flows) || !isDeepStrictEqual(config.networks, networks)
    || !interactiveMetricPaths.length || interactiveMetricPaths.some(key => !available.has(key))) {
    throw new Error('Interactive selection is not covered by the report and baseline');
  }
  baseline.interactive = { ...saved, networks, flows, warmNetwork: config.warmNetwork };
  if (config.warmNetwork === undefined) delete baseline.interactive.warmNetwork;
  delete baseline.interactive.networkedWarmFlows;
  if (config.networkedWarmFlows) baseline.interactive.networkedWarmFlows = config.networkedWarmFlows;
  baseline.unsupported = baseline.unsupported?.filter(key => interactiveMetricPaths.includes(key) || diagnostics.has(key));
}
if (interactive && !isDeepStrictEqual(baseline.unsupported ?? [], [...unsupported].sort())) {
  throw new Error('Interactive metric support mismatch');
}
const verifyRounds = interactive && baseline.interactive?.runs === 5 && baseline.interactive.minRounds === 3;
if (verifyRounds && baseline.interactive && latest.interactive?.minRounds === 5) {
  // An explicit five-round rerun can resolve an inconclusive adaptive check.
  baseline.interactive.minRounds = 5;
}
if (interactive && (!baseline.interactive || !isDeepStrictEqual(baseline.interactive, latest.interactive))) {
  throw new Error(
    `Interactive configuration mismatch: baseline=${JSON.stringify(baseline.interactive)}, `
      + `latest=${JSON.stringify(latest.interactive)}`,
  );
}
if (!logos && !interactive && !footprintOnly && baseline.scale !== latest.scale) {
  throw new Error(`Benchmark scale mismatch: baseline=${baseline.scale}, latest=${latest.scale}`);
}
if (!logos && !interactive && !footprintOnly && baseline.cpuRate !== latest.cpuRate) {
  throw new Error(`CPU rate mismatch: baseline=${baseline.cpuRate}, latest=${latest.cpuRate}`);
}
const compatibilityFields = profiles || footprintOnly ? [] : interactive || logos
  ? ['version']
  : [
    'version',
    'browser',
    'keySamples',
    'querySamples',
    ...(tv ? ['appVersion', 'device'] : []),
  ];
for (const field of compatibilityFields) {
  if (!isDeepStrictEqual(baseline[field], latest[field])) {
    throw new Error(
      `Benchmark ${field} mismatch: baseline=${JSON.stringify(baseline[field])}, `
        + `latest=${JSON.stringify(latest[field])}`,
    );
  }
}

const pipeline = 'parsers.xmltvPipeline';
if (metricPaths.some(path => path.startsWith(`${pipeline}.`)) && measurement(latest, pipeline)
    && !isDeepStrictEqual(measurement(baseline, `${pipeline}.retention`), measurement(latest, `${pipeline}.retention`))) {
  throw new Error('XMLTV retention policy mismatch; rerun the core baseline for this target');
}

// Heap growth scales with the playlist and the rounds it is measured over.
const baselineRefresh = baseline.suites?.memory?.largePlaylistRefresh;
const latestRefresh = latest.suites?.memory?.largePlaylistRefresh;
if (!interactive && baselineRefresh && latestRefresh) {
  for (const field of ['rounds', 'liveEntries', 'totalEntries', 'playlistBytes']) {
    const before = baselineRefresh[field];
    const after = latestRefresh[field];
    if (before !== after) {
      throw new Error(
        `memory.largePlaylistRefresh ${field} mismatch: baseline=${JSON.stringify(before)}, `
          + `latest=${JSON.stringify(after)}`,
      );
    }
  }
}

// The guide scenario's heap scales with its guide.
const baselineGuide = baseline.suites?.memory?.afterLeave?.guide;
const latestGuide = latest.suites?.memory?.afterLeave?.guide;
if (!interactive && baselineGuide && latestGuide) {
  for (const field of ['channels', 'programmes', 'offsetMinutes']) {
    const before = baselineGuide[field];
    const after = latestGuide[field];
    if (before !== after) {
      throw new Error(
        `memory.afterLeave.guide ${field} mismatch: baseline=${JSON.stringify(before)}, `
          + `latest=${JSON.stringify(after)}`,
      );
    }
  }
}

let failed = false;
if (partialSuites) {
  console.log(`Partial run (${partialSuites.join(',')}): gating only the metrics it measured`);
}
if (footprint) {
  console.log('Footprint allowances: page 1.25 MiB, worker 5%, parser allocations 10%, poster width 0 px.');
}
if (!footprintOnly) console.log(`Allowed regression: ${(tolerance * 100).toFixed(0)}%`);
if (writes) {
  console.log('Write counts cannot increase; tolerance applies only to logical bytes.');
} else if (growth) {
  console.log(`Minimum allowances: ${heapAllowanceMiB} MiB for memory, ${interactiveAbsoluteToleranceMs}ms for Search`);
} else if (!footprintOnly) {
  console.log(`Minimum absolute allowance: ${absoluteToleranceMs.toFixed(1)}ms`);
  console.log(`Minimum frame allowance: ${frameToleranceMs.toFixed(1)}ms`);
}
if (interactiveMetricPaths.length) {
  console.log(`Minimum interactive allowance: ${interactiveAbsoluteToleranceMs.toFixed(1)}ms`);
}
const width = interactiveMetricPaths.length || profiles ? 70 : 40;
console.log('metric'.padEnd(width), 'baseline'.padStart(10), 'latest'.padStart(10), 'change'.padStart(9));
for (const metricPath of [...metricPaths, ...diagnostics]) {
  const before = metric(baseline, metricPath);
  const after = metric(latest, metricPath);
  const diagnostic = diagnostics.has(metricPath);
  // Some metrics exist only in some modes, such as the worker projection.
  if (before === null && after === null) continue;
  // A partial run gates only the metrics it measured.
  if (partialSuites && !focused && after === null) continue;
  if (before === null || after === null) {
    if (diagnostic) continue;
    console.error(`Missing metric: ${metricPath}`);
    failed = true;
    continue;
  }
  if (verifyRounds) {
    const prefix = metricPath.split('.').slice(0, 3).join('.');
    const times = measurement(latest, `${prefix}.live.appInteractiveMs.samples`);
    const samples = measurement(latest, metricPath.replace(/\.p50$/, '.samples'));
    const count = latest.interactive?.minRounds === 5 ? 5 : Array.isArray(times) ? times.length : 0;
    verifyInteractiveSamples(metricPath.slice(0, -4), before, after, samples, count, tolerance, interactiveAbsoluteToleranceMs);
  }
  const change = before === 0 ? 0 : (after - before) / Math.abs(before);
  // A negative memory delta is a release, not a negative growth budget.
  const referenceValue = diagnostic && isHeap(metricPath) ? Math.max(0, before) : before;
  const allowedIncrease = (writes && !metricPath.endsWith('.logicalWriteBytes')) || (catalog && metricPath.endsWith('.renewalTx'))
    ? 0 : Math.max(referenceValue * tolerance, allowance(metricPath, diagnostic));
  const exceeds = footprintLimits.get(metricPath);
  const regression = exceeds ? exceeds(Math.round(before * 100), Math.round(after * 100))
    : exceedsAllowance(referenceValue, after, allowedIncrease);
  const precision = writes ? 0 : exceeds ? 2 : 1;
  if (diagnostic && !regression) continue;
  if (regression && !diagnostic) failed = true;
  console.log(
    metricPath.padEnd(width),
    before.toFixed(precision).padStart(10),
    after.toFixed(precision).padStart(10),
    (before === 0 && after !== 0 ? 'from zero' : `${change >= 0 ? '+' : ''}${(change * 100).toFixed(1)}%`).padStart(9),
    diagnostic ? ' WARNING' : regression ? ' REGRESSION' : '',
  );
}

// A core report merged with a baseline does not own the interactive samples.
const budget = budgetRows(interactive ? latest : { ...latest, suites: { ...latest.suites, interactive: undefined } });
if (!writes && !catalog && !footprintOnly && !logos) console.log(['', ...formatBudget(budget)].join('\n'));
if (budgetFails(budget)) failed = true;

if (failed) process.exitCode = 1;
