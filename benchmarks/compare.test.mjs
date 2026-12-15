import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { budgetFails, budgetRows, formatBudget } from './memory-budget.mjs';

const compare = path.join(import.meta.dirname, 'compare.mjs');
let dir;

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

it.each(['', 'tv-'])('keeps the independent render measurements on a full %sbaseline update', async prefix => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'render-compare-'));
  await mkdir(path.join(dir, 'benchmarks'));
  await mkdir(path.join(dir, 'test-output', 'benchmarks'), { recursive: true });
  const file = path.join(dir, 'benchmarks', `${prefix}baseline.json`);
  const render = { scenes: { live: { totalCpuMsPerKey: 21 } } };
  const latest = { target: prefix ? 'webos-tv' : 'desktop-chromium', suites: { nodes: 50 } };
  await writeFile(file, JSON.stringify({ render, suites: { nodes: 40 } }));
  await writeFile(path.join(dir, 'test-output', 'benchmarks', `${prefix}latest.json`), JSON.stringify(latest));
  await promisify(execFile)(process.execPath, [compare, '--update', ...(prefix ? ['--tv'] : [])], { cwd: dir });
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...latest, render });
});

describe('compare --interactive', () => {
  it('skips a metric that neither report records', async () => {
    // Worker throttle mode records no projection in either report.
    const report = {
      version: 1,
      target: 'desktop',
      interactive: { networks: ['unthrottled'], workerThrottle: true },
      suites: { interactive: { unthrottled: {} } },
    };
    dir = await mkdtemp(path.join(os.tmpdir(), 'bench-compare-'));
    await mkdir(path.join(dir, 'benchmarks'));
    await mkdir(path.join(dir, 'test-output', 'benchmarks'), { recursive: true });
    await writeFile(path.join(dir, 'benchmarks', 'baseline.json'), JSON.stringify(report));
    await writeFile(path.join(dir, 'test-output', 'benchmarks', 'interactive-latest.json'), JSON.stringify(report));
    await expect(promisify(execFile)(process.execPath, [compare, '--interactive'], { cwd: dir }))
      .resolves.toBeDefined();
  });
});

