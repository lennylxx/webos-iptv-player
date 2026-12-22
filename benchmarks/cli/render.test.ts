import { afterEach, expect, it, vi } from 'vitest';
import { parseBaseline } from '../baseline/format.ts';
import { BENCHMARK_VERSION } from '../report/version.ts';
import { defaults, scenes } from '../fixtures/render.ts';
import { unavailableTrace } from '../driver/trace.ts';
import { summarizeRender } from '../metrics/render.ts';

const baseline = { version: BENCHMARK_VERSION, target: 'desktop-chromium', suites: { startup: { hoverFrameMs: 40 } } };
function sample(tv: boolean) {
  return {
    version: BENCHMARK_VERSION, target: tv ? 'tv' : 'desktop', timing: 'dispatch',
    build: tv ? { appJsSha256: 'a'.repeat(64), version: '1.0.0' } : { sha256: 'a'.repeat(64) },
    profile: { ...defaults, fingerprint: 'f'.repeat(64) },
    paths: Object.fromEntries(scenes.map(name => [name, 'd'.repeat(64)])),
    ...summarizeRender(Object.fromEntries(scenes.map(name => [name, [{ ...unavailableTrace, rendererCpuMsPerKey: 10,
      gpuCpuMsPerKey: tv ? null : 1, totalCpuMsPerKey: tv ? null : 11 }]]))),
  };
}
const render = sample(false);
const argv = process.argv;
const tvRender = sample(true);

function setup(...args: string[]) {
  process.argv = [...argv.slice(0, 2), ...args];
  vi.stubEnv('RENDER_SCENES', undefined);
  vi.spyOn(console, 'table').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const writes = new Map<string, string>();
  const reads = new Map<string, unknown>([['benchmarks/baseline.json', baseline]]);
  const runDesktop = vi.fn(async () => [render]);
  const runInstalledTv = vi.fn(async () => tvRender);
  const loadTv = vi.fn(() => ({ runInstalledTv }));
  vi.doMock('../platform/render-tv.ts', loadTv);
  vi.doMock('../platform/render-desktop.ts', () => ({ runDesktop }));
  vi.doMock('node:fs/promises', () => ({
    mkdir: async () => {},
    readFile: async (path: string) => {
      if (!reads.has(path)) throw Error(`Unexpected read: ${path}`);
      return JSON.stringify(reads.get(path));
    },
    writeFile: async (path: string, data: string) => { writes.set(path, data); },
  }));
  return { runDesktop, runInstalledTv, loadTv, reads, writes };
}

afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.doUnmock('node:fs/promises');
  vi.doUnmock('../platform/render-desktop.ts');
  vi.doUnmock('../platform/render-tv.ts');
  vi.resetModules();
});

it('reports a missing render baseline before collecting or reading saved samples', async () => {
  const { runDesktop, writes } = setup('--check', '--saved');
  await expect(import('./render.ts')).rejects.toThrow(/No render baseline.*--update/);
  expect(runDesktop).not.toHaveBeenCalled();
  expect(writes.size).toBe(0);
});

it('adds the first render measurement without replacing the rest of the baseline', async () => {
  const { writes } = setup('--update');
  await import('./render.ts');
  expect(parseBaseline(writes.get('benchmarks/baseline.json')!)).toEqual({ ...baseline, render });
});

it.each([undefined, 'dev'])('collects the installed app with TV_DEVICE=%s and updates only the TV baseline', async device => {
  const { runDesktop, runInstalledTv, reads, writes } = setup('--device', '--update');
  vi.stubEnv('TV_DEVICE', device);
  const tv = { ...baseline, target: 'webos-tv' };
  reads.set('benchmarks/tv-baseline.json', tv);
  await import('./render.ts');
  expect(runDesktop).not.toHaveBeenCalled();
  expect(runInstalledTv).toHaveBeenCalledWith(device ?? 'tv', undefined, undefined);
  expect(JSON.parse(writes.get('test-output/benchmarks/tv-render-latest.json')!)).toEqual(tvRender);
  expect(parseBaseline(writes.get('benchmarks/tv-baseline.json')!)).toEqual({ ...tv, render: tvRender });
  expect(writes.has('benchmarks/baseline.json')).toBe(false);
});

it.each([false, true])('passes the actual check budget to the collector (TV: %s)', async tv => {
  const { runDesktop, runInstalledTv, reads } = setup('--check', ...(tv ? ['--device'] : []));
  vi.stubEnv('BENCHMARK_TOLERANCE', '0.07');
  const reference = tv ? tvRender : render;
  reads.set(`benchmarks/${tv ? 'tv-' : ''}baseline.json`, {
    ...baseline, target: tv ? 'webos-tv' : 'desktop-chromium', render: reference,
  });
  await import('./render.ts');
  expect(tv ? runInstalledTv : runDesktop).toHaveBeenCalledWith(
    expect.anything(), tv ? undefined : expect.any(Function), { reference, tolerance: 0.07 });
});

it('compares saved TV data without loading a platform or writing files', async () => {
  const { runDesktop, loadTv, reads, writes } = setup('--device', '--saved', '--check');
  reads.set('benchmarks/tv-baseline.json', { ...baseline, target: 'webos-tv', render: tvRender });
  reads.set('test-output/benchmarks/tv-render-latest.json', tvRender);
  await import('./render.ts');
  expect(runDesktop).not.toHaveBeenCalled();
  expect(loadTv).not.toHaveBeenCalled();
  expect(writes.size).toBe(0);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('rendererCpuMsPerKey'));
});

it('rejects a saved TV measurement from a different device or workload without reconnecting', async () => {
  const { loadTv, reads } = setup('--device', '--saved', '--check');
  reads.set('benchmarks/tv-baseline.json', { ...baseline, target: 'webos-tv', render: tvRender });
  reads.set('test-output/benchmarks/tv-render-latest.json', {
    ...tvRender, profile: { ...tvRender.profile, fingerprint: 'c'.repeat(64) },
  });
  await expect(import('./render.ts')).rejects.toThrow(/Incompatible render/);
  expect(loadTv).not.toHaveBeenCalled();
});

it.each(['--tv', '--against'])('rejects --device with %s before loading the TV platform', async option => {
  const { loadTv } = setup('--device', option, 'input');
  await expect(import('./render.ts')).rejects.toThrow(/Conflicting/);
  expect(loadTv).not.toHaveBeenCalled();
});
