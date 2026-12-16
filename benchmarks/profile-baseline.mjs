import { isDeepStrictEqual } from 'node:util';
import { aggregateInteractiveRuns } from './interactive-suite.mjs';

const memoryMetrics = ['combinedPeakMiB', 'combinedRetainedMiB', 'firstCandidateMs', 'allResultsMs'];
const tvMemoryMetrics = ['peakRssMiB', 'retainedRssMiB', 'rendererHighWaterMiB',
  'heapPeakMiB', 'heapRetainedMiB', 'firstCandidateMs', 'allResultsMs'];
const writeMetrics = [
  'cacheTx', 'userTx', 'writeRequests', 'userRequests', 'metadataPuts', 'bodyPuts',
  'indexPuts', 'logicalWriteBytes', 'abortedTx', 'abortedRequests',
];
const phases = ['cold', 'warm', 'unchanged', 'renewed', 'changed'];

// Keep only the metrics, not the per-transaction trace or the heap timeline.
export function profileBaseline(section, reports, target) {
  const growth = section === 'memoryGrowth';
  const tv = target === 'webos-tv';
  const profiles = reports[0].profiles;
  if (!profiles || !Object.keys(profiles).length) throw new Error('Incomplete report: missing workload profiles');
  const labels = Object.keys(profiles);
  for (const report of reports) {
    if ((report.target ?? 'desktop-chromium') !== target) throw new Error('Report target mismatch');
    if (tv && (!report.revision || report.revision !== reports[0].revision)) {
      throw new Error('Missing or inconsistent TV build revision');
    }
    if (!isDeepStrictEqual(report.profiles, profiles)) throw new Error('Workload profile mismatch between runs');
    if (report.failures?.length || report.results?.length !== labels.length * (growth ? 1 : phases.length)) {
      throw new Error(`Incomplete ${section} report`);
    }
  }
  const metrics = !growth ? writeMetrics : tv ? tvMemoryMetrics : memoryMetrics;
  const paths = [];
  const cases = {};
  for (const label of labels) {
    if (!/^[a-z0-9-]+$/.test(label)) throw new Error(`Invalid profile label: ${label}`);
    const profile = profiles[label];
    const result = { profile, runs: reports.length };
    if (tv) {
      if (!profile.modelName || !profile.sdkVersion || !profile.appVersion || !profile.browserVersion
        || !Number.isFinite(profile.quotaBytes) || profile.quotaBytes <= 0) {
        throw new Error(`Incomplete TV profile: ${label}`);
      }
      result.revision = reports[0].revision;
      // Keep each run's starting conditions out of the workload and regression gates.
      const diagnostics = reports.map(({ results }) => {
        const row = results.find(r => r.label === label && (growth || r.phase === 'cold'));
        if (!row?.startCache && !Number.isFinite(row?.startRssMiB)) return null;
        const prior = results.slice(0, results.indexOf(row)).filter(r => growth || r.phase === 'cold');
        return {
          preceding: prior.map(r => r.label),
          startCache: row.startCache,
          startRssMiB: row.startRssMiB,
          peakRssDeltaMiB: row.peakRssDeltaMiB,
        };
      });
      if (diagnostics.some(Boolean)) result.diagnostics = diagnostics;
    }
    for (const phase of growth ? [null] : phases) {
      const name = phase ? `${label}.${phase}` : label;
      const samples = reports.map(report => {
        const row = report.results.find(r => r.label === label && (phase === null || r.phase === phase));
        if (!row || metrics.some(key => !Number.isFinite(row[key]) || row[key] < 0)) {
          throw new Error(`Incomplete ${section} sample: ${name}`);
        }
        if (growth) {
          if (!(row.cpuRate > 0) || row.programmesKept + row.dropped !== profile.programmeTotal) {
            throw new Error(`Incomplete growth sample: ${name}`);
          }
          if (row.cpuRate !== profile.cpuRate || row.liveEntries !== profile.liveEntries
            || row.movies !== profile.movies || row.series !== profile.series
            || row.programmeTotal !== profile.programmeTotal) {
            throw new Error(`Growth configuration mismatch: ${name}`);
          }
          if (result.programmesKept !== undefined && result.programmesKept !== row.programmesKept) {
            throw new Error(`Guide size mismatch between runs: ${label}`);
          }
          result.programmesKept = row.programmesKept;
          result.dropped = row.dropped;
        }
        return Object.fromEntries(metrics.map(key => [key, row[key]]));
      });
      const summary = aggregateInteractiveRuns(samples);
      // One unexpected write must not disappear behind two zero-write runs.
      const values = Object.fromEntries(metrics.map(key => [key, growth ? summary[key].p50 : summary[key].max]));
      if (!growth) result[phase] = values;
      else if (tv) Object.assign(result, values, {
        maxPeakRssMiB: summary.peakRssMiB.max, maxHighWaterMiB: summary.rendererHighWaterMiB.max,
      });
      else Object.assign(result, values, { maxPeakMiB: summary.combinedPeakMiB.max });
      // Reloads share a renderer: its lifetime high water is not a per-case cost.
      for (const key of metrics) {
        if (key !== 'rendererHighWaterMiB') paths.push(`${section}.${name}.${key}`);
      }
    }
    cases[label] = result;
  }
  return { cases, paths };
}