describe('compare', () => {
  const report = (suites) => ({
    version: 1,
    target: 'desktop',
    scale: 10,
    cpuRate: 4,
    browser: 'b',
    keySamples: 3,
    querySamples: 1,
    suites,
  });
  const run = async (baseline, latest) => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'bench-compare-'));
    await mkdir(path.join(dir, 'benchmarks'));
    await mkdir(path.join(dir, 'test-output', 'benchmarks'), { recursive: true });
    await writeFile(path.join(dir, 'benchmarks', 'baseline.json'), JSON.stringify(report(baseline)));
    await writeFile(path.join(dir, 'test-output', 'benchmarks', 'latest.json'), JSON.stringify(report(latest)));
    return promisify(execFile)(process.execPath, [compare], { cwd: dir });
  };

  it('allows a frame metric one missed frame', async () => {
    await expect(run(
      { epg: { firstFrameMs: 16.7 }, parsers: { xmltvPipeline: { maxFrameGapMs: 16.7 } } },
      { epg: { firstFrameMs: 33.4 }, parsers: { xmltvPipeline: { maxFrameGapMs: 33.4 } } },
    )).resolves.toBeDefined();
  });

  it('still fails a frame metric two frames slower', async () => {
    await expect(run({ epg: { firstFrameMs: 16.7 } }, { epg: { firstFrameMs: 50.1 } })).rejects.toThrow();
  });

  it('keeps the small allowance for a handler metric', async () => {
    await expect(run({ epg: { maxLongTaskMs: 16.7 } }, { epg: { maxLongTaskMs: 33.4 } })).rejects.toThrow();
  });

  it('allows refresh heap growth a few MiB of GC noise', async () => {
    const growth = (heapGrowthMiB) => ({ memory: { largePlaylistRefresh: { heapGrowthMiB } } });
    await expect(run(growth(0.2), growth(6))).resolves.toBeDefined();
  });

  it('fails a refresh that keeps one stale list, which the rounds after it hide', async () => {
    const refresh = (firstRefreshHeapDeltaMiB) => ({
      memory: { largePlaylistRefresh: { firstRefreshHeapDeltaMiB, heapGrowthMiB: 0.2 } },
    });
    await expect(run(refresh(1), refresh(6))).resolves.toBeDefined();
    await expect(run(refresh(1), refresh(30))).rejects.toThrow();
  });

  it('refuses to gate refresh heap measured over a different shape', async () => {
    const refresh = (rounds) => ({
      memory: {
        largePlaylistRefresh: {
          rounds, liveEntries: 5, totalEntries: 10, playlistBytes: 4096, heapGrowthMiB: 0.2,
        },
      },
    });
    await expect(run(refresh(4), refresh(4))).resolves.toBeDefined();
    await expect(run(refresh(4), refresh(8)))
      .rejects.toThrow('memory.largePlaylistRefresh rounds mismatch: baseline=4, latest=8');
  });

  it('fails refresh heap growth that keeps a list per round', async () => {
    const growth = (heapGrowthMiB) => ({ memory: { largePlaylistRefresh: { heapGrowthMiB } } });
    await expect(run(growth(0.2), growth(30))).rejects.toThrow();
  });

  const leave = (search) => ({ memory: { afterLeave: { search } } });
  const kept = { pageRetainedMiB: 1, workerRetainedMiB: 0, workersAfter: 0 };

  it('allows the heap a left view retains a few MiB of GC noise', async () => {
    await expect(run(leave(kept), leave({ ...kept, pageRetainedMiB: 8.5, workerRetainedMiB: 7 })))
      .resolves.toBeDefined();
  });

  it('fails a left view that keeps its page or Worker heap', async () => {
    await expect(run(leave(kept), leave({ ...kept, pageRetainedMiB: 30 }))).rejects.toThrow();
    await expect(run(leave(kept), leave({ ...kept, workerRetainedMiB: 30 }))).rejects.toThrow();
  });

  it('fails a single Worker left running after the view is left', async () => {
    await expect(run(leave(kept), leave({ ...kept, workersAfter: 1 }))).rejects.toThrow();
  });

  it('refuses to gate the guide scenario over another guide', async () => {
    const guide = (channels) => ({
      memory: { afterLeave: { guide: { ...kept, channels, programmes: 72, offsetMinutes: 60 } } },
    });
    await expect(run(guide(2000), guide(2000))).resolves.toBeDefined();
    await expect(run(guide(2000), guide(500)))
      .rejects.toThrow('memory.afterLeave.guide channels mismatch: baseline=2000, latest=500');
  });
});

