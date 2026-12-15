import { expect, it } from 'vitest';
import { compareReports, processCosts, summarize, validCadence } from './render-metrics.mjs';

it('rejects slow dispatch despite on-time sends and requires every trusted key', () => {
  const sends = [0, 150, 300];
  expect(validCadence(sends, [0, 200, 300], 150)).toBe(false);
  expect(validCadence(sends, [0, 150], 150)).toBe(false);
  expect(validCadence(sends, [0, 152, 298], 150)).toBe(true);
});

it('does not gate on shared TV costs or accept unmatched or historical TV runs', () => {
  const report = {
    version: 1, target: 'tv', profile: { fingerprint: 'a'.repeat(64) },
    scenes: { live: { rendererCpuMsPerKey: 12, gpuCpuMsPerKey: 1, totalCpuMsPerKey: 13 } },
  };
  const next = structuredClone(report);
  Object.assign(next.scenes.live, { gpuCpuMsPerKey: 30, totalCpuMsPerKey: 42 });
  expect(compareReports(report, next).some(row => row.regression)).toBe(false);
  next.scenes.live.rendererCpuMsPerKey = 20;
  expect(compareReports(report, next).some(row => row.regression)).toBe(true);
  expect(() => compareReports(report, { ...next, profile: { fingerprint: 'b'.repeat(64) } })).toThrow();
  const legacy = { ...report, profile: {} };
  expect(() => compareReports(legacy, legacy)).toThrow(/fingerprint/);
});

it('accounts for every renderer by PID and rejects restarted processes', () => {
  const before = ['browser', 'renderer', 'renderer', 'GPU'].map((type, id) => ({ type, id, cpuTime: 1 }));
  const after = before.map(p => ({ ...p, cpuTime: 1 + p.id })).reverse();
  expect(processCosts(before, after, 60)).toEqual({
    rendererCpuMsPerKey: 50, gpuCpuMsPerKey: 50, totalCpuMsPerKey: 100,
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
  const report = {
    version: 1, target: 'desktop', profile: { keys: 60 }, paths: { live: 'path1' },
    scenes: { live: { totalCpuMsPerKey: 10, drawFramesPerKey: 1, idleDrawFramesPerSecond: 0 } },
  };
  const next = structuredClone(report);
  Object.assign(next.scenes.live, { totalCpuMsPerKey: 11, drawFramesPerKey: 2, idleDrawFramesPerSecond: 60 });
  expect(compareReports(report, next).filter(c => c.regression).map(c => c.name)).toEqual(['idleDrawFramesPerSecond']);
  expect(() => compareReports(report, { ...next, target: 'tv' })).toThrow(/Incompatible/);
  expect(() => compareReports(report, { ...next, paths: {} })).toThrow(/Incompatible/);
  expect(() => compareReports(report, { ...next, profile: { keys: 30 } })).toThrow(/Incompatible/);
  delete next.scenes.live.drawFramesPerKey;
  expect(() => compareReports(report, next)).toThrow(/Missing/);
});
