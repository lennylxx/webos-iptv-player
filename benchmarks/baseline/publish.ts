import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseBaseline } from './format.ts';
import { suites } from '../cli/registry.ts';
import { launchMetrics } from './paths.ts';

function value(root: unknown, path: string) {
  return path.split('.').reduce<unknown>((node, key) =>
    node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined, root);
}

function complete(report: Record<string, unknown>, target: string) {
  const levels = [...launchMetrics, 'memory.footprint.pageHeapMiB', 'memory.footprint.workerHeapMiB'];
  const required = [
    ...suites['memory-growth'].cases.split(',').map(label => `memoryGrowth.${label}.profile`),
    ...suites['cache-writes'].cases.split(',').map(label => `cacheWrites.${label}.profile`),
    'catalog.movies.profile', 'suites.interactive', 'suites.logos', 'render.scenes',
  ];
  return report.target === target && !report.partialSuites
    && levels.every(key => Number.isFinite(value(report.suites, key)))
    && required.every(key => {
      const section = value(report, key);
      return section && typeof section === 'object' && Object.keys(section).length > 0;
    });
}

// A full update starts empty. Only a complete, readable set replaces the
// reference, with the candidate on the same filesystem as the destination.
export function publishBaseline(destination: string, target: string, collect: (path: string) => boolean) {
  const current = () => existsSync(destination) ? readFileSync(destination, 'utf8') : null;
  const original = current();
  const dir = mkdtempSync(join(dirname(destination), '.bench-'));
  const file = join(dir, 'candidate.json');
  try {
    if (!collect(file)) return;
    const report = parseBaseline(readFileSync(file, 'utf8'));
    if (!complete(report, target)) throw new Error('Incomplete full baseline; previous baseline retained');
    if (current() !== original) throw new Error('Benchmark reference changed during collection; refusing to overwrite it');
    renameSync(file, destination);
  } finally {
    rmSync(file, { force: true });
    rmdirSync(dir);
  }
}
