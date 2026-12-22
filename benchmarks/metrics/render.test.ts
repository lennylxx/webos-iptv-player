import { expect, it } from 'vitest';
import { adaptiveRender, collectedRender, compareReports, processCosts, stableRender, summarize,
  summarizeRender, unsupportedPaths, validCadence, type RenderReport } from './render.ts';
import { BENCHMARK_VERSION } from '../report/version.ts';
import { unavailableTrace } from '../driver/trace.ts';

function sample(target = 'desktop'): RenderReport {
  const tv = target === 'tv';
  return {
    version: BENCHMARK_VERSION, target, timing: 'dispatch', paths: { live: 'a'.repeat(64) },
    profile: { fingerprint: 'b'.repeat(64), keys: 60, rounds: 5 },
    ...summarizeRender({ live: [{ rendererCpuMsPerKey: 9, gpuCpuMsPerKey: tv ? null : 1,
      totalCpuMsPerKey: tv ? null : 10, ...unavailableTrace, drawFramesPerKey: 1, idleDrawFramesPerSecond: 0 }] }),
  };
}

it('rejects slow dispatch despite on-time sends and requires every trusted key', () => {
  const sends = [0, 150, 300];
  expect(validCadence(sends, [0, 200, 300], 150)).toBe(false);
  expect(validCadence(sends, [0, 150], 150)).toBe(false);
  expect(validCadence(sends, [0, 152, 298], 150)).toBe(true);
});

it('does not report a render regression for an incompatible desktop calibration', () => {
  const host = { policy: 'default' as const, platform: 'p1', arch: 'a1', rate: 1, nativeMs: 6, measuredMs: 6,
    idleBefore: 0.8, idleDuring: 0.75 };
  const reference = { ...sample(), host };
  const candidate = { ...sample(), host: { ...host, nativeMs: 15, measuredMs: 15 } };
  candidate.scenes.live.totalCpuMsPerKey = 30;
  expect(() => compareReports(reference, candidate, 2)).toThrow(/not comparable/);
});

it('bounds the final median of every metric, excluding only impossible extremes after four rounds', () => {
  const metrics = sample().scenes.live;
  const rounds = [1, 2, 4, 2.2].map(drawFramesPerKey => ({ ...metrics, drawFramesPerKey }));
  expect(stableRender('live', rounds.slice(0, 3))).toBe(false);
  expect(stableRender('live', rounds)).toBe(true);
  rounds[3].drawFramesPerKey = 3;
  expect(stableRender('live', rounds)).toBe(false);
  expect(adaptiveRender(60, 2)).toBe(false);
  expect(adaptiveRender(30)).toBe(false);
});

it.each([[1.9, 2, 2.1], [0, 2, 2.1, 5]])('requires the same check verdict at both possible medians (%s)', (...values) => {
  const reference = sample();
  const live = values.map(drawFramesPerKey => ({ ...reference.scenes.live, drawFramesPerKey }));
  const next = { ...reference, ...collectedRender({ live }, 5) };
  expect(stableRender('live', live)).toBe(true);
  expect(stableRender('live', live, { reference, tolerance: 0.15 })).toBe(false);
  expect(() => compareReports(reference, next)).toThrow(/Inconclusive/);
  expect(compareReports(reference, next, 1.2).some(row => row.regression)).toBe(false);
});

it('checks early evidence, including four-decimal rounding, against a legacy fixed profile', () => {
  const reference = sample();
  const live = [2, 2.00002, 2.00004].map(drawFramesPerKey => ({ ...reference.scenes.live, drawFramesPerKey }));
  const next = { ...reference, ...collectedRender({ live }, 5) };
  expect(compareReports(reference, next).some(row => row.regression)).toBe(false);
  expect(() => compareReports(reference, { ...next, sceneRounds: { live: 4 } })).toThrow(/early/);
  expect(() => compareReports(reference, { ...next, earlySamples: undefined })).toThrow(/early/);
  next.scenes.live.drawFramesPerKey = 3;
  expect(() => compareReports(reference, next)).toThrow(/early/);
});

it('checks both median bounds when the reference stopped early, even for a full candidate', () => {
  const fixed = sample();
  const row = (rendererCpuMsPerKey: number) => ({ ...fixed.scenes.live, rendererCpuMsPerKey });
  const reference = { ...fixed, ...collectedRender({ live: [9.6, 10, 10].map(row) }, 5) };
  const full = (ms: number) => ({ ...fixed, scenes: { live: row(ms) } });
  expect(() => compareReports(reference, full(11.4))).toThrow(/Inconclusive.*baseline/);
  expect(compareReports(reference, full(11)).some(r => r.regression)).toBe(false);
  expect(compareReports(reference, full(12)).some(r => r.regression)).toBe(true);
  const live = [11, 11, 11.4].map(row);
  expect(stableRender('live', live, { reference, tolerance: 0.15 })).toBe(false);
  expect(() => compareReports(reference, { ...fixed, ...collectedRender({ live }, 5) })).toThrow(/Inconclusive/);
});

