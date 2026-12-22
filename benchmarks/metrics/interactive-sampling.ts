import { interactiveDiagnostics, interactiveMetrics } from '../baseline/paths.ts';
import type { InteractiveFlow } from '../fixtures/interactive.ts';
import { webosMemoryBudget } from './memory-budget.ts';

export const defaultTolerance = 0.15;
export const interactiveFloorMs = 100;
export const heapAllowanceMiB = 8;
export const countAllowance = 1;

export function interactiveFloor(path: string, floorMs = interactiveFloorMs) {
  return /MiB(?:\.p50)?$/.test(path) ? heapAllowanceMiB : path.includes('.idb.') ? countAllowance : floorMs;
}

export function exceedsAllowance(before: number, after: number, allowed: number) {
  const rounding = Number.EPSILON * Math.max(1, Math.abs(before), Math.abs(after)) * 4;
  return after - before > allowed + rounding;
}

function field(value: unknown, keys: string[]) {
  return keys.reduce<unknown>((node, key) =>
    node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined, value);
}

// Three votes on one side of a limit fix the five-run median's verdict.
function decidedMetric(path: string, before: number, samples: number[], tolerance: number, floorMs: number) {
  const decided = (over: (value: number) => boolean) => {
    const count = samples.filter(over).length;
    return count >= 3 || samples.length - count >= 3;
  };
  const allowance = Math.max(before * tolerance, interactiveFloor(path, floorMs));
  return decided(value => exceedsAllowance(before, value, allowance))
    && (!path.endsWith('.heap.totalPeakMiB') || decided(value => value > webosMemoryBudget.mib));
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export function verifyInteractiveSamples(path: string, before: number, after: number,
  samples: unknown, count: number, tolerance: number, floorMs: number) {
  if (!Array.isArray(samples) || samples.length !== count || count < 3 || count > 5 || !samples.every(finite)
    || [...samples].sort((a, b) => a - b)[Math.floor(count / 2)] !== after) {
    throw new Error(`Invalid interactive samples: ${path}`);
  }
  if (count < 5 && !decidedMetric(path, before, samples, tolerance, floorMs)) {
    throw new Error(`Inconclusive interactive check for ${path}: rerun with BENCHMARK_INTERACTIVE_RUNS=5`);
  }
}

export function decidedInteractive(reference: unknown, network: string, flow: InteractiveFlow, runs: object[],
  tolerance = defaultTolerance, floorMs = interactiveFloorMs) {
  if (runs.length !== 3 && runs.length !== 4) return false;
  for (const path of [...interactiveMetrics, ...interactiveDiagnostics]) {
    const [name, ...keys] = path.split('.');
    if (name !== flow) continue;
    const before = field(reference, [network, flow, ...keys, 'p50']);
    const samples = runs.map(run => field(run, keys));
    if (before == null && samples.every(value => value == null)) {
      if (interactiveDiagnostics.includes(path) || /projectedReadyMs|PerCatalogRequest|maxLongTaskMs/.test(path)) continue;
      return false;
    }
    if (!finite(before) || !samples.every(finite) || !decidedMetric(path, before, samples, tolerance, floorMs)) return false;
  }
  return true;
}

// Only stop at an odd sample count: the report uses the middle observation.
export function stableInteractive(flow: InteractiveFlow, runs: object[]) {
  if (runs.length < 3 || runs.length % 2 === 0) return false;
  for (const path of interactiveMetrics) {
    const [name, ...keys] = path.split('.');
    if (name !== flow) continue;
    const samples = runs.map(run => field(run, keys));
    if (samples.every(value => value == null) && /projectedReadyMs|PerCatalogRequest|maxLongTaskMs/.test(path)) continue;
    if (!samples.every(finite)) return false;
    const min = Math.min(...samples);
    // Keep the spread below half the usual regression allowance.
    const floor = interactiveFloor(path);
    if (Math.max(...samples) - min > Math.max(min * defaultTolerance, floor) / 2) return false;
  }
  return true;
}
