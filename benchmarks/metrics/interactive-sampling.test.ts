import { expect, it } from 'vitest';
import { decidedInteractive, exceedsAllowance } from './interactive-sampling.ts';
import { aggregateInteractiveRuns } from './statistics.ts';

function run(ms: number, peak = 248, visible = 10) {
  return {
    live: { appInteractiveMs: ms, appVisibleMs: visible },
    heap: { totalPeakMiB: peak, totalRetainedMiB: 12 },
    search: { inputReadyMs: 5, firstCandidateMs: 70, allResultsMs: 300 },
  };
}

const base = { link: { searchSteady: aggregateInteractiveRuns([run(200)]) } };
const settled = (samples: object[]) => decidedInteractive(base, 'link', 'searchSteady', samples);

it('stops when three samples agree on every gate and warning, on either side of the limit', () => {
  expect(settled([run(300), run(200), run(240)])).toBe(true);
  expect(settled([run(300), run(301), run(305)])).toBe(false);
  expect(settled([run(300), run(301), run(305), run(320)])).toBe(true);
  expect(settled([run(300), run(301), run(305), run(200)])).toBe(false);
  expect(settled([run(300), run(200), run(240, 248, 200)])).toBe(false);
  expect(settled([run(300), run(200), run(240, 252)])).toBe(false);
  expect(settled([run(300), run(200), {}])).toBe(false);
});

it('preserves every possible five-run decision when stopping after three or four', () => {
  for (let mask = 0; mask < 32; mask++) {
    const values = Array.from({ length: 5 }, (_, i) => mask & (1 << i) ? 300.1 : 300);
    const samples = values.map(ms => run(ms));
    const verdict = (n: number) =>
      exceedsAllowance(200, aggregateInteractiveRuns(samples.slice(0, n)).live.appInteractiveMs.p50, 100);
    for (const count of [3, 4]) {
      if (settled(samples.slice(0, count))) expect(verdict(count)).toBe(verdict(5));
    }
  }
});
