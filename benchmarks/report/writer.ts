import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BENCHMARK_VERSION } from './version.ts';

export function reportDirectory(env = process.env) {
  const root = path.join('test-output', 'benchmarks');
  const { BENCHMARK_SCENE: scene, BENCHMARK_NETWORK: network, BENCHMARK_SUITE: suite } = env;
  if (!scene && !network) return root;
  const parts = [suite, scene ?? 'all', network ?? 'default'];
  if (!parts.every((part): part is string => !!part && /^[a-zA-Z0-9][a-zA-Z0-9,.-]*$/.test(part))) {
    throw new Error('Invalid benchmark report selection');
  }
  return path.join(root, 'scenes', ...parts);
}

export async function writeBenchmarkReport(name: string, report: object) {
  const output = path.resolve(reportDirectory());
  await mkdir(output, { recursive: true });
  const file = path.join(output, name);
  await writeFile(file, `${JSON.stringify({ version: BENCHMARK_VERSION, ...report }, null, 2)}\n`);
  console.log(`Benchmark report: ${file}`);
}
