import { isDeepStrictEqual } from 'node:util';
import { assertGuideCoverage } from '../fixtures/profiles.ts';
import { aggregateInteractiveRuns } from '../metrics/statistics.ts';
import { checkHost, compareHosts, type DesktopHost } from '../metrics/desktop-host.ts';
import { writePhases as phases, type WritePhase as Phase } from '../suites/cache-writes.ts';

const optionalMemory = ['combinedPeakMiB', 'combinedRetainedMiB', 'peakRssMiB', 'retainedRssMiB'] as const;
const memoryMetrics = ['heapPeakMiB', 'heapRetainedMiB', ...optionalMemory, 'firstCandidateMs', 'allResultsMs'] as const;
const guideMetrics = ['visibleTokenBytes', 'longQueryScoreBytes', 'ask1000Ms'] as const;
// Cold opening and scrolling remain diagnostics in the raw report.
const catalogMetrics = ['warmMiB', 'renewalTx'] as const;
const writeMetrics = [
  'cacheTx', 'userTx', 'writeRequests', 'userRequests', 'metadataPuts', 'bodyPuts',
  'indexPuts', 'logicalWriteBytes', 'abortedTx', 'abortedRequests',
] as const;

type Metric = (typeof memoryMetrics | typeof guideMetrics | typeof writeMetrics | typeof catalogMetrics)[number];
type NullableMetric = typeof optionalMemory[number] | 'warmMiB';
type Measurements = Partial<Record<Exclude<Metric, NullableMetric>, number> & Record<NullableMetric, number | null>>;
type Section = 'memoryGrowth' | 'cacheWrites' | 'catalog';

interface Workload {
  cpuRate?: number;
  liveEntries?: number;
  movies?: number;
  series?: number;
  programmeTotal?: number;
  epgChannels?: number;
  epgProgrammes?: number;
  categories?: number;
  modelName?: string;
  sdkVersion?: string;
  screen?: string;
  appVersion?: string;
  browserVersion?: string;
  quotaBytes?: number;
}

interface Diagnostic {
  preceding: string[];
  startCache?: { bytes: number; entries: number };
  startRssMiB?: number;
  peakRssDeltaMiB?: number;
}

interface Sample extends Measurements, Omit<Diagnostic, 'preceding'>,
  Pick<Workload, 'cpuRate' | 'liveEntries' | 'movies' | 'series' | 'programmeTotal'> {
  label: string;
  unsupported?: string[];
  rendererHighWaterMiB?: number | null;
  coldMiB?: number | null;
  jumpMiB?: number | null;
  phase?: Phase;
  renewed?: number;
  programmesKept?: number;
  indexedProgrammes?: number | null;
  dropped?: number;
}

export interface ProfileReport {
  host?: DesktopHost;
  profiles: Record<string, Workload>;
  target: string;
  revision?: string;
  unsupported?: string[];
  failures?: unknown[];
  results: Sample[];
}

interface ProfileCase extends Measurements, Partial<Record<Phase, Record<string, number>>> {
  hosts?: DesktopHost[];
  profile: Workload;
  runs: number;
  unsupported?: string[];
  revision?: string;
  diagnostics?: (Diagnostic | null)[];
  programmesKept?: number;
  indexedProgrammes?: number | null;
  dropped?: number;
  maxPeakMiB?: number;
  maxPeakRssMiB?: number;
  maxHighWaterMiB?: number;
}

function checkUnsupported(declared: string[] | undefined, expected: string[], name: string) {
  if (!Array.isArray(declared) || declared.length !== expected.length || !expected.every(key => declared.includes(key))) {
    throw new Error(`Incomplete or invalid unsupported metrics: ${name}`);
  }
}

export function assertProfileSupport(section: Section, label: string, previous: ProfileCase, current: ProfileCase) {
  if (section === 'cacheWrites') return;
  if (section === 'memoryGrowth') assertGuideCoverage(label, previous.profile, previous);
  const name = `${section}.${label}`;
  const optional = section === 'memoryGrowth' ? optionalMemory : ['warmMiB'] as const;
  const missing = optional.filter(key => previous[key] === null);
  checkUnsupported(section === 'catalog' ? previous.unsupported ?? [] : previous.unsupported, missing, name);
  if (!isDeepStrictEqual(missing, current.unsupported ?? [])) {
    throw new Error(`Metric support mismatch with baseline: ${name}`);
  }
}

