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

it.each(['', 'tv-'])('keeps independent measurements on a full %sbaseline update', async prefix => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'render-compare-'));
  await mkdir(path.join(dir, 'benchmarks'));
  await mkdir(path.join(dir, 'test-output', 'benchmarks'), { recursive: true });
  const file = path.join(dir, 'benchmarks', `${prefix}baseline.json`);
  const render = { scenes: { live: { totalCpuMsPerKey: 21 } } };
  const independent = { render, memoryGrowth: { small: {} }, cacheWrites: { small: {} }, catalog: { movies: {} } };
  const latest = { target: prefix ? 'webos-tv' : 'desktop-chromium', suites: { nodes: 50 } };
  await writeFile(file, JSON.stringify({ ...independent, suites: { nodes: 40 } }));
  await writeFile(path.join(dir, 'test-output', 'benchmarks', `${prefix}latest.json`), JSON.stringify(latest));
  await promisify(execFile)(process.execPath, [compare, '--update', ...(prefix ? ['--tv'] : [])], { cwd: dir });
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...latest, ...independent });
});

describe('profile baselines', () => {
  const profile = { liveEntries: 10, movies: 20, series: 5, programmeTotal: 100 };
  const growth = peak => ({
    label: 'small', ...profile, programmesKept: 100, dropped: 0, cpuRate: 1, browser: 'b',
    combinedPeakMiB: peak, combinedRetainedMiB: 30, firstCandidateMs: 80, allResultsMs: 400,
  });
  const phases = ['cold', 'warm', 'unchanged', 'renewed', 'changed'];
  const writes = phases.map(phase => ({
    label: 'small', phase, cacheTx: 0, userTx: 0, writeRequests: 0, userRequests: 0,
    bodyPuts: 0, metadataPuts: 0, indexPuts: 0, logicalWriteBytes: 0, abortedTx: 0, abortedRequests: 0,
  }));
  const setup = async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'profile-compare-'));
    await mkdir(path.join(dir, 'benchmarks'));
    const output = path.join(dir, 'test-output', 'benchmarks');
    await mkdir(output, { recursive: true });
    const file = path.join(dir, 'benchmarks', 'baseline.json');
    await writeFile(file, JSON.stringify({ target: 'desktop-chromium', suites: {}, memoryGrowth: { other: {} } }));
    return {
      read: async () => JSON.parse(await readFile(file, 'utf8')),
      save: (name, results, extra = {}) => writeFile(path.join(output, name), JSON.stringify({
        profiles: { small: { ...profile, browserVersion: '1', cpuRate: 1 } },
        results, failures: [], ...extra,
      })),
      run: (...args) => promisify(execFile)(process.execPath, [compare, ...args], { cwd: dir }),
      runSelected: (selection, ...args) => promisify(execFile)(process.execPath, [compare, ...args], {
        cwd: dir, env: { ...process.env, BENCHMARK_CACHE_WRITES: selection },
      }),
    };
  };

  it('never substitutes the ordinary report for a saved path without a profile mode', async () => {
    const { save, read, run } = await setup();
    const before = await read();
    await save('latest.json', [], { target: 'desktop-chromium', suites: {} });
    await save('growth-1.json', [growth(120)]);
    const input = 'test-output/benchmarks/growth-1.json';
    await expect(run(input)).rejects.toThrow(/--growth or --cache-writes/);
    await expect(run('--update', input)).rejects.toThrow(/--growth or --cache-writes/);
    expect(await read()).toEqual(before);
  });

  it('keeps other profiles, records the median and maximum, and rejects incompatible growth runs', async () => {
    const { save, read, run } = await setup();
    const files = [];
    for (const peak of [120, 110, 270]) {
      await save(`${peak}.json`, [growth(peak)]);
      files.push(`test-output/benchmarks/${peak}.json`);
    }
    await run('--growth', '--update', ...files);
    expect((await read()).memoryGrowth).toMatchObject({
      other: {}, small: { runs: 3, combinedPeakMiB: 120, maxPeakMiB: 270 },
    });
    const { stdout } = await run('--growth', ...files);
    expect(stdout).toMatch(/memoryGrowth\.small\.combinedPeakMiB.*MAX OVER BUDGET/);
    await save('growth-latest.json', [growth(200)]);
    await expect(run('--growth')).rejects.toMatchObject({ stdout: expect.stringMatching(/combinedPeakMiB.*REGRESSION/) });
    await save('growth-latest.json', [{ ...growth(120), cpuRate: 4 }], {
      profiles: { small: { ...profile, browserVersion: '1', cpuRate: 4 } },
    });
    await expect(run('--growth')).rejects.toThrow(/mismatch/);
    await save('growth-latest.json', [growth(120)], { failures: [{ label: 'other' }] });
    await expect(run('--growth', '--update')).rejects.toThrow(/Incomplete/);
  });

  it('rejects incomplete write phases and detects even one write on a zero-write launch', async () => {
    const { save, read, run } = await setup();
    await save('cache-writes-latest.json', writes);
    await run('--cache-writes', '--update');
    const saved = await read();
    expect(saved.cacheWrites.small.warm.cacheTx).toBe(0);
    await save('warm.json', writes);
    await save('cache-writes-latest.json', writes.map(row => row.phase === 'warm' ? { ...row, cacheTx: 1 } : row));
    await save('repeat.json', writes);
    await expect(run('--cache-writes', ...['warm', 'cache-writes-latest', 'repeat'].map(name =>
      `test-output/benchmarks/${name}.json`))).rejects.toMatchObject({
      stdout: expect.stringMatching(/warm\.cacheTx.*REGRESSION/),
    });

    await save('cache-writes-latest.json', writes.slice(0, -1));
    await expect(run('--cache-writes', '--update')).rejects.toThrow(/Incomplete/);
    expect(await read()).toEqual(saved);
  });

  it('gates median category retention and the worst renewal count without replacing other profiles', async () => {
    const { save, read, run } = await setup();
    const sample = { label: 'small', coldMiB: 1, warmMiB: 1, jumpMiB: 2, renewalTx: 1, renewed: 2 };
    const options = { profiles: { small: { movies: 10, categories: 2, browserVersion: '1' } } };
    await save('catalog-latest.json', [sample], options);
    await run('--catalog', '--update');
    const before = await read();
    expect(before.memoryGrowth).toEqual({ other: {} });
    expect(before.catalog.small).toEqual({
      profile: options.profiles.small, runs: 1, warmMiB: 1, renewalTx: 1,
    });
    await save('catalog-latest.json', [{ ...sample, renewed: 1 }], options);
    await expect(run('--catalog', '--update')).rejects.toThrow(/Incomplete catalog/);
    expect(await read()).toEqual(before);
    await save('catalog-latest.json', [{ ...sample, warmMiB: 25 }], options);
    await expect(run('--catalog')).rejects.toMatchObject({ stdout: expect.stringMatching(/warmMiB.*REGRESSION/) });
    await save('catalog-fast.json', [sample], options);
    await save('catalog-slow.json', [{ ...sample, renewalTx: 2 }], options);
    const dir = 'test-output/benchmarks/';
    await expect(run('--catalog', `${dir}catalog-fast.json`, `${dir}catalog-slow.json`))
      .rejects.toMatchObject({ stdout: expect.stringMatching(/renewalTx.*REGRESSION/) });
  });

  it('keeps signed catalog heap deltas in the median without accepting invalid samples', async () => {
    const { save, read, run } = await setup();
    const sample = { label: 'small', renewalTx: 1, renewed: 2 };
    const options = { profiles: { small: { movies: 10, categories: 2, browserVersion: '1' } } };
    const files = [];
    for (const warmMiB of [-0.25, -0.1, 0.78]) {
      const name = `catalog-${warmMiB}.json`;
      await save(name, [{ ...sample, warmMiB }], options);
      files.push(`test-output/benchmarks/${name}`);
    }
    await run('--catalog', '--update', ...files);
    expect((await read()).catalog.small.warmMiB).toBe(-0.1);
    await save('catalog-latest.json', [{ ...sample, warmMiB: 0.1 }], options);
    expect((await run('--catalog')).stdout).toMatch(/warmMiB.*\+200\.0%/);
    for (const invalid of [{ warmMiB: null }, { warmMiB: -0.1, renewalTx: -1 }]) {
      await save('catalog-latest.json', [{ ...sample, ...invalid }], options);
      await expect(run('--catalog', '--update')).rejects.toThrow(/Incomplete/);
    }
  });

  it('isolates TV profiles from desktop reports, other profiles and ordinary TV measurements', async () => {
    const { save, read, run, runSelected } = await setup();
    const desktop = await read();
    const file = path.join(dir, 'benchmarks', 'tv-baseline.json');
    const original = {
      target: 'webos-tv', device: { modelName: 'tv1' }, suites: { startup: { readyMs: 40 } },
      render: { scenes: {} }, memoryGrowth: { other: { runs: 2 } },
    };
    await writeFile(file, JSON.stringify(original));
    const metadata = {
      target: 'webos-tv', revision: 'a'.repeat(40),
      profiles: { small: {
        ...profile, modelName: 'tv1', sdkVersion: '1', appVersion: '1', browserVersion: '1', cpuRate: 1, quotaBytes: 1000,
      } },
    };
    const sample = {
      ...growth(120), peakRssMiB: 260, retainedRssMiB: 150, rendererHighWaterMiB: 265,
      heapPeakMiB: 100, heapRetainedMiB: 80,
    };
    await save('tv-growth-latest.json', [sample], metadata);
    await run('--tv', '--growth', '--update');
    expect((await run('--tv', '--growth')).stdout).toMatch(/small\.peakRssMiB.*OVER BUDGET/);
    // An installed renderer keeps its lifetime high water across profile reloads.
    await save('tv-growth-latest.json', [{ ...sample, rendererHighWaterMiB: 450 }], metadata);
    const check = await run('--tv', '--growth');
    expect(check.stdout).not.toContain('REGRESSION');
    await save('tv-cache-writes-latest.json', writes, metadata);
    await expect(runSelected('account-m', '--tv', '--update')).rejects.toThrow(/selection mismatch/);
    expect(JSON.parse(await readFile(file, 'utf8')).cacheWrites).toBeUndefined();
    await run('--tv', '--cache-writes', '--update');
    const updated = JSON.parse(await readFile(file, 'utf8'));
    expect(updated).toMatchObject({
      ...original, memoryGrowth: { ...original.memoryGrowth, small: { peakRssMiB: 260, maxPeakRssMiB: 260 } },
      cacheWrites: { small: { warm: { cacheTx: 0 } } },
    });
    const withDevice = fields => ({ ...metadata, profiles: { small: { ...metadata.profiles.small, ...fields } } });
    await save('tv-cache-writes-latest.json', writes, withDevice({ quotaBytes: 2000 }));
    await expect(run('--tv', '--cache-writes')).rejects.toThrow(/profile mismatch/);
    await save('tv-cache-writes-latest.json', writes, withDevice({ modelName: 'other' }));
    await expect(run('--tv', '--cache-writes', '--update')).rejects.toThrow(/TV model mismatch/);
    await save('tv-cache-writes-latest.json', writes, withDevice({ quotaBytes: null }));
    await expect(run('--tv', '--cache-writes', '--update')).rejects.toThrow(/Incomplete TV profile/);
    await save('cache-writes-latest.json', writes);
    await expect(run('--tv', '--cache-writes', '--update', 'test-output/benchmarks/cache-writes-latest.json'))
      .rejects.toThrow(/target mismatch/i);
    await expect(run('--cache-writes', '--update', 'test-output/benchmarks/tv-cache-writes-latest.json'))
      .rejects.toThrow(/target mismatch/i);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(updated);
    expect(await read()).toEqual(desktop);
  });

  it('uses the saved profile model after the ordinary TV baseline moves to another device', async () => {
    const { save, run } = await setup();
    const file = path.join(dir, 'benchmarks', 'tv-baseline.json');
    const original = { target: 'webos-tv', device: { modelName: 'tv1' } };
    await writeFile(file, JSON.stringify(original));
    const metadata = {
      target: 'webos-tv', revision: 'r1',
      profiles: { small: { ...profile, modelName: 'tv1', sdkVersion: '1', appVersion: '1', browserVersion: '1', quotaBytes: 1000 } },
    };
    await save('tv-cache-writes-latest.json', writes, metadata);
    await run('--tv', '--cache-writes', '--update');
    await save('tv-latest.json', [], { ...original, device: { modelName: 'tv2' } });
    await run('--tv', '--update');
    await run('--tv', '--cache-writes');
    await run('--tv', '--cache-writes', '--update');
    metadata.profiles.small.modelName = 'tv2';
    await save('tv-cache-writes-latest.json', writes, metadata);
    await expect(run('--tv', '--cache-writes', '--update')).rejects.toThrow(/TV model mismatch/);
  });

  it('reports TV cache and RSS context without gating it or requiring it on older reports', async () => {
    const { save, run } = await setup();
    const file = path.join(dir, 'benchmarks', 'tv-baseline.json');
    await writeFile(file, JSON.stringify({ target: 'webos-tv', device: { modelName: 'tv1' } }));
    const metadata = {
      target: 'webos-tv', revision: 'r1',
      profiles: { small: { ...profile, modelName: 'tv1', sdkVersion: '1', appVersion: '1', browserVersion: '1', cpuRate: 1, quotaBytes: 1000 } },
    };
    const sample = {
      ...growth(100), peakRssMiB: 150, retainedRssMiB: 100, rendererHighWaterMiB: 180,
      heapPeakMiB: 60, heapRetainedMiB: 40,
    };
    await save('tv-growth-latest.json', [sample], metadata);
    await run('--tv', '--growth', '--update');
    const current = { ...sample, startRssMiB: 90, peakRssDeltaMiB: 60, startCache: { bytes: 120, entries: 2 } };
    await save('tv-growth-latest.json', [current], metadata);
    expect((await run('--tv', '--growth')).stdout).toMatch(/small.*RSS.*90.*60/);
    await run('--tv', '--growth', '--update');
    await save('tv-growth-latest.json', [{ ...current, label: 'other' }, current], {
      ...metadata, profiles: { other: metadata.profiles.small, ...metadata.profiles },
    });
    await run('--tv', '--growth', '--update');
    await save('tv-growth-latest.json', [{ ...current, startRssMiB: 20, peakRssDeltaMiB: 130 }], metadata);
    const { stdout } = await run('--tv', '--growth');
    expect(stdout).toMatch(/small.*after other.*RSS.*90.*60.*-> first.*RSS.*20.*130/);
    expect(stdout).not.toMatch(/REGRESSION/);
    await save('tv-cache-writes-latest.json', [{ ...writes[0], startCache: { bytes: 0, entries: 0 } }, ...writes.slice(1)], metadata);
    await run('--tv', '--cache-writes', '--update');
    await save('tv-cache-writes-latest.json', [{ ...writes[0], startCache: current.startCache }, ...writes.slice(1)], metadata);
    expect((await run('--tv', '--cache-writes')).stdout).toMatch(/small.*cache.*0 bytes.*120 bytes.*2 entries/);
  });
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
    expect(stdout).toContain('no applicable metrics in this report (run --interactive, --growth or --tv)');
    expect(stdout).not.toContain('OVER BUDGET');
  });
});
