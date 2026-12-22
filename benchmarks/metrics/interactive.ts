import { type InteractiveProbeRaw } from '../probes/interactive.ts';
import { interactiveBaseFlow } from '../fixtures/interactive.ts';
import { summarizeWorkerWork } from '../driver/worker-observer.ts';


// Turns one run's raw marks into the metrics it reports, all in milliseconds
// from navigation start unless named as a latency. The app metrics come from
// a separate launch, `appRaw`.
export function summarizeInteractiveRun(raw: InteractiveProbeRaw, appRaw?: InteractiveProbeRaw) {
  if (raw.error) throw new Error(`Interactive ${raw.flow} run failed: ${raw.error}`);
  if (appRaw?.error) throw new Error(`Interactive ${raw.flow} app run failed: ${appRaw.error}`);
  const m = raw.marks;
  const a = appRaw?.marks;
  const flow = interactiveBaseFlow(raw.flow);
  const round = (value: number) => Math.round(value * 10) / 10;
  const within = (from: number, to: number) => {
    let maxGap = 0;
    for (const [start, gap] of raw.gaps) {
      if (start + gap > from && start < to) maxGap = Math.max(maxGap, gap);
    }
    let longest = 0;
    let total = 0;
    for (const [start, duration] of raw.longTasks) {
      if (start + duration > from && start < to) {
        longest = Math.max(longest, duration);
        total += duration;
      }
    }
    return { maxFrameGapMs: round(maxGap), maxLongTaskMs: round(longest), longTaskTotalMs: round(total) };
  };
  // From the first interaction until background work went quiet.
  const afterReady = () => {
    const latencies = raw.keyLatencies.slice().sort((a, b) => a - b);
    const pick = (fraction: number) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * fraction))];
    return {
      durationMs: round(m.keysEnd - m.keysStart),
      settled: m.settled === 1,
      keys: latencies.length,
      keyLatencyP95Ms: latencies.length ? round(pick(0.95)) : null,
      keyLatencyMaxMs: latencies.length ? round(latencies[latencies.length - 1]) : null,
      ...within(m.keysStart, m.keysEnd),
    };
  };
  const live = {
    ...(a ? {
      appVisibleMs: round(a.appVisible),
      appInteractiveMs: round(a.appInteractive),
      appKeyLatencyMs: round(a.appInteractive - a.appInteractiveKeyAt),
    } : {}),
    visibleMs: round(m.liveVisible),
    interactiveMs: round(m.liveInteractive),
    keyLatencyMs: round(m.liveInteractive - m.liveInteractiveKeyAt),
    loading: within(0, m.liveVisible),
    loadedMs: raw.events?.['playlist.load.completed']
      ? round(raw.events['playlist.load.completed'].first)
      : null,
    channels: raw.channels,
    ...(flow === 'm3u' && { afterReady: afterReady() }),
  };
  const movies = flow === 'xtreamMovies' && {
    visibleMs: round(m.moviesVisible - m.moviesClickAt),
    interactiveMs: round(m.moviesInteractive - m.moviesClickAt),
    keyLatencyMs: round(m.moviesInteractive - m.moviesInteractiveKeyAt),
    fromLaunchMs: round(m.moviesInteractive),
    loading: within(m.moviesClickAt, m.moviesVisible),
    afterReady: afterReady(),
  };
  const indexReady = raw.events['search.index.ready'];
  const partial = raw.events['xtream.catalog.partial'];
  const search = (flow === 'searchCold' || flow === 'searchSteady') && {
    settled: flow === 'searchSteady' ? m.settled === 1 : undefined,
    inputReadyMs: round(m.searchInputReady - m.searchClickAt),
    inputEchoMs: round(m.firstCandidateEcho - m.firstCandidateTypedAt),
    firstCandidateMs: round(m.firstCandidate - m.firstCandidateTypedAt),
    firstCandidateFromOpenMs: round(m.firstCandidate - m.searchClickAt),
    fromLaunchMs: round(m.firstCandidate),
    allResultsMs: round(m.allResults - m.firstCandidateTypedAt),
    indexReadyFromOpenMs: indexReady ? round(indexReady.last - m.searchClickAt) : null,
    broadQueryMs: round(m.broadQuery - m.broadQueryTypedAt),
    noMatchQueryMs: round(m.noMatchQuery - m.noMatchQueryTypedAt),
    typing: within(m.firstCandidateTypedAt, m.firstCandidate),
    partialCatalogs: partial ? partial.count : 0,
    hits: raw.hits,
  };
  return {
    flow: raw.flow, live,
    ...(raw.idb && { idb: { ...raw.idb } }),
    ...(raw.heap && { heap: { ...raw.heap } }),
    ...(movies && { movies }),
    ...(raw.workerBusy && { work: summarizeWork(raw, within) }),
    ...(search && { search }),
  };
}

// Where the CPU went: the main thread's long tasks and the worker's sampled
// CPU, before the user could first act and from then until the run ended.
function summarizeWork(raw: InteractiveProbeRaw, within: (from: number, to: number) => { longTaskTotalMs: number }) {
  const m = raw.marks;
  const flow = interactiveBaseFlow(raw.flow);
  const readyMs = flow === 'm3u'
    ? m.liveInteractive
    : flow === 'xtreamMovies' ? m.moviesInteractive : m.firstCandidate;
  const endMs = m.keysEnd ?? m.noMatchQuery ?? readyMs;
  const worker = summarizeWorkerWork({
    busy: raw.workerBusy!,
    tasks: raw.workerTasks,
    longTasks: raw.longTasks,
    readyMs,
    endMs,
  });
  // An unthrottled worker ran its critical-path CPU at desktop speed; on the
  // device each of those milliseconds takes the page's rate.
  const rate = raw.workerCpu?.rate ?? 1;
  const projectedDelayMs = raw.workerCpu && !raw.workerCpu.throttled && rate > 1
    ? Math.round(worker.criticalMs * (rate - 1))
    : null;
  return {
    readyMs: Math.round(readyMs),
    main: {
      beforeReadyMs: within(0, readyMs).longTaskTotalMs,
      afterReadyMs: within(readyMs, endMs).longTaskTotalMs,
    },
    worker: {
      beforeReadyMs: worker.beforeReadyMs,
      afterReadyMs: worker.afterReadyMs,
      criticalMs: worker.criticalMs,
      ...(raw.workerCpu && {
        cpuMs: Math.round(raw.workerCpu.cpuMs),
        // How much the throttle stretched the worker's CPU; the page's rate
        // is the target.
        throttle: raw.workerCpu.cpuMs
          ? Math.round((raw.workerCpu.cpuMs + raw.workerCpu.pausedMs) / raw.workerCpu.cpuMs * 10) / 10
          : null,
      }),
      ...(projectedDelayMs !== null && { projectedDelayMs }),
    },
    ...(projectedDelayMs !== null && { projectedReadyMs: Math.round(readyMs + projectedDelayMs) }),
    workerTasks: worker.tasks,
  };
}
