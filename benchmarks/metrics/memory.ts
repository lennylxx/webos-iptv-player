import { bytesToMiB } from '../shared/helpers.ts';
import { type InteractiveProbeRaw } from '../probes/interactive.ts';


export interface SearchHeapSample {
  atMs: number;
  endMs: number;
  pending: string[];
  pageBytes: number;
  workerBytes: number;
  pageBackingBytes?: number;
  workerBackingBytes?: number | null;
}

export interface HeapUsage {
  usedSize: number;
  backingStorageSize?: number | null;
}

const mib = (bytes: number) => Math.round(bytes / 1048576 * 10) / 10;

export function unsupportedMetrics(metrics: Record<string, number | null>) {
  return Object.keys(metrics).filter(name => metrics[name] === null);
}

function validateBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) throw new Error('Invalid heap measurement');
  return bytes;
}

export function footprintHeap(page: HeapUsage, worker: HeapUsage) {
  const combined = ({ usedSize, backingStorageSize }: HeapUsage) => backingStorageSize == null
    ? null : bytesToMiB(usedSize + validateBytes(backingStorageSize));
  return {
    pageHeapMiB: bytesToMiB(validateBytes(page.usedSize)), workerHeapMiB: bytesToMiB(validateBytes(worker.usedSize)),
    pageMiB: combined(page), workerMiB: combined(worker),
  };
}

function backingBytes(sample: SearchHeapSample) {
  if (sample.pageBackingBytes == null || sample.workerBackingBytes == null) return null;
  return validateBytes(sample.pageBackingBytes) + validateBytes(sample.workerBackingBytes);
}

function supportsCombined(samples: SearchHeapSample[]) {
  // Before the first worker starts, its empty sum of zero is not a capability signal.
  return samples.some(s => s.pageBackingBytes != null)
    && (!samples.some(s => s.workerBytes > 0) || samples.some(s => s.workerBytes > 0 && s.workerBackingBytes != null));
}

export function growthPeaks(samples: SearchHeapSample[]) {
  if (!samples.length) throw new Error('Missing growth samples');
  let heapPeak = 0;
  let combinedPeak = 0;
  let backingPeak = 0;
  let missingSamples = 0;
  for (const sample of samples) {
    const heap = validateBytes(sample.pageBytes) + validateBytes(sample.workerBytes);
    heapPeak = Math.max(heapPeak, heap);
    const backing = backingBytes(sample);
    if (backing === null) {
      missingSamples++;
      continue;
    }
    backingPeak = Math.max(backingPeak, backing);
    combinedPeak = Math.max(combinedPeak, heap + backing);
  }
  const supported = supportsCombined(samples);
  if (supported && (missingSamples === samples.length || missingSamples > Math.max(1, samples.length / 10))) {
    throw new Error(`Missing backing storage for ${missingSamples}/${samples.length} growth samples`);
  }
  return {
    sampleCount: samples.length, missingSamples, heapPeakMiB: bytesToMiB(heapPeak),
    backingPeakMiB: supported ? mib(backingPeak) : null, combinedPeakMiB: supported ? mib(combinedPeak) : null,
  };
}

export function growthHeap(samples: SearchHeapSample[], page: HeapUsage, worker: HeapUsage) {
  const peaks = growthPeaks(samples);
  const pageBacking = page.backingStorageSize;
  const workerBacking = worker.backingStorageSize;
  const heap = validateBytes(page.usedSize) + validateBytes(worker.usedSize);
  const combined = pageBacking == null || workerBacking == null ? null : mib(heap + pageBacking + workerBacking);
  if (peaks.combinedPeakMiB !== null && combined === null) throw new Error('Missing retained backing storage measurement');
  return {
    ...peaks, heapRetainedMiB: bytesToMiB(heap),
    pageBackingRetainedMiB: pageBacking == null ? null : mib(validateBytes(pageBacking)),
    workerBackingRetainedMiB: workerBacking == null ? null : mib(validateBytes(workerBacking)),
    combinedRetainedMiB: combined,
  };
}

interface HeapPoint {
  atMs: number;
  endMs: number;
  stage: string;
  endStage: string;
  pending: string[];
  pageMiB: number;
  workerMiB: number;
  totalMiB: number;
  pageBackingMiB?: number;
  workerBackingMiB?: number;
  combinedMiB?: number;
}

export function searchHeapTimeline(samples: SearchHeapSample[], { marks, events }: {
  marks: InteractiveProbeRaw['marks']; events: Record<string, { first: number }>;
}) {
  const stages = ['searchClickAt', 'firstCandidate', 'allResults', 'broadQuery', 'noMatchQuery']
    .map<[string, number]>(name => [name, marks[name]]);
  for (const name of [
    'playlist.load.completed', 'epg.xmltv.load.started', 'playlist.cache.write.completed',
    'search.worker.index.ready', 'search.index.persist.completed', 'epg.xmltv.load.completed',
  ]) {
    if (events[name]) stages.push([name, events[name].first]);
  }
  const milestones = stages.filter(([, time]) => Number.isFinite(time)).sort((a, b) => a[1] - b[1]);
  const peaks: Record<string, { measured: number; point: HeapPoint }> = {};
  const stageAt = (ms: number) => milestones.reduce((last, [name, time]) => time <= ms ? name : last, 'launch');
  const growth = supportsCombined(samples);
  const timeline = samples.map(sample => {
    const { atMs, endMs, pending, pageBytes, workerBytes, pageBackingBytes, workerBackingBytes } = sample;
    const stage = stageAt(atMs);
    const backing = growth ? backingBytes(sample) : 0;
    const total = pageBytes + workerBytes;
    const point = {
      atMs, endMs, stage, endStage: stageAt(endMs), pending,
      pageMiB: mib(pageBytes), workerMiB: mib(workerBytes), totalMiB: mib(total),
      ...(growth && backing !== null && {
        pageBackingMiB: mib(pageBackingBytes!), workerBackingMiB: mib(workerBackingBytes!),
        combinedMiB: mib(total + backing),
      }),
    };
    if (backing === null) return { ...point, missing: true };
    const measured = total + backing;
    if (!peaks[stage] || measured > peaks[stage].measured) peaks[stage] = { measured, point };
    return point;
  });
  return { peaks: Object.values(peaks).map(entry => entry.point), timeline, marks, events };
}
