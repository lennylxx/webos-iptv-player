import { describe, expect, it } from 'vitest';
import { budgetFails, budgetRows, formatBudget } from './memory-budget.ts';

describe('webOS memory budget', () => {
  const tvReport = {
    target: 'webos-tv',
    suites: {
      parsers: { xmltvPipeline: { peakRssMiB: 220, peakRssDeltaMiB: 90, rendererHighWaterMiB: 300 } },
      memory: {
        rssMiB: 70,
        highWaterMiB: 300,
        largePlaylist: { peakRssMiB: 125, peakRssDeltaMiB: 60, baselineRssMiB: 65, rendererHighWaterMiB: 300 },
        // No sampler: peakRssMiB is the VmHWM fallback.
        largePlaylistFiltered: { peakRssMiB: 300, peakRssDeltaMiB: null, rendererHighWaterMiB: 300 },
        largePlaylistRefresh: { peakRssMiB: 140, rendererHighWaterMiB: 300 },
      },
    },
  };

  it('reports the TV renderer high water once and only sampled phase peaks', () => {
    expect(budgetRows(tvReport).map(row => [row.metric, row.valueMiB])).toEqual([
      ['memory.highWaterMiB', 300],
      ['parsers.xmltvPipeline.peakRssMiB', 220],
      ['memory.largePlaylist.peakRssMiB', 125],
      ['memory.largePlaylistRefresh.peakRssMiB', 140],
    ]);
  });

  it('reads interactive heap peaks but never desktop RSS', () => {
    const rows = budgetRows({
      target: 'desktop-chromium',
      suites: {
        memory: { largePlaylist: { peakRssMiB: 1300, peakRssDeltaMiB: 400, retainedRssMiB: 1250 } },
        interactive: { unthrottled: { m3u: { heap: { totalPeakMiB: { p50: 240, max: 280 }, retainedMiB: { p50: 100 } } } } },
      },
    });
    expect(rows).toEqual([{
      metric: 'interactive.unthrottled.m3u.heap.totalPeakMiB',
      valueMiB: 240,
      share: 0.96,
      over: false,
      maxMiB: 280,
      maxShare: 1.12,
      maxOver: true,
    }]);
  });

  it.each(['desktop-chromium', 'webos-tv'])('reports measured growth peaks only on %s', target => {
    const rows = budgetRows({ target, suites: { memoryGrowth: {
      a: { combinedPeakMiB: null, peakRssMiB: 245, maxPeakRssMiB: 280 },
      b: { combinedPeakMiB: 220, maxPeakMiB: 240, peakRssMiB: null },
      c: { combinedPeakMiB: null, peakRssMiB: null },
    } } });
    expect(rows.map(row => [row.metric, row.valueMiB, row.maxMiB])).toEqual([
      ['memoryGrowth.a.peakRssMiB', 245, 280],
      ['memoryGrowth.b.combinedPeakMiB', 220, 240],
    ]);
  });

  it('marks a p50 or only a max over the budget', () => {
    const rows = budgetRows({
      target: 'desktop-chromium',
      suites: {
        interactive: {
          unthrottled: {
            a: { heap: { totalPeakMiB: { p50: 300, max: 310 } } },
            b: { heap: { totalPeakMiB: { p50: 240, max: 280 } } },
            c: { heap: { totalPeakMiB: { p50: 125, max: 130 } } },
          },
        },
      },
    });
    const lines = formatBudget(rows);
    expect(lines[0]).toContain('250 MiB');
    expect(lines[0]).toContain('report only');
    expect(lines[2]).toMatch(/300\.0 +120\.0% +310\.0 +124\.0% OVER BUDGET$/);
    expect(lines[3]).toMatch(/240\.0 +96\.0% +280\.0 +112\.0% MAX OVER BUDGET$/);
    expect(lines[4]).toMatch(/125\.0 +50\.0% +130\.0 +52\.0%$/);
    expect(lines.join('\n')).toContain('sum of the page and Worker JS heaps');
  });

  it('gates only a p50 over the budget once enforced', () => {
    const rows = (peaks: { p50: number; max: number }) => budgetRows({
      target: 'desktop-chromium',
      suites: { interactive: { unthrottled: { m3u: { heap: { totalPeakMiB: peaks } } } } },
    });
    expect(budgetFails(rows({ p50: 240, max: 280 }), true)).toBe(false);
    expect(budgetFails(rows({ p50: 260, max: 280 }), true)).toBe(true);
    expect(budgetFails(rows({ p50: 260, max: 280 }), false)).toBe(false);
  });
});
