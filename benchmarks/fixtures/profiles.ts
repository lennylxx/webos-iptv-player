import { type InteractiveDevice, INTERACTIVE_DEVICES, INTERACTIVE_FSYNC_MS, type InteractiveFixtureOptions } from './interactive.ts';


type FootprintProfile = ReturnType<typeof memoryGrowthCases>[number]
  & { browserVersion: string; cpuRate: number; runs: number; heap: 'js-and-optional-backing' };
type TvDevice = { modelName: string; sdkVersion: string; screen: string };
export function footprintProfile(browserVersion: string): FootprintProfile
  & InteractiveDevice & { fsyncMs: number };
export function footprintProfile(browserVersion: string, device: TvDevice): FootprintProfile
  & TvDevice;
export function footprintProfile(browserVersion: string, tv?: TvDevice) {
  const [fixture] = selectedGrowthCases('live-xxl');
  if (tv) {
    const { modelName, sdkVersion, screen } = tv;
    if (![modelName, sdkVersion, screen].every(value => typeof value === 'string' && value.trim())) {
      throw new Error('Incomplete TV footprint device');
    }
    return { ...fixture, browserVersion, modelName, sdkVersion, screen, cpuRate: 1, runs: 3, heap: 'js-and-optional-backing' };
  }
  return {
    ...fixture, ...INTERACTIVE_DEVICES.webos4, cpuRate: 1, fsyncMs: INTERACTIVE_FSYNC_MS,
    browserVersion, runs: 3, heap: 'js-and-optional-backing',
  };
}

export function memoryGrowthCases(): Array<InteractiveFixtureOptions & { label: string; programmeTotal: number }> {
  const sizes = [
    ['xs', 1000, 5000, 10000],
    ['s', 5000, 20000, 50000],
    ['m', 20000, 100000, 100000],
    ['l', 50000, 200000, 100000],
    ['xl', 100000, 500000, 500000],
    ['xxl', 200000, 1000000, 1000000],
  ] as const;
  const cases = [];
  const seen = new Set();
  for (const [size, channels, titles, programmes] of sizes) {
    for (const axis of ['combined', 'live', 'movies', 'series', 'epg']) {
      const combined = axis === 'combined';
      const liveEntries = combined || axis === 'live' ? channels : sizes[0][1];
      const movies = combined || axis === 'movies' ? titles : sizes[0][2];
      const series = combined || axis === 'series' ? titles : sizes[0][2];
      const programmeTotal = combined || axis === 'epg' ? programmes : sizes[0][3];
      const key = [liveEntries, movies, series, programmeTotal].join('/');
      if (seen.has(key)) continue;
      seen.add(key);
      cases.push({
        label: `${axis}-${size}`, liveEntries, movies, series, programmeTotal,
        // The complete 200k-row Live response exceeds the app's 32 MiB limit.
        // Keep all IDs, names, categories and replay fields; logos are also in get.php.
        compactLive: liveEntries === 200000,
        exportMovies: combined ? movies : sizes[0][2],
        exportSeries: combined ? series : sizes[0][2],
        categories: 5000, m3uChannels: 1, epgProgrammes: Math.ceil(programmeTotal / liveEntries),
      });
    }
  }
  return cases;
}

export const liveColumnCases = ['live-l', 'live-xl', 'live-xxl', 'live-mixed'];
export const guideCases = [
  { label: 'epg-shared', liveEntries: 25000 },
  { label: 'epg-shared-heavy', liveEntries: 50000 },
  { label: 'epg-sparse', liveEntries: 100 },
];
const guide = { epgChannels: 10000, epgProgrammes: 10, programmeTotal: 100000 };

export function assertGuideCoverage(label: string,
  profile: Partial<InteractiveFixtureOptions>,
  row: { programmesKept?: number; dropped?: number; indexedProgrammes?: number | null }) {
  const point = guideCases.find(item => item.label === label);
  if (!point) return;
  if (profile.liveEntries !== point.liveEntries || profile.epgChannels !== guide.epgChannels
    || profile.epgProgrammes !== guide.epgProgrammes || profile.programmeTotal !== guide.programmeTotal
    || row.dropped !== 0 || row.programmesKept !== guide.programmeTotal
    || row.indexedProgrammes !== point.liveEntries * guide.epgProgrammes) {
    throw new Error(`Incomplete ${label} guide: kept ${row.programmesKept}, indexed ${row.indexedProgrammes}`);
  }
}

export function selectedGrowthCases(selection: string) {
  const cases = memoryGrowthCases();
  // Count series as shows, not episodes. Keep the original scale sweep comparable.
  if (selection !== 'all') {
    const large = cases.find(point => point.label === 'live-xxl')!;
    cases.push({ ...large, label: 'live-mixed', mixedLive: true });
    const small = cases.find(point => point.label === 'combined-xs')!;
    for (const point of guideCases) cases.push({ ...small, ...point, ...guide });
    for (const [size, liveEntries, movies, series, programmeTotal] of [
      ['s', 5000, 20000, 5000, 50000],
      ['m', 20000, 50000, 10000, 100000],
      ['l', 50000, 100000, 20000, 100000],
    ] as const) {
      cases.push({
        label: `account-${size}`, liveEntries, movies, series, programmeTotal,
        exportMovies: movies, exportSeries: series, compactLive: false,
        categories: 5000, m3uChannels: 1, epgProgrammes: Math.ceil(programmeTotal / liveEntries),
      });
    }
  }
  const labels = selection === 'all' ? cases.map(point => point.label) : selection.split(',');
  for (const label of labels) {
    if (!cases.some(point => point.label === label)) throw new Error(`Unknown growth case: ${label}`);
  }
  return cases.filter(item => labels.includes(item.label));
}