it.each(['desktop', 'tv'])('accepts saved separate %s passes but rejects CPU measured under tracing', target => {
  const reference = sample(target), saved = sample(target);
  Object.assign(saved.profile, { mode: 'separate' });
  expect(compareReports(reference, saved)).toEqual(compareReports(reference, reference));
  Object.assign(saved.profile, { mode: 'combined' });
  expect(() => compareReports(saved, saved)).toThrow(/sampled separately/);
});

it('gates measured TV frame costs and requires matching fingerprints', () => {
  const report = sample('tv');
  const next = structuredClone(report);
  next.scenes.live.drawFramesPerKey = 30;
  expect(compareReports(report, next).filter(row => row.regression).map(row => row.name)).toEqual(['drawFramesPerKey']);
  next.scenes.live.rendererCpuMsPerKey = 20;
  expect(compareReports(report, next).filter(row => row.regression)).toHaveLength(2);
  expect(() => compareReports(report, { ...next, profile: { ...next.profile, fingerprint: 'c'.repeat(64) } })).toThrow();
  const missing = { ...report, profile: { ...report.profile, fingerprint: undefined } };
  expect(() => compareReports(missing, missing)).toThrow(/fingerprint/);
});

it.each(['desktop', 'tv'])('rejects undeclared nulls and capability drift in both directions on %s', target => {
  const report = sample(target), next = sample(target);
  expect(next.unsupported).toContain('scenes.live.paintAreaPerKey');
  next.scenes.live.paintAreaPerKey = 0;
  expect(() => compareReports(report, next)).toThrow(/unsupported/);
  next.unsupported = unsupportedPaths(next.scenes);
  expect(() => compareReports(report, next)).toThrow(/capabilities/);
  expect(() => compareReports(next, report)).toThrow(/capabilities/);
  expect(() => summarizeRender({ live: [next.scenes.live, report.scenes.live] })).toThrow(/incomplete/);
  report.unsupported.push('scenes.live.paintAreaPerKey');
  expect(() => compareReports(report, report)).toThrow(/unsupported/);
});

it('rejects matching but unsupported versions and non-dispatch desktop timings on either side', () => {
  const report = sample();
  for (const invalid of [{ ...report, version: 1 }, { ...report, timing: '' }, { ...report, timing: 'send' }]) {
    expect(() => compareReports(invalid, invalid)).toThrow(/format|dispatch/);
    expect(() => compareReports(report, invalid)).toThrow(/format|dispatch/);
    expect(() => compareReports(invalid, report)).toThrow(/format|dispatch/);
  }
});

it('accounts for every renderer by PID and rejects restarted processes', () => {
  const before = ['browser', 'renderer', 'renderer', 'GPU'].map((type, id) => ({ type, id, cpuTime: 1 }));
  const after = before.map(p => ({ ...p, cpuTime: 1 + p.id })).reverse();
  expect(processCosts(before, after, 60)).toEqual({
    rendererCpuMsPerKey: 50, gpuCpuMsPerKey: 50, totalCpuMsPerKey: 100,
  });
  expect(processCosts(before.slice(0, -1), after.slice(1), 60)).toEqual({
    rendererCpuMsPerKey: 50, gpuCpuMsPerKey: null, totalCpuMsPerKey: null,
  });
  after[0].id = 9;
  expect(() => processCosts(before, after, 60)).toThrow(/changed/);
});

it('takes the median of round totals rather than summing independent medians', () => {
  const samples = [[1, 10], [9, 2], [4, 1]].map(([renderer, gpu]) => ({
    renderer, gpu, total: renderer + gpu, optional: null,
  }));
  expect(summarize(samples)).toEqual({ renderer: 4, gpu: 2, total: 11, optional: null });
  expect(() => summarize([...samples, { ...samples[0], optional: 0 }])).toThrow(/incomplete/);
});

it('detects regressions above both the relative and absolute noise floors', () => {
  const report = sample();
  const next = structuredClone(report);
  Object.assign(next.scenes.live, { totalCpuMsPerKey: 11, drawFramesPerKey: 2, idleDrawFramesPerSecond: 60 });
  expect(compareReports(report, next).filter(c => c.regression).map(c => c.name)).toEqual(['idleDrawFramesPerSecond']);
  expect(() => compareReports(report, { ...next, target: 'tv' })).toThrow(/Incompatible/);
  expect(() => compareReports(report, { ...next, paths: {} })).toThrow(/Incompatible/);
  expect(() => compareReports(report, { ...next, profile: { ...report.profile, keys: 30 } })).toThrow(/Incompatible/);
  Reflect.deleteProperty(next.scenes.live, 'drawFramesPerKey');
  expect(() => compareReports(report, next)).toThrow(/Missing/);
});
