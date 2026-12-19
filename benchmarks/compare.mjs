import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { budgetFails, budgetRows, formatBudget } from './memory-budget.mjs';
import { selectedGrowthCases } from './memory-growth-suite.mjs';
import { profileBaseline } from './profile-baseline.mjs';

const root = process.cwd();
const tv = process.argv.includes('--tv');
const interactive = process.argv.includes('--interactive');
// BENCHMARK_AFTER_LEAVE_ONLY=1 writes after-leave-latest.json, gated against
// and merged into only the memory.afterLeave part of baseline.json.
const afterLeave = process.argv.includes('--after-leave');
const growth = process.argv.includes('--growth') || !!process.env.BENCHMARK_MEMORY_GROWTH;
const writes = process.argv.includes('--cache-writes') || !!process.env.BENCHMARK_CACHE_WRITES;
const catalog = process.argv.includes('--catalog') || process.env.BENCHMARK_CATALOG_ONLY === '1';
if (catalog && (tv || interactive || afterLeave || growth || writes)) {
  throw new Error('Compare the desktop catalog benchmark separately');
}
if ((growth || writes) && (interactive || afterLeave || (growth && writes))) {
  throw new Error('Compare growth and cache writes separately from other suites');
}
const section = growth ? 'memoryGrowth' : writes ? 'cacheWrites' : catalog ? 'catalog' : null;
if (afterLeave && (tv || interactive)) {
  throw new Error('--after-leave compares a desktop after-leave-only run');
}
// BENCHMARK_INTERACTIVE_ONLY=1 writes interactive-latest.json, which is gated
// against, and updates, only the interactive part of baseline.json; the full
// run leaves that part alone.
const profilePrefix = tv ? 'tv-' : '';
const latestPrefix = growth ? `${profilePrefix}growth-` : writes ? `${profilePrefix}cache-writes-`
  : catalog ? 'catalog-' : interactive ? 'interactive-' : afterLeave ? 'after-leave-' : profilePrefix;
