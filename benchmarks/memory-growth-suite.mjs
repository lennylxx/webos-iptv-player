import {
  aggregateInteractiveRuns,
  assertInteractiveFlow,
  startInteractiveBenchmarkServer,
  summarizeInteractiveRun,
} from './interactive-suite.mjs';

export function memoryGrowthCases() {
  const sizes = [
    ['xs', 1000, 5000, 10000],
    ['s', 5000, 20000, 50000],
    ['m', 20000, 100000, 100000],
    ['l', 50000, 200000, 100000],
    ['xl', 100000, 500000, 500000],
    ['xxl', 200000, 1000000, 1000000],
  ];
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

const mib = bytes => Math.round(bytes / 1048576 * 10) / 10;

function backingBytes(sample) {
  if (!Number.isFinite(sample.pageBackingBytes) || !Number.isFinite(sample.workerBackingBytes)) return null;
  return sample.pageBackingBytes + sample.workerBackingBytes;
}

export function growthPeaks(samples) {
  let combinedPeak = 0;
  let backingPeak = 0;
  let missingSamples = 0;
  for (const sample of samples) {
    const backing = backingBytes(sample);
    if (backing === null) {
      missingSamples++;
      continue;
    }
    backingPeak = Math.max(backingPeak, backing);
    combinedPeak = Math.max(combinedPeak, sample.pageBytes + sample.workerBytes + backing);
  }
  if (missingSamples === samples.length || missingSamples > Math.max(1, samples.length / 10)) {
    throw new Error(`Missing backing storage for ${missingSamples}/${samples.length} growth samples`);
  }
  return { sampleCount: samples.length, missingSamples, backingPeakMiB: mib(backingPeak), combinedPeakMiB: mib(combinedPeak) };
}

export function growthHeap(samples, page, worker) {
  if (!Number.isFinite(page.backingStorageSize) || !Number.isFinite(worker.backingStorageSize)) {
    throw new Error('Missing retained backing storage measurement');
  }
  return {
    ...growthPeaks(samples),
    pageBackingRetainedMiB: mib(page.backingStorageSize),
    workerBackingRetainedMiB: mib(worker.backingStorageSize),
    combinedRetainedMiB: mib(page.usedSize + worker.usedSize + page.backingStorageSize + worker.backingStorageSize),
  };
}

export function searchHeapTimeline(samples, { marks, events }) {
  const stages = ['searchClickAt', 'firstCandidate', 'allResults', 'broadQuery', 'noMatchQuery']
    .map(name => [name, marks[name]]);
  for (const name of [
    'playlist.load.completed', 'epg.xmltv.load.started', 'playlist.cache.write.completed',
    'search.worker.index.ready', 'search.index.persist.completed', 'epg.xmltv.load.completed',
  ]) {
    if (events[name]) stages.push([name, events[name].first]);
  }
  const milestones = stages.filter(([, time]) => Number.isFinite(time)).sort((a, b) => a[1] - b[1]);
  const peaks = {};
  const stageAt = ms => milestones.reduce((last, [name, time]) => time <= ms ? name : last, 'launch');
  const growth = samples.some(sample => 'pageBackingBytes' in sample || 'workerBackingBytes' in sample);
  const timeline = samples.map(sample => {
    const { atMs, endMs, pending, pageBytes, workerBytes, pageBackingBytes, workerBackingBytes } = sample;
    const stage = stageAt(atMs);
    const backing = growth ? backingBytes(sample) : 0;
    if (backing === null) return { atMs, endMs, stage, endStage: stageAt(endMs), pending, missing: true };
    const total = pageBytes + workerBytes;
    const point = {
      atMs, endMs, stage, endStage: stageAt(endMs), pending,
      pageMiB: mib(pageBytes), workerMiB: mib(workerBytes), totalMiB: mib(total),
      ...(growth && {
        pageBackingMiB: mib(pageBackingBytes), workerBackingMiB: mib(workerBackingBytes),
        combinedMiB: mib(total + backing),
      }),
    };
    const measured = total + backing;
    if (!peaks[stage] || measured > peaks[stage].measured) peaks[stage] = { measured, point };
    return point;
  });
  return { peaks: Object.values(peaks).map(entry => entry.point), timeline, marks, events };
}

export function selectedGrowthCases(selection) {
  const cases = memoryGrowthCases();
  // Count series as shows, not episodes. Keep the original scale sweep comparable.
  if (selection !== 'all') {
    for (const [size, liveEntries, movies, series, programmeTotal] of [
      ['s', 5000, 20000, 5000, 50000],
      ['m', 20000, 50000, 10000, 100000],
      ['l', 50000, 100000, 20000, 100000],
    ]) {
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

export async function runMemoryGrowth(selection, { cpuRate, measure, writeReport }) {
  if (process.env.BENCHMARK_INTERACTIVE_PROFILE_DIR) {
    throw new Error('Unset BENCHMARK_INTERACTIVE_PROFILE_DIR: CPU profiling changes memory growth timings');
  }
  const results = [];
  const failures = [];
  for (const point of selectedGrowthCases(selection)) {
    const server = await startInteractiveBenchmarkServer(point);
    const label = `growth-${point.label}`;
    try {
      const { raw, userAgent, storage, growth } = await measure(server, label);
      const run = summarizeInteractiveRun(raw);
      assertInteractiveFlow('searchSteady', aggregateInteractiveRuns([run]), server.fixture);
      if (raw.channels !== point.liveEntries || raw.programmes === null || raw.dropped === null
        || run.search.partialCatalogs || !raw.heap || !growth?.combinedPeakMiB || !storage) {
        throw new Error(`Incomplete growth sample: ${JSON.stringify({
          channels: raw.channels, programmes: raw.programmes, dropped: raw.dropped, search: run.search,
        })}`);
      }
      const result = {
        ...point, programmesKept: raw.programmes, dropped: raw.dropped, ...raw.heap, ...growth,
        firstCandidateMs: run.search.firstCandidateMs, allResultsMs: run.search.allResultsMs,
        browser: userAgent, cpuRate, fixture: server.fixture, storage,
      };
      results.push(result);
      console.log(`Growth ${point.label}: ${growth.combinedPeakMiB} MiB peak, ${growth.combinedRetainedMiB} MiB retained`);
    } catch (error) {
      failures.push({ label: point.label, error: String(error) });
      console.error(`Growth ${point.label}: ${String(error).slice(0, 350)}`);
    } finally {
      await server.close();
    }
    await writeReport('growth-latest.json', { results, failures });
  }
  if (failures.length) throw new Error(`Incomplete growth cases: ${failures.map(f => f.label).join(', ')}`);
}

// Read after the heap measurements so the accounting query doesn't affect them.
export async function readGrowthStorage() {
  const estimate = await navigator.storage.estimate();
  const cache = await new Promise((resolve, reject) => {
    const open = indexedDB.open('iptv');
    open.onupgradeneeded = () => open.transaction.abort();
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('cache-meta', 'readonly');
      db.close();
      const store = tx.objectStore('cache-meta');
      const categories = ['playlist', 'catalog', 'epg', 'search', 'total'];
      const requests = categories.map(key => store.get(key));
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => {
        const bytes = {};
        categories.forEach((key, i) => { bytes[key] = requests[i].result?.bytes ?? 0; });
        if (!bytes.total) reject(new Error('No cache accounting for growth sample'));
        else resolve(bytes);
      };
    };
  });
  return { originBytes: estimate.usage, cache };
}
