import { isDeepStrictEqual } from 'node:util';
import { checkVersion } from '../report/version.ts';
import { defaults, scenes } from '../fixtures/render.ts';
import { compareHosts, type DesktopHost } from './desktop-host.ts';

export type Metrics = Record<string, number | null>;

export interface RenderReport {
  host?: DesktopHost;
  version: number;
  target: string;
  timing: string;
  paths: Record<string, string>;
  profile: { fingerprint?: string; keys: number; rounds: number };
  sceneRounds?: Record<string, number>;
  earlySamples?: Record<string, Metrics[]>;
  scenes: Record<string, Metrics>;
  unsupported: string[];
}

type ProcessInfo = { id: number; type: string; cpuTime: number };

export function paced(times: number[], intervalMs: number) {
  return times.length > 0 && times.every((t, i) =>
    Number.isFinite(t) && (!i || Math.abs(t - times[i - 1] - intervalMs) <= 20));
}

export function validCadence(sends: number[], dispatches: number[], intervalMs: number) {
  return sends.length === dispatches.length && paced(sends, intervalMs) && paced(dispatches, intervalMs);
}

export function processCosts(before: ProcessInfo[], after: ProcessInfo[], count: number) {
  const start = new Map(before.map(p => [p.id, p]));
  const totals = new Map<string, number>();
  if (start.size !== after.length) throw Error('Chromium process count changed');
  for (const p of after) {
    const prev = start.get(p.id);
    const delta = p.cpuTime - (prev?.cpuTime ?? NaN);
    if (!prev || prev.type !== p.type || !Number.isFinite(delta) || delta < 0) {
      throw Error('Chromium process changed during measurement');
    }
    start.delete(p.id);
    totals.set(p.type, (totals.get(p.type) ?? 0) + delta * 1000 / count);
  }
  const rendererCpuMsPerKey = totals.get('renderer');
  const gpuCpuMsPerKey = totals.get('GPU') ?? null;
  if (rendererCpuMsPerKey == null) throw Error('Missing renderer process');
  return { rendererCpuMsPerKey, gpuCpuMsPerKey,
    totalCpuMsPerKey: gpuCpuMsPerKey === null ? null : rendererCpuMsPerKey + gpuCpuMsPerKey };
}

export function summarize(samples: Metrics[]): Metrics {
  if (!samples.length) throw Error('Empty sample set');
  if (samples.some(s => !isDeepStrictEqual(Object.keys(s).sort(), Object.keys(samples[0]).sort()))) {
    throw Error('Render metrics changed between samples');
  }
  return Object.fromEntries(Object.keys(samples[0]).map(key => {
    const values = samples.map(s => s[key]);
    if (values.every(v => v === null)) return [key, null];
    if (!values.every((v): v is number => Number.isFinite(v) && v !== null && v >= 0)) throw Error(`Invalid or incomplete ${key}`);
    values.sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    return [key, Number(((values[mid] + values[values.length - 1 - mid]) / 2).toFixed(4))];
  }));
}

// Absolute floors keep tiny counters and frame-boundary jitter from dominating the gate.
const floors = {
  rendererCpuMsPerKey: 1, gpuCpuMsPerKey: 1, totalCpuMsPerKey: 1,
  drawFramesPerKey: 1, rasterTasksPerKey: 1, paintAreaPerKey: 30000,
  forcedLayoutMsPerKey: 0.25, idleDrawFramesPerSecond: 2,
};

export const metricNames = Object.keys(floors);

export type RenderGate = { reference: RenderReport; tolerance: number };

export function adaptiveRender(keys: number, builds = 1) {
  return builds === 1 && process.env.RENDER_ROUNDS === undefined && defaults.rounds === 5 && keys === defaults.keys;
}

function overBudget(before: number, after: number, floor: number, tolerance: number) {
  return after - before > Math.max(before * tolerance, floor);
}

// With five samples, two more extreme values can only move the median
// within the first three's range, or the middle pair of the first four.
function medianBounds(samples: Metrics[] | undefined, key: string, value: number): [number, number] {
  if (!samples) return [value, value];
  const values = samples.map(sample => sample[key]!).sort((a, b) => a - b);
  return [Number(values[values.length - 3].toFixed(4)), Number(values[2].toFixed(4))];
}

function decided(before: [number, number], after: [number, number], floor: number, tolerance: number) {
  return overBudget(before[1], after[0], floor, tolerance) === overBudget(before[0], after[1], floor, tolerance);
}

export function stableRender(scene: string, samples: Metrics[], gate?: RenderGate) {
  if (samples.length !== 3 && samples.length !== 4) return false;
  const median = summarize(samples);
  unsupportedPaths({ [scene]: median });
  const reference = gate?.reference.scenes[scene];
  if (gate && (!reference || !Number.isFinite(gate.tolerance) || gate.tolerance < 0)) return false;
  return Object.entries(floors).every(([key, floor]) => {
    const value = median[key];
    if (value === null) return !reference || reference[key] === null;
    const bounds = medianBounds(samples, key, value);
    if (bounds[1] - bounds[0] > Math.max(floor, value * 0.15) / 2) return false;
    if (!gate || !reference) return true;
    const before = reference[key];
    return before != null && decided(medianBounds(gate.reference.earlySamples?.[scene], key, before),
      bounds, floor, gate.tolerance);
  });
}

export function unsupportedPaths(values: Record<string, Metrics>) {
  return Object.entries(values).flatMap(([scene, metrics]) => {
    if (!scenes.includes(scene) || !isDeepStrictEqual(Object.keys(metrics).sort(), [...metricNames].sort())) {
      throw Error(`Missing or unexpected render metrics: ${scene}`);
    }
    return metricNames.flatMap(name => {
      const value = metrics[name];
      if (value === null) return [`scenes.${scene}.${name}`];
      if (!Number.isFinite(value) || value < 0) throw Error(`Invalid ${scene}.${name}`);
      return [];
    });
  }).sort();
}

