import { isDeepStrictEqual } from 'node:util';

export function validCadence(sends, dispatches, intervalMs) {
  return sends.length > 0 && sends.length === dispatches.length &&
    [sends, dispatches].every(times => times.every((t, i) =>
      Number.isFinite(t) && (!i || Math.abs(t - times[i - 1] - intervalMs) <= 20)));
}

export function processCosts(before, after, count) {
  const start = new Map(before.map(p => [p.id, p]));
  const totals = new Map();
  if (start.size !== after.length) throw Error('Chromium process count changed');
  for (const p of after) {
    const prev = start.get(p.id);
    const delta = p.cpuTime - prev?.cpuTime;
    if (!prev || prev.type !== p.type || !Number.isFinite(delta) || delta < 0) {
      throw Error('Chromium process changed during measurement');
    }
    start.delete(p.id);
    totals.set(p.type, (totals.get(p.type) ?? 0) + delta * 1000 / count);
  }
  const rendererCpuMsPerKey = totals.get('renderer');
  const gpuCpuMsPerKey = totals.get('GPU');
  if (rendererCpuMsPerKey == null || gpuCpuMsPerKey == null) throw Error('Missing renderer or GPU process');
  return { rendererCpuMsPerKey, gpuCpuMsPerKey, totalCpuMsPerKey: rendererCpuMsPerKey + gpuCpuMsPerKey };
}

export function summarize(samples) {
  if (!samples.length) throw Error('Empty sample set');
  return Object.fromEntries(Object.keys(samples[0]).map(key => {
    const values = samples.map(s => s[key]);
    if (values.every(v => v === null)) return [key, null];
    if (values.some(v => !Number.isFinite(v) || v < 0)) throw Error(`Invalid or incomplete ${key}`);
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

export function compareReports(base, next, tolerance = 0.15, { displayOnly = false } = {}) {
  if (!Number.isFinite(tolerance) || tolerance < 0) throw Error('Invalid benchmark tolerance');
  const tv = base.target === 'tv';
  if (tv && !displayOnly && !/^[a-f0-9]{64}$/.test(base.profile?.fingerprint ?? '')) {
    throw Error('TV baseline lacks a device and workload fingerprint; collect a new pair first');
  }
  if (base.version !== next.version || base.target !== next.target ||
      !isDeepStrictEqual(base.profile, next.profile) || !isDeepStrictEqual(base.paths, next.paths) ||
      !isDeepStrictEqual(Object.keys(base.scenes).sort(), Object.keys(next.scenes).sort())) {
    throw Error('Incompatible render reports: check target, browser, workload and focus paths');
  }
  const comparisons = [];
  for (const [scene, metrics] of Object.entries(base.scenes)) {
    for (const [name, floor] of Object.entries(floors)) {
      const a = metrics[name], b = next.scenes[scene][name];
      const diagnostic = tv && name !== 'rendererCpuMsPerKey';
      if (diagnostic && (a == null || b == null)) continue;
      if (a == null && name !== (tv ? 'rendererCpuMsPerKey' : 'totalCpuMsPerKey')) continue;
      if (![a, b].every(v => Number.isFinite(v) && v >= 0)) throw Error(`Missing ${scene}.${name}`);
      comparisons.push({ scene, name, before: a, after: b,
        regression: !diagnostic && !displayOnly && b - a > Math.max(a * tolerance, floor) });
    }
  }
  if (!comparisons.length) throw Error('No comparable metrics');
  return comparisons;
}
