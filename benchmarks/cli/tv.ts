import { collect } from './collect.ts';
import { selected, cleanupOnly, runTvBenchmark } from '../platform/tv-environment.ts';
import { runTvProfiles } from '../platform/tv-profiles.ts';
import { runTvInteractive, runTvLogos } from '../platform/tv-interactive.ts';

const args = process.argv.slice(2);
if (args[0] === '--render') {
  if (cleanupOnly || process.env.BENCHMARK_PHASES !== undefined || selected !== 'core') {
    throw new Error('Cannot combine --render with cleanup or other TV suites');
  }
  const { runTv, MeasurementError } = await import('../platform/render-tv.ts');
  try {
    await runTv(args.slice(1), process.env.TV_DEVICE);
    console.log(`TV render report: test-output/benchmarks/tv-render-${args[1] === '--dry-run' ? 'dry-run' : 'raw'}.json`);
  } catch (error) {
    // Transport errors may include inspected page data.
    console.error(error instanceof MeasurementError ? error.message : 'TV render measurement failed; no new report written.');
    process.exitCode = 1;
  }
} else if (args.length && !(args.length === 1 && cleanupOnly)) {
  throw new Error('Expected no arguments, --cleanup, or --render with --dry-run or --install-pair');
} else if (cleanupOnly) {
  await runTvBenchmark();
} else {
  await collect('tv', selected, {
    core: () => runTvBenchmark(),
    interactive: () => runTvInteractive(runTvBenchmark, 'interactive'),
    catalog: () => runTvInteractive(runTvBenchmark, 'catalog'),
    logos: () => runTvLogos(runTvBenchmark),
    profiles: (name, selection) => runTvProfiles(runTvBenchmark, name, selection),
    async footprint() {
      const report = await runTvProfiles(runTvBenchmark, 'footprint');
      if (!report?.device) throw new Error('Missing TV footprint');
      return { ...report, device: report.device, suites: report.suites };
    },
  });
}
