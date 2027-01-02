import { isDeepStrictEqual } from 'node:util';
import { checkVersion } from '../report/version.ts';
import { coreDiagnostics, interactiveDiagnostics, interactiveMetrics, performanceMetricPaths } from './paths.ts';

type Fields = Record<string, unknown>;
const sections = ['memoryGrowth', 'cacheWrites', 'catalog'] as const;

function fields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validate(report: Fields) {
  checkVersion(report);
  if (report.target !== 'desktop-chromium' && report.target !== 'webos-tv') throw new Error('Invalid baseline target');
  if (report.render !== undefined) checkVersion(report.render);
}

// Keep the exact values read by the comparator, including the dimensions
// that make two heap samples comparable. Full distributions stay in reports.
function measured(suites: Fields) {
  const paths = [
    'unsupported',
    'logos',
    ...performanceMetricPaths,
    ...coreDiagnostics,
    'parsers.xmltvPipeline.retention',
    'memory.footprint',
    ...['rounds', 'liveEntries', 'totalEntries', 'playlistBytes'].map(k => `memory.largePlaylistRefresh.${k}`),
    ...['channels', 'programmes', 'offsetMinutes'].map(k => `memory.afterLeave.guide.${k}`),
  ];
  if (fields(suites.interactive)) {
    for (const network of Object.keys(suites.interactive)) {
      for (const metric of [...interactiveMetrics, ...interactiveDiagnostics]) paths.push(`interactive.${network}.${metric}.p50`);
    }
  }
  const result: Fields = {};
  for (const path of paths) {
    const parts = path.split('.');
    let value: unknown = suites;
    for (const part of parts) value = fields(value) ? value[part] : undefined;
    if (value === undefined) continue;
    let target = result;
    for (const part of parts.slice(0, -1)) {
      if (!Object.prototype.hasOwnProperty.call(target, part)) {
        Object.defineProperty(target, part, { value: {}, enumerable: true });
      }
      target = target[part] as Fields;
    }
    target[parts[parts.length - 1]] = value;
  }
  return result;
}

// A full baseline owns one browser and, on TV, one device. A separately
// refreshed section keeps an explicit value only when it differs.
function environment(report: Fields, shared: Fields, reading: boolean) {
  if (typeof report.browser !== 'string') return false;
  const entries: [Fields, string, unknown][] = [];
  if (fields(report.interactive)) entries.push([report.interactive, 'browser', report.browser]);
  if (report.target === 'webos-tv' && fields(report.device)) {
    entries.push([report.device, 'userAgent', report.browser], [shared, 'browserVersion', report.browser]);
    for (const key of ['modelName', 'sdkVersion', 'screen']) entries.push([shared, key, report.device[key]]);
  } else if (report.target === 'desktop-chromium') {
    const version = /Chrome\/([\d.]+)/.exec(report.browser)?.[1];
    entries.push([shared, 'browserVersion', version]);
    if (fields(report.render) && fields(report.render.profile)) entries.push([report.render.profile, 'browser', version]);
  } else return false;
  if (!entries.every(([obj, key, value]) => typeof value === 'string' && (reading ? !(key in obj) : obj[key] === value))) return false;
  for (const [obj, key, value] of entries) {
    if (reading) obj[key] = value;
    else delete obj[key];
  }
  return true;
}

function profiles(report: Fields) {
  const groups = new Map<string, Fields[]>();
  const cases: Fields[] = [];
  for (const section of sections) {
    const block = report[section];
    if (!fields(block)) continue;
    const entries: Fields[] = [];
    for (const row of Object.values(block)) {
      if (!fields(row) || !fields(row.profile)) continue;
      cases.push(row);
      entries.push(row.profile);
    }
    if (entries.length) groups.set(section, entries);
  }
  const memory = fields(report.suites) && report.suites.memory;
  const footprint = fields(memory) && memory.footprint;
  if (fields(footprint) && fields(footprint.profile)) groups.set('footprint', [footprint.profile]);
  return { groups, cases };
}

// Only lift metadata present on every affected profile. Never derive an old
// profile's device or version from a newer core or render measurement.
function extract(rows: Fields[]) {
  const shared: Fields = {};
  if (rows.length < 2) return shared;
  for (const [key, value] of Object.entries(rows[0])) {
    if (!rows.every(row => Object.prototype.hasOwnProperty.call(row, key) && isDeepStrictEqual(row[key], value))) continue;
    shared[key] = value;
    for (const row of rows) delete row[key];
  }
  return shared;
}

export function formatBaseline(report: Fields) {
  validate(report);
  const compact = structuredClone(report);
  if (fields(compact.suites)) compact.suites = measured(compact.suites);
  delete compact.fixtureSetupMs;
  const { groups, cases } = profiles(compact);
  const defaults: Fields = {};
  if (cases.length > 1 && typeof cases[0].revision === 'string' && cases.every(row => row.revision === cases[0].revision)) {
    defaults.revision = cases[0].revision;
    for (const row of cases) delete row.revision;
  }
  if (groups.size > 1) {
    const shared = extract(Array.from(groups.values()).flat());
    if (Object.keys(shared).length) {
      if (environment(compact, shared, false)) defaults.useEnvironment = true;
      defaults.shared = shared;
    }
  }
  for (const [section, rows] of groups) {
    const common = extract(rows);
    if (Object.keys(common).length) defaults[section] = common;
  }
  if (Object.keys(defaults).length) compact.profileDefaults = defaults;
  return JSON.stringify(compact, null, 2) + '\n';
}

export function parseBaseline(text: string) {
  const report = JSON.parse(text);
  if (!fields(report)) throw new Error('Invalid benchmark baseline');
  validate(report);
  const defaults = report.profileDefaults;
  if (defaults === undefined) return report;
  if (!fields(defaults)) throw new Error('Invalid profile defaults');
  if (defaults.useEnvironment === true) {
    if (!fields(defaults.shared) || !environment(report, defaults.shared, true)) throw new Error('Invalid baseline environment');
    delete defaults.useEnvironment;
  }
  const { groups, cases } = profiles(report);
  for (const [section, common] of Object.entries(defaults)) {
    if (section === 'revision' && typeof common === 'string') {
      for (const row of cases) {
        if ('revision' in row) throw new Error('Conflicting profile revision');
        row.revision = common;
      }
      continue;
    }
    if (!fields(common) || (section !== 'shared' && !groups.has(section))) {
      throw new Error(`Invalid profile defaults for ${section}`);
    }
    const rows = section === 'shared' ? Array.from(groups.values()).flat() : groups.get(section)!;
    for (const row of rows) {
      for (const [key, value] of Object.entries(common)) {
        if (Object.prototype.hasOwnProperty.call(row, key)) throw new Error(`Conflicting profile field: ${key}`);
        Object.defineProperty(row, key, { value, writable: true, enumerable: true, configurable: true });
      }
    }
  }
  delete report.profileDefaults;
  return report;
}
