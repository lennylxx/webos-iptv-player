import { reportName, type Platform, type Suite } from './registry.ts';
import { writeBenchmarkReport } from '../report/writer.ts';
import { coreUnsupported } from '../baseline/paths.ts';
import type { DesktopHost } from '../metrics/desktop-host.ts';

interface CoreReport {
  browser: string;
  device?: { modelName: string };
  partialSuites?: string[];
  suites: { memory: object };
}

interface FootprintReport {
  device?: { modelName: string; userAgent: string };
  suites: { memory: { footprint: object } };
}

interface Collection {
  host?: () => DesktopHost;
  core(): Promise<CoreReport | undefined>;
  footprint(): Promise<FootprintReport | undefined>;
  profiles(name: 'memory-growth' | 'cache-writes', selection: string): Promise<unknown>;
  interactive(): Promise<object>;
  catalog(): Promise<object>;
  logos(): Promise<object>;
}

export async function collect(platform: Platform, suite: Suite, io: Collection) {
  const name = reportName(platform, suite);
  const publish = (report: object) => writeBenchmarkReport(name, {
    target: platform === 'tv' ? 'webos-tv' : 'desktop-chromium',
    generatedAt: new Date().toISOString(), ...report, host: io.host?.(),
  });
  if (suite === 'memory-growth' || suite === 'cache-writes') {
    const selection = process.env.BENCHMARK_CASE;
    if (!selection) throw new Error(`Missing ${suite} selection`);
    await io.profiles(suite, selection);
    return;
  }
  if (suite === 'interactive' || suite === 'catalog' || suite === 'logos') {
    await publish(await io[suite]());
    return;
  }
  if (suite === 'render') throw new Error('Render uses the trace collector');
  if (suite === 'footprint') {
    const measured = await io.footprint();
    if (!measured || process.exitCode) throw new Error('Footprint collection did not finish');
    await publish(measured);
    return;
  }
  const report = await io.core();
  if (process.exitCode) throw new Error('Benchmark cleanup failed');
  if (!report) {
    if (suite !== 'large-playlist') throw new Error(`Missing ${suite} report`);
    return;
  }
  // The network fixture needs its own backup after core has restored the app.
  if (suite === 'core' && !report.partialSuites) {
    const measured = await io.footprint();
    if (!measured || process.exitCode) throw new Error('Footprint collection did not finish');
    if (report.device && (measured.device?.userAgent !== report.browser
      || measured.device.modelName !== report.device.modelName)) throw new Error('TV changed during benchmark');
    Object.assign(report.suites.memory, measured.suites.memory);
  }
  if (suite === 'core') Object.assign(report.suites, { unsupported: coreUnsupported(report.suites) });
  await publish(report);
}