describe('compare --after-leave', () => {
  const report = (afterLeave, extra = {}) => ({
    version: 1,
    target: 'desktop',
    scale: 10,
    cpuRate: 4,
    browser: 'b',
    keySamples: 3,
    querySamples: 1,
    suites: { memory: { afterLeave }, ...extra },
  });
  const kept = { pageRetainedMiB: 1, workerRetainedMiB: 0, workersAfter: 0 };
  const run = async (baseline, latest, update = false) => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'bench-compare-'));
    await mkdir(path.join(dir, 'benchmarks'));
    await mkdir(path.join(dir, 'test-output', 'benchmarks'), { recursive: true });
    await writeFile(path.join(dir, 'benchmarks', 'baseline.json'), JSON.stringify(baseline));
    await writeFile(path.join(dir, 'test-output', 'benchmarks', 'after-leave-latest.json'), JSON.stringify(latest));
    const args = [compare, '--after-leave', ...(update ? ['--update'] : [])];
    return promisify(execFile)(process.execPath, args, { cwd: dir });
  };

  it('gates only the scenarios the run measured', async () => {
    const baseline = report({ search: kept, guide: kept }, { epg: { firstFrameMs: 10 } });
    const { stdout } = await run(baseline, report({ search: kept }));
    expect(stdout).toContain('memory.afterLeave.search.pageRetainedMiB');
    expect(stdout).not.toContain('memory.afterLeave.guide');
    expect(stdout).not.toContain('epg.firstFrameMs');
    await expect(run(baseline, report({ search: { ...kept, workersAfter: 1 } }))).rejects.toThrow();
  });

  it('replaces only the scenarios the run measured', async () => {
    const old = { ...kept, pageRetainedMiB: 3 };
    const baseline = report({ search: old, guide: old }, { epg: { firstFrameMs: 10 } });
    await run(baseline, report({ guide: kept }), true);
    const merged = JSON.parse(await readFile(path.join(dir, 'benchmarks', 'baseline.json'), 'utf8'));
    expect(merged.suites.epg).toEqual({ firstFrameMs: 10 });
    expect(merged.suites.memory.afterLeave).toEqual({ search: old, guide: kept });
  });
});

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
    const rows = peaks => budgetRows({
      target: 'desktop-chromium',
      suites: { interactive: { unthrottled: { m3u: { heap: { totalPeakMiB: peaks } } } } },
    });
    expect(budgetFails(rows({ p50: 240, max: 280 }), true)).toBe(false);
    expect(budgetFails(rows({ p50: 260, max: 280 }), true)).toBe(true);
    expect(budgetFails(rows({ p50: 260, max: 280 }), false)).toBe(false);
  });

  const runCompare = async (mode, file, latest, baseline = latest) => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'bench-compare-'));
    await mkdir(path.join(dir, 'benchmarks'));
    await mkdir(path.join(dir, 'test-output', 'benchmarks'), { recursive: true });
    await writeFile(path.join(dir, 'benchmarks', `${mode === '--tv' ? 'tv-' : ''}baseline.json`), JSON.stringify(baseline));
    await writeFile(path.join(dir, 'test-output', 'benchmarks', file), JSON.stringify(latest));
    const { stdout } = await promisify(execFile)(process.execPath, [compare, ...(mode ? [mode] : [])], { cwd: dir });
    return stdout;
  };

  it('reports an over-budget interactive peak without failing the comparison', async () => {
    const stdout = await runCompare('--interactive', 'interactive-latest.json', {
      version: 1,
      target: 'desktop-chromium',
      interactive: { networks: ['unthrottled'] },
      suites: { interactive: { unthrottled: { m3u: { heap: { totalPeakMiB: { p50: 400, max: 410 } } } } } },
    });
    expect(stdout).toMatch(/interactive\.unthrottled\.m3u\.heap\.totalPeakMiB +400\.0 +160\.0% +410\.0 +164\.0% OVER BUDGET/);
  });

  it('reports an over-budget TV high water without failing the comparison', async () => {
    const stdout = await runCompare('--tv', 'tv-latest.json', { version: 1, scale: 1, ...tvReport });
    expect(stdout).toMatch(/memory\.highWaterMiB +300\.0 +120\.0% +OVER BUDGET/);
    expect(stdout).not.toContain('rendererHighWaterMiB');
  });

  it('says so when a plain desktop run has no budget metrics, ignoring a merged interactive part', async () => {
    const report = {
      version: 1,
      target: 'desktop-chromium',
      suites: {
        memory: { largePlaylist: { peakRssMiB: 1300, peakRssDeltaMiB: 400 } },
        interactive: { unthrottled: { m3u: { heap: { totalPeakMiB: { p50: 400, max: 410 } } } } },
      },
    };
    const stdout = await runCompare(null, 'latest.json', report);
    expect(stdout).toContain('webOS memory budget: 250 MiB');
    expect(stdout).toContain('no applicable metrics in this report (run --interactive or --tv)');
    expect(stdout).not.toContain('OVER BUDGET');
  });
});
