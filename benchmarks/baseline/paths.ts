import { includesFlow, INTERACTIVE_FLOWS } from '../fixtures/interactive.ts';
import type { Phase } from '../shared/phases.ts';

function coreScene(path: string): Phase {
  const [area, metric, field] = path.split('.');
  switch (area) {
    case 'startup': return metric === 'hoverFrameMs' ? 'hover' : 'startup';
    case 'epg': return metric === 'timeline' ? 'timeline' : 'navigation';
    case 'groups': case 'parental': case 'coldLoad': return area;
    case 'search': return field === 'settled' ? 'settledSearch' : metric === 'm3u' ? 'm3uSearch' : 'navigation';
    case 'parsers':
      if (metric === 'xmltvPipeline') return 'xmltv';
      if (metric === 'xmltvCatalog' || metric === 'derivedIndexes') return metric;
      return 'rawParsers';
    case 'memory':
      if (metric === 'afterLeave') return 'afterLeave';
      return metric.startsWith('largePlaylist') ? 'largePlaylist' : 'reopen';
    default: return 'navigation';
  }
}

export function scenePaths(paths: string[], selection: string[], afterLeave: boolean) {
  return paths.filter(path => afterLeave ? selection.includes(path.split('.')[2])
    : selection.includes(coreScene(path)) || selection.some(name => name.includes('.') && path.startsWith(`${name}.`)));
}

export function interactivePaths(config: {
  networks: string[]; flows?: string[]; warmNetwork?: string; networkedWarmFlows?: string[];
} | undefined, paths: string[]) {
  const selected = paths.filter(path => !config?.flows || config.flows.includes(path.split('.')[0]));
  return (config?.networks ?? []).flatMap(network => selected
    .filter(path => includesFlow(network, path.split('.')[0], config?.warmNetwork, config?.networkedWarmFlows))
    .map(path => `interactive.${network}.${path}.p50`));
}

export const interactiveMetrics = [
  ...INTERACTIVE_FLOWS.flatMap(flow => [
    `${flow}.live.appInteractiveMs`, `${flow}.heap.totalPeakMiB`, `${flow}.heap.totalRetainedMiB`,
  ]),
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

// What each view the user left still holds back on Live: the page heap, the
// Worker heaps, and the Workers still running.
const leaveScenarios = ['phone', 'catalogs', 'search', 'guide'];
export const afterLeaveMetricPaths = leaveScenarios.flatMap(scenario =>
  ['pageRetainedMiB', 'workerRetainedMiB', 'workersAfter'].map(field =>
    `memory.afterLeave.${scenario}.${field}`));

export const launchMetrics = ['startup.readyMs', 'coldLoad.readyMs', 'groups.startupMs'];
const playlists = ['memory.largePlaylist', 'memory.largePlaylistFiltered'];

export const performanceMetricPaths = [
  ...launchMetrics,
  'startup.hoverFrameMs',
  'startup.settle.maxLongTaskMs',
  'parsers.m3u.durationMs',
  'parsers.xmltv.durationMs',
  'memory.usedHeapMiB',
  ...playlists.flatMap(prefix => [`${prefix}.peakHeapMiB`, `${prefix}.retainedHeapMiB`]),
  'memory.largePlaylistRefresh.loadedHeapMiB',
  'memory.largePlaylistRefresh.peakHeapMiB',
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
  'groups.customOrderColdMs',
  'groups.customOrderWarmMs',
  'groups.customOrderChangedMs',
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

// High-variance timings and implementation details help explain a regression
// but should not make an otherwise healthy run fail.
export const leaveDiagnostics = leaveScenarios.flatMap(scenario =>
  ['pageHeldMiB', 'workerHeldMiB', 'workersHeld'].map(field => `memory.afterLeave.${scenario}.${field}`));

export const coreDiagnostics = [
  'startup.settle.settledMs', 'startup.settle.longTaskTotalMs', 'startup.rendered',
  'coldLoad.rendered', 'groups.totalMs', 'nodes', 'longTasks.count', 'longTasks.totalMs', 'longTasks.maxMs',
  'stress.maxEventLoopGapMs', 'sidebar.openMs', 'epg.openMs', 'epg.timeline.openMs',
  'movies.openMs', 'movies.gridLoadMs', 'series.openMs', 'series.gridLoadMs', 'series.detailLoadMs',
  'parsers.xmltvCatalog.unfiltered.durationMs', 'parsers.xmltvCatalog.filtered.retainedBytes',
  'parsers.xmltvCatalog.unfiltered.retainedBytes', 'parsers.xmltvPipeline.peakMemoryMiB',
  'parsers.xmltvPipeline.peakRssMiB', 'parsers.xmltvPipeline.peakV8HeapMiB',
  'memory.retained.growthMiB', 'memory.rssMiB', 'memory.highWaterMiB',
  'memory.largePlaylistRefresh.peakRssMiB', 'memory.largePlaylistRefresh.rssGrowthMiB',
  ...playlists.flatMap(prefix =>
    ['playlistDurationMs', 'peakRssMiB', 'retainedRssMiB', 'peakRendererProcesses'].map(field => `${prefix}.${field}`)),
  ...['channelList', 'recentlyWatched', 'sidebar', 'movies', 'series', 'series.episodes',
    'groups.channelList', 'groups.sidebar', 'groups.epg'].map(view => `${view}.rendered`),
  ...performanceMetricPaths.filter(path => path.endsWith('.frame.p95'))
    .map(path => path.replace(/frame\.p95$/, 'framesOver50Ms')),
  ...['xtream', 'm3u'].flatMap(source => [
    `search.${source}.initialOpenMs`,
    ...['indexBuild', 'indexBuildWarm'].flatMap(stage =>
      ['readyMs', 'longTaskCount', 'longTaskMaxMs'].map(field => `search.${source}.${stage}.${field}`)),
  ]),
  ...leaveDiagnostics,
];

export function coreUnsupported(suites: object) {
  return [...performanceMetricPaths, ...coreDiagnostics].filter(path => {
    if (!/longTask|rss(?:Growth)?MiB$|highWaterMiB$/i.test(path)) return false;
    const value = path.split('.').reduce<unknown>((node, key) =>
      node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined, suites);
    return value === null;
  });
}

export const interactiveDiagnostics = INTERACTIVE_FLOWS.flatMap(flow => [
  'live.appVisibleMs', 'live.visibleMs', 'live.loadedMs', 'live.loading.longTaskTotalMs',
  'heap.peakMiB', 'heap.workerPeakMiB', 'heap.workerRetainedMiB',
  'work.main.beforeReadyMs', 'work.worker.beforeReadyMs', 'work.worker.criticalMs',
  ...(flow.startsWith('search') ? ['search.indexReadyFromOpenMs', 'search.broadQueryMs', 'search.noMatchQueryMs'] : []),
].map(field => `${flow}.${field}`));
