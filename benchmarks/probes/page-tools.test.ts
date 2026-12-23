// @vitest-environment jsdom
import { Linter } from 'eslint';
import { afterEach, expect, it, vi } from 'vitest';
import { pageProbe, pageTools } from './page-tools.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('serializes nested page probes without references to the host module', () => {
  const tools = pageProbe(() => Math.round, round => (value: number) => round(value * 10) / 10);
  const probe = pageProbe(tools, (round, value: number) => round(value));
  expect(probe(1.23)).toBe(1.2);
  const lint = new Linter();
  expect(lint.verify(`(${probe.toString()})(1.23)`, { rules: { 'no-undef': 'error' } })).toEqual([]);
});

it('times out a missing view even when the guide clock is fixed', async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(Date, 'now').mockReturnValue(0);
    const result = pageTools().waitFor('#missing', 50).then(() => 'found', (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(75);
    expect(await Promise.race([result, Promise.resolve('still waiting')])).toBe('Timed out waiting for #missing');
  } finally {
    vi.useRealTimers();
  }
});

it('separates work inside the Guide opening window from full overlapping tasks', () => {
  const tasks = [
    { startTime: 10, duration: 90 }, { startTime: 70, duration: 90 },
    { startTime: 170, duration: 80 }, { startTime: 200, duration: 110 },
  ];
  const window = pageTools().longTaskWindow;
  expect(window(tasks, 100, 200)).toEqual({
    maxLongTaskMs: 90,
    openingLongTasks: [
      { startOffsetMs: -30, durationMs: 90, overlapMs: 60 },
      { startOffsetMs: 70, durationMs: 80, overlapMs: 30 },
    ],
  });
  expect(window([], 100, 200)).toEqual({ maxLongTaskMs: 0, openingLongTasks: [] });
  expect(window(null, 100, 200)).toEqual({ maxLongTaskMs: null, openingLongTasks: null });
});

it('uses the upper sample at percentile boundaries and rounds the mean last', () => {
  const { distribution } = pageTools();
  const values = Array.from({ length: 20 }, (_, index) => 20 - index + 0.04);
  values[0] += 0.4;
  expect(distribution(values)).toEqual({ p50: 11, p95: 20.4, max: 20.4, mean: 10.6 });
  expect(distribution([])).toEqual({ p50: 0, p95: 0, max: 0, mean: 0 });
});

it('measures the handler and first frame from the same key press, counting only frames over 50 ms', async () => {
  let now = 0;
  const keys: [string, number][] = [];
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(document, 'dispatchEvent').mockImplementation((event) => {
    if (event instanceof KeyboardEvent) {
      keys.push([event.key, event.keyCode]);
      now += 3;
    }
    return true;
  });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    now += keys.length === 1 ? 47 : 48;
    callback(now);
  });
  const result = await pageTools().measureKeys('ArrowDown', 40, 2);
  expect(keys).toEqual([['ArrowDown', 40], ['ArrowDown', 40]]);
  expect(result).toMatchObject({ mean: 3, frame: { mean: 50.5 }, framesOver50Ms: 1 });
});