const latestPath = path.join(root, 'test-output', 'benchmarks', `${latestPrefix}latest.json`);
const baselinePath = path.join(root, 'benchmarks', `${tv ? 'tv-' : ''}baseline.json`);
const update = process.argv.includes('--update');
const tolerance = Number(process.env.BENCHMARK_TOLERANCE ?? '0.15');
const absoluteToleranceMs = Number(process.env.BENCHMARK_ABSOLUTE_TOLERANCE_MS ?? '3');
const frameToleranceMs = Number(process.env.BENCHMARK_FRAME_TOLERANCE_MS ?? '17');
const interactiveAbsoluteToleranceMs = Number(
  process.env.BENCHMARK_INTERACTIVE_ABSOLUTE_TOLERANCE_MS ?? '100',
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

const interactiveMetrics = [
  'm3u.live.interactiveMs',
  'm3u.live.afterReady.keyLatencyP95Ms',
  'm3u.live.afterReady.maxLongTaskMs',
  'm3u.heap.retainedMiB',
  'm3u.work.projectedReadyMs',
  'm3uWarm.live.interactiveMs',
  'm3uWarm.live.afterReady.keyLatencyP95Ms',
  'm3uWarm.live.afterReady.maxLongTaskMs',
  'm3uWarm.heap.retainedMiB',
  'xtreamMovies.live.interactiveMs',
  'xtreamMovies.movies.interactiveMs',
  'xtreamMovies.movies.afterReady.keyLatencyP95Ms',
  'xtreamMovies.movies.afterReady.maxLongTaskMs',
  'xtreamMovies.heap.retainedMiB',
  'xtreamMovies.work.projectedReadyMs',
  'xtreamMoviesWarm.live.interactiveMs',
  'xtreamMoviesWarm.movies.interactiveMs',
  'xtreamMoviesWarm.movies.afterReady.keyLatencyP95Ms',
  'xtreamMoviesWarm.movies.afterReady.maxLongTaskMs',
  'xtreamMoviesWarm.heap.retainedMiB',
  'searchCold.search.inputReadyMs',
  'searchCold.search.firstCandidateMs',
  'searchCold.search.allResultsMs',
  'searchSteady.search.inputReadyMs',
  'searchSteady.search.firstCandidateMs',
  'searchSteady.search.allResultsMs',
  'searchSteadyWarm.search.inputReadyMs',
  'searchSteadyWarm.search.firstCandidateMs',
  'searchSteadyWarm.search.allResultsMs',
  'm3u.idb.reads',
  'm3u.idb.commits',
  'xtreamMovies.idb.reads',
  'xtreamMovies.idb.commits',
  'searchCold.idb.readsPerCatalogRequest',
  'searchCold.idb.commitsPerCatalogRequest',
];
// IndexedDB operation counts are deterministic, so they get a tight floor
// instead of the millisecond allowance.
const countAllowance = 1;
// Retained heap after a forced GC moves by a few MiB between runs.
const heapAllowanceMiB = 8;
// Every Worker left running after a view is left is one too many: the count
// allowance of one would let a Worker that never exits pass.
const workerCountAllowance = 0;
const isInteractive = metricPath => metricPath.startsWith('interactive.');
const isAfterLeave = metricPath => metricPath.startsWith('memory.afterLeave.');
const isCount = metricPath => isInteractive(metricPath) && metricPath.includes('.idb.');
const isWorkerCount = metricPath => isAfterLeave(metricPath) && metricPath.endsWith('.workersAfter');
const isHeap = metricPath => (isInteractive(metricPath) && metricPath.includes('.heap.'))
  || (isAfterLeave(metricPath) && metricPath.endsWith('RetainedMiB'))
  || metricPath.endsWith('.heapGrowthMiB')
  || metricPath.endsWith('.firstRefreshHeapDeltaMiB');
// A frame time moves in whole frames, so one missed vsync is not a regression.
const isFrame = metricPath => !isInteractive(metricPath)
  && /\.frame\.|FrameMs$|FrameGapMs$/.test(metricPath);
// Cold launches jitter by tens of milliseconds, so a 3ms floor would be noise.
const allowance = metricPath => {
  if (catalog) return metricPath.endsWith('MiB') ? heapAllowanceMiB : 0;
  if (growth) return metricPath.endsWith('MiB') ? heapAllowanceMiB : interactiveAbsoluteToleranceMs;
  if (writes) return 0;
  if (isCount(metricPath)) return countAllowance;
  if (isWorkerCount(metricPath)) return workerCountAllowance;
  if (isHeap(metricPath)) return heapAllowanceMiB;
  if (isFrame(metricPath)) return frameToleranceMs;
  return isInteractive(metricPath) ? interactiveAbsoluteToleranceMs : absoluteToleranceMs;
};

// What each view the user left still holds back on Live: the page heap, the
// Worker heaps, and the Workers still running.
const afterLeaveMetricPaths = ['phone', 'catalogs', 'search', 'guide'].flatMap(scenario =>
  ['pageRetainedMiB', 'workerRetainedMiB', 'workersAfter'].map(field =>
    `memory.afterLeave.${scenario}.${field}`));

const performanceMetricPaths = [
  'startup.hoverFrameMs',
  'startup.settle.maxLongTaskMs',
  'memory.largePlaylist.readyMs',
  'memory.largePlaylistFiltered.readyMs',
  // Heap left by automatic refreshes: from the loaded list to the first
  // refresh, which a single stale list kept shows, and from the first
  // refresh to the last, which a list kept every round shows.
  'memory.largePlaylistRefresh.firstRefreshHeapDeltaMiB',
  'memory.largePlaylistRefresh.heapGrowthMiB',
  ...afterLeaveMetricPaths,
  'parsers.derivedIndexes.durationMs',
  'channelList.navigation.p95',
  'channelList.navigation.frame.p95',
  'recentlyWatched.navigation.p95',
  'recentlyWatched.navigation.frame.p95',
  'sidebar.navigation.p95',
  'sidebar.navigation.frame.p95',
  'sidebar.logoReveal.frame.p50',
  'parsers.xmltvCatalog.filtered.durationMs',
  'parsers.xmltvPipeline.durationMs',
  'parsers.xmltvPipeline.maxFrameGapMs',
  'epg.firstFrameMs',
  'epg.maxLongTaskMs',
  'epg.channelList.p95',
  'epg.channelList.frame.p95',
  'epg.programList.p95',
  'epg.programList.frame.p95',
  'epg.timeline.firstFrameMs',
  'epg.timeline.maxLongTaskMs',
  ...[
    'rows.inPage',
    'rows.scrollDown',
    'rows.scrollUp',
    'programmes.inPage',
    'programmes.pageRight',
    'programmes.pageLeft',
    'channelDown',
    'channelUp',
    'now',
  ].flatMap(keys => [`epg.timeline.${keys}.p95`, `epg.timeline.${keys}.frame.p95`]),
  // A node count, gated by the same allowance, so a pool that stops recycling shows.
  'epg.timeline.nodes',
  'movies.navigation.p95',
  'movies.navigation.frame.p95',
  'series.navigation.p95',
  'series.navigation.frame.p95',
  'series.episodes.navigation.p95',
  'series.episodes.navigation.frame.p95',
  'groups.channelList.navigation.p95',
  'groups.channelList.navigation.frame.p95',
  'groups.sidebar.navigation.p95',
  'groups.sidebar.navigation.frame.p95',
  'groups.epg.navigation.p95',
  'groups.epg.navigation.frame.p95',
  'search.xtream.open.p50',
  'search.xtream.indexBuild.maxFrameGapMs',
  'search.xtream.indexBuild.longTaskTotalMs',
  'search.xtream.indexBuild.postMs',
  'search.xtream.indexBuildWarm.maxFrameGapMs',
  'search.xtream.indexBuildWarm.longTaskTotalMs',
  'search.xtream.queries.channelsBroad.p50',
  'search.xtream.queries.channelsSparse.p50',
  'search.xtream.queries.moviesBroad.p50',
  'search.xtream.queries.moviesSparse.p50',
  'search.xtream.queries.programsBroad.p50',
  'search.xtream.queries.programsSparse.p50',
  'search.xtream.queries.noMatch.p50',
  'search.m3u.open.p50',
  'search.m3u.indexBuild.maxFrameGapMs',
  'search.m3u.indexBuild.longTaskTotalMs',
  'search.m3u.indexBuild.postMs',
  'search.m3u.indexBuildWarm.maxFrameGapMs',
  'search.m3u.indexBuildWarm.longTaskTotalMs',
  'search.m3u.queries.channelsBroad.p50',
  'search.m3u.queries.channelsSparse.p50',
  'search.m3u.queries.programsBroad.p50',
  'search.m3u.queries.programsSparse.p50',
  'search.m3u.queries.noMatch.p50',
  ...['xtream', 'm3u'].flatMap(source =>
    ['shorka', 'football'].map(query => `search.${source}.settled.${query}.p50`)),
  'interactions.groupSwitching.p95',
  'parental.live.navigation.p95',
  'parental.live.navigation.frame.p95',
  'parental.live.groupNavigation.p95',
  'parental.live.groupNavigation.frame.p95',
  'parental.live.toggle.handlerMs',
  'parental.vod.open.readyMs',
  'parental.vod.itemsSelect.readyMs',
  'parental.vod.navigation.p95',
  'parental.vod.navigation.frame.p95',
  'parental.vod.groupNavigation.p95',
  'parental.vod.groupNavigation.frame.p95',
  'parental.vod.toggle.handlerMs',
];

function metric(report, metricPath) {
  let value = report.suites;
  for (const part of metricPath.split('.')) value = value?.[part];
  return typeof value === 'number' ? value : null;
}

const readReport = async file => JSON.parse(await readFile(file, 'utf8'));
const inputs = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
if (inputs.length && !section) {
  throw new Error('Saved report paths require --growth or --cache-writes or --catalog');
}
const profileTarget = tv ? 'webos-tv' : 'desktop-chromium';
const profiles = section ? profileBaseline(section, await Promise.all(
  (inputs.length ? inputs : [latestPath]).map(readReport),
), profileTarget) : null;
const selection = process.env.BENCHMARK_MEMORY_GROWTH || process.env.BENCHMARK_CACHE_WRITES;
if (profiles && selection) {
  const requested = selectedGrowthCases(selection).map(point => point.label);
  if (!isDeepStrictEqual(requested.sort(), Object.keys(profiles.cases).sort())) {
    throw new Error(`Profile selection mismatch: expected ${selection}`);
  }
}
const latest = profiles ? { target: profileTarget, suites: { [section]: profiles.cases } } : await readReport(latestPath);
// A TV run limited by BENCHMARK_TV_SUITES lists its suites in partialSuites.
const partialSuites = Array.isArray(latest.partialSuites) ? latest.partialSuites : null;
const interactiveMetricPaths = (latest.interactive?.networks ?? []).flatMap((network) =>
  interactiveMetrics.map((metricPath) => `interactive.${network}.${metricPath}.p50`));
// A run limited to some scenarios (BENCHMARK_AFTER_LEAVE_SCENARIOS) gates those.
const metricPaths = profiles ? profiles.paths : interactive ? interactiveMetricPaths
  : afterLeave ? afterLeaveMetricPaths.filter(metricPath =>
    latest.suites?.memory?.afterLeave?.[metricPath.split('.')[2]])
    : performanceMetricPaths;
if (update && partialSuites) {
  throw new Error(
    `The latest report ran only ${partialSuites.join(',')}; `
      + 'update the baseline from a run of every suite (unset BENCHMARK_TV_SUITES)',
  );
}
const reference = profiles ? await readReport(baselinePath) : null;
if (profiles && reference.target !== profileTarget) throw new Error(`Expected a ${profileTarget} baseline`);
if (profiles && tv) {
  for (const [label, { profile }] of Object.entries(profiles.cases)) {
    const model = reference[section]?.[label]?.profile?.modelName ?? reference.device?.modelName;
    if (profile.modelName !== model) throw new Error(`TV model mismatch: ${label}`);
  }
}
if (update) {
  let report = latest;
  if (profiles) {
    report = reference;
    report[section] = { ...report[section], ...profiles.cases };
  } else if (interactive) {
    report = JSON.parse(await readFile(baselinePath, 'utf8'));
    report.interactive = latest.interactive;
    report.suites.interactive = latest.suites.interactive;
  } else if (afterLeave) {
    report = JSON.parse(await readFile(baselinePath, 'utf8'));
    // A run limited to some scenarios keeps the others' baselines.
    report.suites.memory = {
      ...report.suites.memory,
      afterLeave: { ...report.suites.memory?.afterLeave, ...latest.suites.memory.afterLeave },
    };
  } else {
    const previous = JSON.parse(await readFile(baselinePath, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '{}';
      throw error;
    }));
    if (!tv && previous.interactive) {
      report = {
        ...latest,
        interactive: previous.interactive,
        suites: { ...latest.suites, interactive: previous.suites.interactive },
      };
    }
    // Render traces run separately, with their own build and workload metadata.
    if (previous.render) report.render = previous.render;
    if (previous.memoryGrowth) report.memoryGrowth = previous.memoryGrowth;
    if (previous.cacheWrites) report.cacheWrites = previous.cacheWrites;
    if (previous.catalog) report.catalog = previous.catalog;
  }
  await mkdir(path.dirname(baselinePath), { recursive: true });
  await writeFile(baselinePath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Updated ${path.relative(root, baselinePath)}`);
  process.exit(0);
}

function tvContext(runs) {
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

const baseline = profiles ? { target: profileTarget, suites: { [section]: reference[section] } } : await readReport(baselinePath);
if (profiles) {
  for (const [label, current] of Object.entries(profiles.cases)) {
    const previous = reference[section]?.[label];
    if (!previous) throw new Error(`Missing ${section} baseline for ${label}`);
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
// A baseline recorded before the interactive suite existed reports it as new.
if (interactive && baseline.interactive
  && JSON.stringify(baseline.interactive) !== JSON.stringify(latest.interactive)) {
  throw new Error(
    `Interactive configuration mismatch: baseline=${JSON.stringify(baseline.interactive)}, `
      + `latest=${JSON.stringify(latest.interactive)}`,
  );
}
if (!interactive && baseline.scale !== latest.scale) {
  throw new Error(`Benchmark scale mismatch: baseline=${baseline.scale}, latest=${latest.scale}`);
}
if (!interactive && baseline.cpuRate !== latest.cpuRate) {
  throw new Error(`CPU rate mismatch: baseline=${baseline.cpuRate}, latest=${latest.cpuRate}`);
}
const compatibilityFields = profiles ? [] : interactive
  ? ['version']
  : [
    'version',
    'browser',
    'keySamples',
    'querySamples',
    ...(tv ? ['appVersion', 'device'] : []),
  ];
for (const field of compatibilityFields) {
  if (JSON.stringify(baseline[field]) !== JSON.stringify(latest[field])) {
    throw new Error(
      `Benchmark ${field} mismatch: baseline=${JSON.stringify(baseline[field])}, `
        + `latest=${JSON.stringify(latest[field])}`,
    );
  }
}

// Heap growth scales with the playlist and the rounds it is measured over.
const refreshShape = report => report.suites?.memory?.largePlaylistRefresh;
if (!interactive && refreshShape(baseline) && refreshShape(latest)) {
  for (const field of ['rounds', 'liveEntries', 'totalEntries', 'playlistBytes']) {
    const before = refreshShape(baseline)[field];
    const after = refreshShape(latest)[field];
    if (before !== after) {
      throw new Error(
        `memory.largePlaylistRefresh ${field} mismatch: baseline=${JSON.stringify(before)}, `
          + `latest=${JSON.stringify(after)}`,
      );
    }
  }
}

// The guide scenario's heap scales with its guide.
const guideShape = report => report.suites?.memory?.afterLeave?.guide;
if (!interactive && guideShape(baseline) && guideShape(latest)) {
  for (const field of ['channels', 'programmes', 'offsetMinutes']) {
    const before = guideShape(baseline)[field];
    const after = guideShape(latest)[field];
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
console.log(`Allowed regression: ${(tolerance * 100).toFixed(0)}%`);
if (writes) {
  console.log('Write counts cannot increase; tolerance applies only to logical bytes.');
} else if (growth) {
  console.log(`Minimum allowances: ${heapAllowanceMiB} MiB for memory, ${interactiveAbsoluteToleranceMs}ms for Search`);
} else {
  console.log(`Minimum absolute allowance: ${absoluteToleranceMs.toFixed(1)}ms`);
  console.log(`Minimum frame allowance: ${frameToleranceMs.toFixed(1)}ms`);
}
if (interactiveMetricPaths.length) {
  console.log(`Minimum interactive allowance: ${interactiveAbsoluteToleranceMs.toFixed(1)}ms`);
}
const width = interactiveMetricPaths.length || profiles ? 70 : 40;
console.log('metric'.padEnd(width), 'baseline'.padStart(10), 'latest'.padStart(10), 'change'.padStart(9));
for (const metricPath of metricPaths) {
  const before = metric(baseline, metricPath);
  const after = metric(latest, metricPath);
  // Some metrics exist only in some modes, such as the worker projection.
  if (before === null && after === null) continue;
  if (!profiles && before === null && after !== null) {
    // A metric added after the baseline was recorded is reported, not gated.
    console.log(metricPath.padEnd(width), 'new'.padStart(10), after.toFixed(1).padStart(10));
    continue;
  }
  // A partial run gates only the metrics it measured.
  if (partialSuites && after === null) continue;
  if (before === null || after === null) {
    console.error(`Missing metric: ${metricPath}`);
    failed = true;
    continue;
  }
  const change = before === 0 ? 0 : (after - before) / Math.abs(before);
  const allowedIncrease = (writes && !metricPath.endsWith('.logicalWriteBytes')) || (catalog && metricPath.endsWith('.renewalTx'))
    ? 0 : Math.max(before * tolerance, allowance(metricPath));
  const regression = after - before > allowedIncrease;
  if (regression) failed = true;
  console.log(
    metricPath.padEnd(width),
    before.toFixed(writes ? 0 : 1).padStart(10),
    after.toFixed(writes ? 0 : 1).padStart(10),
    (before === 0 && after !== 0 ? 'from zero' : `${change >= 0 ? '+' : ''}${(change * 100).toFixed(1)}%`).padStart(9),
    regression ? ' REGRESSION' : '',
  );
}

// A plain desktop run has no interactive phase; one merged from a baseline is not this run's.
const budget = budgetRows(tv || interactive
  ? latest
  : { ...latest, suites: { ...latest.suites, interactive: undefined } });
if (!writes && !catalog) console.log(['', ...formatBudget(budget)].join('\n'));
if (budgetFails(budget)) failed = true;

if (failed) process.exitCode = 1;