// Keep only the metrics, not the per-transaction trace or the heap timeline.
export function profileBaseline(section: Section, reports: ProfileReport[], target: 'desktop-chromium' | 'webos-tv') {
  const growth = section === 'memoryGrowth';
  const catalog = section === 'catalog';
  const writes = section === 'cacheWrites';
  const tv = target === 'webos-tv';
  const profiles = reports[0].profiles;
  const hosts: DesktopHost[] = [];
  if (!profiles || !Object.keys(profiles).length) throw new Error('Incomplete report: missing workload profiles');
  const labels = Object.keys(profiles);
  for (const report of reports) {
    if (report.target !== target) throw new Error('Report target mismatch');
    if (tv && (!report.revision || report.revision !== reports[0].revision)) {
      throw new Error('Missing or inconsistent TV build revision');
    }
    if (!isDeepStrictEqual(report.profiles, profiles)) throw new Error('Workload profile mismatch between runs');
    if (!tv) {
      if (report.host !== undefined) {
        for (const label of labels) checkHost(report.host, growth ? profiles[label].cpuRate : 1);
        hosts.push(report.host);
      }
      // Drift is relative to the reference, so check every pair in both directions.
      for (const other of reports) {
        if (other !== report) compareHosts(report.host, other.host);
      }
    }
    if (report.failures?.length || report.results?.length !== labels.length * (writes ? phases.length : 1)) {
      throw new Error(`Incomplete ${section} report`);
    }
    if (catalog) {
      const keys = ['coldMiB', 'warmMiB', 'jumpMiB'] as const;
      const missing = report.results.flatMap(row => keys.filter(key => row[key] === null)
        .map(key => `catalog.${row.label}.${key}`));
      checkUnsupported(report.unsupported ?? [], missing, section);
    }
  }
  const defaults = catalog ? catalogMetrics : writes ? writeMetrics : memoryMetrics;
  const paths: string[] = [];
  const cases: Record<string, ProfileCase> = {};
  for (const label of labels) {
    if (!/^[a-z0-9-]+$/.test(label)) throw new Error(`Invalid profile label: ${label}`);
    const profile = profiles[label];
    const metrics = growth && label === 'epg-sparse' ? [...memoryMetrics, ...guideMetrics] : defaults;
    const result: ProfileCase = { profile, runs: reports.length };
    if (hosts.length) result.hosts = hosts;
    if (tv) {
      if (!profile.modelName || !profile.sdkVersion || !profile.appVersion || !profile.browserVersion
        || profile.quotaBytes === undefined || !Number.isFinite(profile.quotaBytes) || profile.quotaBytes <= 0) {
        throw new Error(`Incomplete TV profile: ${label}`);
      }
      result.revision = reports[0].revision;
      // Keep each run's starting conditions out of the workload and regression gates.
      const diagnostics = reports.map(({ results }) => {
        const row = results.find(r => r.label === label && (growth || r.phase === 'cold'));
        if (!row || (!row.startCache && !Number.isFinite(row.startRssMiB))) return null;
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
    for (const phase of writes ? phases : [null]) {
      const name = phase ? `${label}.${phase}` : label;
      let unsupported: NullableMetric[] | undefined;
      const samples = reports.map(report => {
        const row = report.results.find(r => r.label === label && (phase === null || r.phase === phase));
        if (!row) throw new Error(`Incomplete ${section} sample: ${name}`);
        if (growth || catalog) {
          const missing: NullableMetric[] = growth ? optionalMemory.filter(key => row[key] === null)
            : row.warmMiB === null ? ['warmMiB'] : [];
          if (growth) checkUnsupported(row.unsupported, missing, name);
          if (unsupported && !isDeepStrictEqual(unsupported, missing)) {
            throw new Error(`Metric support mismatch between runs: ${name}`);
          }
          unsupported = missing;
        }
        const sample: Record<string, number> = {};
        for (const key of metrics) {
          const value = row[key];
          if (unsupported?.some(metric => metric === key)) continue;
          // The page can retain less after GC than it did before reopening the grid.
          if (typeof value !== 'number' || !Number.isFinite(value) || (key !== 'warmMiB' && value < 0)
            || (growth && value === 0 && (key.endsWith('MiB') || guideMetrics.some(metric => metric === key)))) {
            throw new Error(`Incomplete ${section} sample: ${name}`);
          }
          sample[key] = value;
        }
        if (catalog && (!Number.isSafeInteger(sample.renewalTx) || sample.renewalTx < 1
          || row.renewed !== profile.categories || !profile.categories || !profile.movies || !profile.browserVersion)) {
          throw new Error(`Incomplete catalog sample: ${name}`);
        }
        if (growth) {
          // The renderer may survive reloads, so its lifetime peak is diagnostic only.
          const highWater = row.rendererHighWaterMiB;
          if (typeof highWater === 'number' && Number.isFinite(highWater) && highWater > 0) {
            result.maxHighWaterMiB = Math.max(result.maxHighWaterMiB ?? 0, highWater);
          }
          if (row.cpuRate === undefined || !(row.cpuRate > 0) || row.programmesKept === undefined
            || row.dropped === undefined || row.programmesKept + row.dropped !== profile.programmeTotal) {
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
          assertGuideCoverage(label, profile, row);
          if (profile.epgChannels !== undefined) result.indexedProgrammes = row.indexedProgrammes;
          result.programmesKept = row.programmesKept;
          result.dropped = row.dropped;
        }
        return sample;
      });
      const summary: Record<string, { max: number; p50: number }> = aggregateInteractiveRuns(samples);
      // One unexpected write must not disappear behind two zero-write runs.
      const values = Object.fromEntries(Object.entries(summary).map(([key, stats]) => [
        key, writes || key === 'renewalTx' ? stats.max : stats.p50,
      ]));
      if (phase !== null) result[phase] = values;
      else {
        Object.assign(result, values);
        if (growth || unsupported?.length) result.unsupported = unsupported;
        for (const key of unsupported ?? []) result[key] = null;
        if (summary.combinedPeakMiB) result.maxPeakMiB = summary.combinedPeakMiB.max;
        if (summary.peakRssMiB) result.maxPeakRssMiB = summary.peakRssMiB.max;
      }
      for (const key of metrics) {
        paths.push(`${section}.${name}.${key}`);
      }
    }
    cases[label] = result;
  }
  return { cases, paths };
}