export function summarizeRender(samples: Record<string, Metrics[]>) {
  const scenes = Object.fromEntries(Object.entries(samples).map(([name, rounds]) => [name, summarize(rounds)]));
  return { scenes, unsupported: unsupportedPaths(scenes) };
}

export function collectedRender(samples: Record<string, Metrics[]>, rounds: number) {
  const entries = Object.entries(samples);
  const early = entries.filter(([, values]) => values.length < rounds);
  return {
    ...summarizeRender(samples),
    sceneRounds: Object.fromEntries(entries.map(([name, values]) => [name, values.length])),
    ...(early.length ? { earlySamples: Object.fromEntries(early) } : {}),
  };
}

export function validateRender(report: RenderReport) {
  checkVersion(report);
  if (report.profile && 'mode' in report.profile && report.profile.mode !== 'separate') {
    throw Error('Render CPU and trace must be sampled separately');
  }
  if (report.timing !== 'dispatch') throw Error('Render reports require dispatch timing');
  if (!['desktop', 'tv'].includes(report.target)) throw Error('Invalid render target');
  if (report.target === 'tv' && !/^[a-f0-9]{64}$/.test(report.profile?.fingerprint ?? '')) {
    throw Error('TV render reports require a device and workload fingerprint');
  }
  const names = Object.keys(report.scenes);
  if (!names.length || !Number.isSafeInteger(report.profile.keys) || report.profile.keys < 1 ||
      !Number.isSafeInteger(report.profile.rounds) || report.profile.rounds < 1 ||
      !isDeepStrictEqual(Object.keys(report.paths).sort(), names.sort()) ||
      names.some(name => !/^[a-f0-9]{64}$/.test(report.paths[name]))) {
    throw Error('Incompatible render profile or focus paths');
  }
  const unavailable = unsupportedPaths(report.scenes);
  const { sceneRounds, earlySamples } = report;
  if (sceneRounds !== undefined || earlySamples !== undefined) {
    if (!sceneRounds || !isDeepStrictEqual(Object.keys(sceneRounds).sort(), names) ||
        earlySamples !== undefined && (!earlySamples || typeof earlySamples !== 'object' || Array.isArray(earlySamples))) {
      throw Error('Invalid render scene rounds');
    }
    const early = names.filter(name => sceneRounds[name] !== report.profile.rounds);
    if (!isDeepStrictEqual(Object.keys(earlySamples ?? {}).sort(), early)) throw Error('Missing or unexpected early samples');
    for (const name of early) {
      const samples = earlySamples?.[name];
      if (report.profile.rounds !== 5 || report.profile.keys !== defaults.keys ||
          !Array.isArray(samples) || samples.length !== sceneRounds[name] ||
          !stableRender(name, samples) || !isDeepStrictEqual(summarize(samples), report.scenes[name])) {
        throw Error(`Invalid early render samples: ${name}`);
      }
    }
  }
  if (!Array.isArray(report.unsupported) || !isDeepStrictEqual([...report.unsupported].sort(), unavailable)) {
    throw Error('Invalid unsupported render metrics');
  }
  for (const metrics of Object.values(report.scenes)) {
    if (metrics.rendererCpuMsPerKey === null || (metrics.gpuCpuMsPerKey === null) !== (metrics.totalCpuMsPerKey === null)) {
      throw Error('Invalid render CPU capabilities');
    }
  }
}

export function compareReports(base: RenderReport, next: RenderReport, tolerance = 0.15) {
  if (!Number.isFinite(tolerance) || tolerance < 0) throw Error('Invalid benchmark tolerance');
  checkVersion(base);
  checkVersion(next);
  if (base.target !== next.target || !['desktop', 'tv'].includes(base.target)) throw Error('Incompatible render targets');
  for (const report of [base, next]) validateRender(report);
  if (base.target === 'desktop') compareHosts(base.host, next.host);
  if (!isDeepStrictEqual([...base.unsupported].sort(), [...next.unsupported].sort())) {
    throw Error('Render capabilities changed');
  }
  const [before, after] = [base, next].map(({ profile }) => ({ ...profile, mode: 'separate' }));
  if (!isDeepStrictEqual(before, after) || !isDeepStrictEqual(base.paths, next.paths) ||
      !isDeepStrictEqual(Object.keys(base.scenes).sort(), Object.keys(next.scenes).sort())) {
    throw Error('Incompatible render reports: check target, browser, workload and focus paths');
  }
  const comparisons = [];
  for (const [scene, metrics] of Object.entries(base.scenes)) {
    for (const [name, floor] of Object.entries(floors)) {
      const a = metrics[name], b = next.scenes[scene][name];
      if (a === null && b === null) continue;
      if (a === null || b === null) throw Error(`Render capabilities changed: ${scene}.${name}`);
      const beforeBounds = medianBounds(base.earlySamples?.[scene], name, a);
      const afterBounds = medianBounds(next.earlySamples?.[scene], name, b);
      if (!decided(beforeBounds, afterBounds, floor, tolerance)) {
        const side = base.earlySamples?.[scene] ? 'baseline' : 'candidate';
        throw Error(`Inconclusive render check for ${scene}.${name}: rerun the ${side} with RENDER_ROUNDS=5`);
      }
      comparisons.push({ scene, name, before: a, after: b,
        regression: overBudget(a, b, floor, tolerance) });
    }
  }
  if (!comparisons.length) throw Error('No comparable metrics');
  return comparisons;
}
