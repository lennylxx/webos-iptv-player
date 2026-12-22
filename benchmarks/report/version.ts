export const BENCHMARK_VERSION = 2;

export function checkVersion(value: unknown) {
  if (!value || typeof value !== 'object' || !('version' in value) || value.version !== BENCHMARK_VERSION) {
    throw new Error(`Expected benchmark format v${BENCHMARK_VERSION}; rerun the benchmark`);
  }
}
