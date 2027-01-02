import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { footprintProfile } from '../fixtures/profiles.ts';
import { INTERACTIVE_DEFAULT_NETWORKS, INTERACTIVE_FLOWS } from '../fixtures/interactive.ts';
import { formatBaseline, parseBaseline } from './format.ts';
import { coreDiagnostics, interactiveMetrics, performanceMetricPaths } from './paths.ts';
import { reportDirectory } from '../report/writer.ts';
import { aggregateInteractiveRuns } from '../metrics/statistics.ts';

const compare = path.join(import.meta.dirname, 'compare.ts');
const desktop = { version: 2, target: 'desktop-chromium' } as const;
const host = { policy: 'default', platform: 'p1', arch: 'a1', rate: 1, nativeMs: 6, measuredMs: 6,
  idleBefore: 0.8, idleDuring: 0.75 };
const device = { modelName: 'tv1', sdkVersion: '1', screen: '1920x1080', userAgent: '1' };
const television = { version: 2, target: 'webos-tv', device } as const;

function memoryFootprint(tvDevice?: typeof device) {
  const profile = tvDevice ? footprintProfile(tvDevice.userAgent, tvDevice) : footprintProfile('1');
  return {
    profile, indexedProgrammes: profile.programmeTotal,
    pageHeapMiB: 98, workerHeapMiB: 68, retainedRssMiB: 200, unsupported: [],
    pageMiB: 103, workerMiB: 72, m3uAllocatedMiB: 350, xmltvAllocatedMiB: 165, posterWidthPx: 342,
  };
}

let dir: string;
const temporary = new Set<string>();

async function workspace() {
  const pathName = await mkdtemp(path.resolve('bench-compare-'));
  temporary.add(pathName);
  await mkdir(path.join(pathName, 'benchmarks'));
  await mkdir(path.join(pathName, 'test-output', 'benchmarks'), { recursive: true });
  return pathName;
}

const readBaseline = async (file: string) => parseBaseline(await readFile(file, 'utf8'));

afterEach(async () => {
  for (const name of temporary) await rm(name, { recursive: true, force: true });
  temporary.clear();
});

it.each(['', 'tv-'])('updates only %slogos and catches regressions in both scroll and load costs', async prefix => {
  dir = await workspace();
  const target = prefix ? television : desktop;
  const file = path.join(dir, 'benchmarks', prefix + 'baseline.json');
  const latest = path.join(dir, 'test-output', 'benchmarks', prefix + 'logos-latest.json');
  const run = (...args: string[]) => promisify(execFile)(process.execPath,
    [compare, '--logos', ...args, ...(prefix ? ['--tv'] : [])], { cwd: dir });
  await writeFile(file, formatBaseline({ ...target, suites: { nodes: 50 } }));
  const row = { frameP95: 17, handlerP95: 1, slowFrames: 0, requests: 12, fillMs: 300 };
  const logos = Object.fromEntries(['live', 'sidebar', 'schedule', 'timeline'].map(scene =>
    [scene, { none: { ...row, requests: 0 }, png: { ...row }, broken: { ...row } }]));
  const save = () => writeFile(latest, JSON.stringify({
    ...target, browser: '1', ...(!prefix && { host }),
    logos: { channels: 1000, keys: 48, delayMs: 40, rounds: 3, browser: '1', pngBytes: 50000 },
    suites: { logos },
  }));
  await save();
  await run('--update');
  expect((await readBaseline(file)).suites).toEqual({ nodes: 50, logos });
  await run();
  logos.live.png.requests = 37;
  logos.timeline.png.frameP95 = 30;
  await save();
  await expect(run()).rejects.toMatchObject({ stdout: expect.stringMatching(/logos.live.png.requests.*REGRESSION/) });
  delete logos.sidebar;
  await save();
  await expect(run('--update')).rejects.toThrow(/Incomplete logos/);
});

it.each(['', 'tv-'])('keeps independent measurements on a full %sbaseline update', async prefix => {
  dir = await workspace();
  const file = path.join(dir, 'benchmarks', `${prefix}baseline.json`);
  const render = { version: 2, target: prefix ? television.target : desktop.target, scenes: { live: { totalCpuMsPerKey: 21 } } };
  const independent = { render, memoryGrowth: { small: {} }, cacheWrites: { small: {} }, catalog: { movies: {} } };
  const metadata = { ...(prefix ? television : desktop), scale: 10, cpuRate: 1, keySamples: 3, querySamples: 1 };
  const memory = { footprint: memoryFootprint(prefix ? device : undefined) };
  const latest = {
    ...metadata,
    suites: { memory, nodes: 50, channelList: { navigation: { p95: 20, samples: [10, 15, 20] } } },
  };
  await writeFile(file, formatBaseline({ ...metadata, ...independent, suites: { memory } }));
  await writeFile(path.join(dir, 'test-output', 'benchmarks', `${prefix}latest.json`), JSON.stringify(latest));
  await promisify(execFile)(process.execPath, [compare, '--update', ...(prefix ? ['--tv'] : [])], { cwd: dir });
  expect(await readBaseline(file)).toEqual({
    ...metadata, ...independent, suites: { memory, nodes: 50, channelList: { navigation: { p95: 20 } } },
  });
});

describe('complete runs', () => {
  it.each([['core', 'timeline', 'epg.timeline.firstFrameMs'], ['after-leave', 'guide', 'memory.afterLeave.guide.pageRetainedMiB']])(
    'rejects an absent %s scene even when setup produced a valid time', async (suite, scene, required) => {
      dir = await workspace();
      const env = { ...process.env, BENCHMARK_SUITE: suite, BENCHMARK_SCENE: scene };
      const target = path.join(dir, reportDirectory(env));
      await mkdir(target, { recursive: true });
      const report = { ...desktop, suites: { startup: { readyMs: 300 } } };
      await writeFile(path.join(dir, 'benchmarks', 'baseline.json'), formatBaseline(report));
      await writeFile(path.join(target, suite === 'core' ? 'latest.json' : 'after-leave-latest.json'),
        JSON.stringify({ ...report, partialSuites: [scene] }));
      await expect(promisify(execFile)(process.execPath, [compare], { cwd: dir, env })).rejects.toThrow(required);
    });

  const run = (...args: string[]) => promisify(execFile)(process.execPath, [compare, ...args], {
    cwd: dir, env: { ...process.env, BENCHMARK_ALL: '1' },
  });
  const save = (name: string, report: object) =>
    writeFile(path.join(dir, 'test-output', 'benchmarks', `${name}latest.json`), JSON.stringify(report));

  it('rejects a busy desktop before reporting regressions or overwriting the reference', async () => {
    dir = await workspace();
    const file = path.join(dir, 'benchmarks', 'baseline.json');
    const suites = measured([...performanceMetricPaths, ...coreDiagnostics]);
    const memory = { ...suites.memory as object, footprint: memoryFootprint() };
    const complete = { ...desktop, host, suites: { ...suites, memory } };
    await save('', complete);
    await run('--update');
    await run();
    const before = await readFile(file, 'utf8');
    await save('', { ...complete, host: { ...host, idleDuring: 0.2 } });
    await expect(run()).rejects.toMatchObject({
      stderr: expect.stringContaining('busy host'), stdout: expect.not.stringContaining('REGRESSION'),
    });
    await expect(run('--update')).rejects.toThrow(/busy host/);
    expect(await readFile(file, 'utf8')).toBe(before);
    await save('', { ...complete, host: undefined });
    await expect(run()).rejects.toThrow(/missing CPU calibration/);
  });

  function measured(paths: string[]) {
    const suites: Record<string, unknown> = {};
    for (const path of paths) {
      const keys = path.split('.');
      const leaf = keys.pop()!;
      let node = suites;
      for (const key of keys) node = (node[key] ??= {}) as Record<string, unknown>;
      node[leaf] = 1;
    }
    return suites;
  }

  it('requires TV Timeline input and distinguishes unavailable long tasks from missing data', async () => {
    dir = await workspace();
    const suites = measured([...performanceMetricPaths, ...coreDiagnostics]);
    const memory = { ...suites.memory as object, footprint: memoryFootprint(device) };
    const epg = suites.epg as Record<string, unknown>;
    const complete = { ...television, suites: { ...suites, memory } };
    await save('tv-', { ...television, suites: { ...suites, memory, epg: { ...epg, timeline: {} } } });
    await expect(run('--tv', '--update')).rejects.toThrow(/epg\.timeline\.firstFrameMs/);
    await save('tv-', complete);
    await run('--tv', '--update');
    epg.maxLongTaskMs = null;
    await save('tv-', { ...television, suites: { ...suites, memory, unsupported: ['epg.maxLongTaskMs'] } });
    await expect(run('--tv')).rejects.toMatchObject({ stderr: expect.stringContaining('Missing metric: epg.maxLongTaskMs') });
    await run('--tv', '--update');
    expect((await run('--tv')).stdout).toContain('Unsupported: epg.maxLongTaskMs');
    delete epg.maxLongTaskMs;
    await save('tv-', complete);
    await expect(run('--tv', '--update')).rejects.toThrow(/missing epg\.maxLongTaskMs/);
  });

  it('requires all measured core scenarios, not just a footprint or a partial run', async () => {
    dir = await workspace();
    const file = path.join(dir, 'benchmarks', 'baseline.json');
    const suites = measured([...performanceMetricPaths, ...coreDiagnostics]);
    const memory = { ...suites.memory as object, footprint: memoryFootprint() };
    const complete = { ...desktop, suites: { ...suites, memory } };
    await save('', complete);
    await run('--update');
    await run();
    const before = await readFile(file, 'utf8');
    for (const [report, error] of [
      [{ ...complete, partialSuites: ['core'] }, /partial|only core/i],
      [{ ...desktop, suites }, /footprint/i],
      [{ ...desktop, suites: { ...suites, memory: { ...memory, afterLeave: {} } } }, /memory\.afterLeave/],
      [{ ...desktop, suites: { ...suites, memory, epg: {} } }, /epg\.firstFrameMs/],
      [{ ...desktop, suites: { ...suites, memory, parental: measured(performanceMetricPaths).parental } }, /framesOver50Ms/],
    ] as const) {
      await save('', report);
      await expect(run()).rejects.toThrow(error);
      await expect(run('--update')).rejects.toThrow(error);
      expect(await readFile(file, 'utf8')).toBe(before);
    }
  });

  describe.each([undefined, 'unthrottled'])('interactive reports with warm network %s', warmNetwork => {
    const networks = INTERACTIVE_DEFAULT_NETWORKS;
    const flows = INTERACTIVE_FLOWS;
    const interactive = { networks, flows, workerThrottle: true, warmNetwork };
    const paths = networks.flatMap(n => interactiveMetrics
      .filter(m => !warmNetwork || n === warmNetwork || !m.includes('Warm.'))
      .map(m => `interactive.${n}.${m}.p50`));
    const unsupported = paths.filter(key => key.endsWith('.projectedReadyMs.p50'));
    const complete = { ...desktop, interactive, unsupported, suites: measured(paths) };
    const task = 'search.index';
    const work = (complete.suites.interactive as Record<string, { m3u: { work: Record<string, unknown> } }>)[networks[0]].m3u.work;
    work.workerTasks = { [task]: { busyMs: { p50: null } } };
    for (const key of unsupported) {
      const node = key.split('.').slice(0, -1).reduce<Record<string, unknown>>(
        (obj, field) => obj[field] as Record<string, unknown>, complete.suites);
      node.p50 = null;
    }
    unsupported.push(`interactive.${networks[0]}.m3u.work.workerTasks.${task}.busyMs.p50`);

    it('accepts every scheduled combination and rejects a partial standalone update', async () => {
      dir = await workspace();
      const file = path.join(dir, 'benchmarks', 'baseline.json');
      await writeFile(file, formatBaseline({ ...desktop, suites: {} }));
      await save('interactive-', complete);
      await run('--interactive', '--update');
      await run('--interactive');
      const before = await readFile(file, 'utf8');
      await save('interactive-', { ...complete, interactive: { ...interactive, flows: ['m3u'] } });
      await expect(promisify(execFile)(process.execPath, [compare, '--interactive', '--update'], { cwd: dir }))
        .rejects.toThrow(/incomplete interactive/i);
      expect(await readFile(file, 'utf8')).toBe(before);
    });

    it.each([
      ['a missing network', { interactive: { ...interactive, networks: networks.slice(1) } }],
      ['an unknown warm network', { interactive: { ...interactive, warmNetwork: 'missing' } }],
      ['a missing flow', { interactive: { ...interactive, flows: flows.slice(1) } }],
      ['undeclared unsupported metrics', { unsupported: [] }],
      ['a missing cold search', { unsupported: [], suites: measured(paths.filter(p => !p.startsWith('interactive.50mbps.searchCold.'))) }],
      ['empty suites', { unsupported: [], suites: {} }],
    ] as const)('rejects %s without changing the baseline', async (_reason, changes) => {
      dir = await workspace();
      const file = path.join(dir, 'benchmarks', 'baseline.json');
      const before = formatBaseline(complete);
      await writeFile(file, before);
      await save('interactive-', { ...complete, ...changes });
      await expect(run('--interactive')).rejects.toThrow(/incomplete interactive/i);
      await expect(run('--interactive', '--update')).rejects.toThrow(/incomplete interactive/i);
      expect(await readFile(file, 'utf8')).toBe(before);
    });
  });

  it('merges a standalone core update into the candidate without losing unmeasured after-leave scenarios', async () => {
    dir = await workspace();
    const file = path.join(dir, 'benchmarks', 'baseline.json');
    const candidate = path.join(dir, 'candidate.json');
    const footprint = memoryFootprint();
    const kept = { pageRetainedMiB: 2, workerRetainedMiB: 1, workersAfter: 0 };
    const report = (afterLeave: object) => ({ ...desktop, suites: { memory: { footprint, afterLeave } } });
    const original = formatBaseline(report({ phone: kept }));
    await writeFile(file, original);
    await writeFile(candidate, formatBaseline(report({ guide: kept, search: kept })));
    const search = { ...kept, pageRetainedMiB: 3 };
    await save('', report({ search }));
    await promisify(execFile)(process.execPath, [compare, '--update'], {
      cwd: dir, env: { ...process.env, BENCHMARK_CANDIDATE: candidate },
    });
    expect(await readFile(file, 'utf8')).toBe(original);
    expect(await readBaseline(candidate)).toEqual(report({ guide: kept, search }));
  });
});

describe('report format', () => {
  const report = { ...desktop, suites: { memory: { footprint: memoryFootprint() } } };

  it.each([undefined, 1])('rejects version %s on either side without overwriting the baseline', async version => {
    dir = await workspace();
    const file = path.join(dir, 'benchmarks', 'baseline.json');
    const input = path.join(dir, 'test-output', 'benchmarks', 'latest.json');
    const invalid = JSON.stringify({ ...report, version });
    const valid = formatBaseline(report);
    for (const oldBaseline of [false, true]) {
      const stored = oldBaseline ? invalid : valid;
      await writeFile(file, stored);
      await writeFile(input, oldBaseline ? JSON.stringify(report) : invalid);
      for (const args of [[], ['--update']]) {
        await expect(promisify(execFile)(process.execPath, [compare, ...args], { cwd: dir }))
          .rejects.toThrow(/version|format/i);
        expect(await readFile(file, 'utf8')).toBe(stored);
      }
    }
  });

  it('requires a footprint even for the first full update', async () => {
    dir = await workspace();
    await writeFile(path.join(dir, 'test-output', 'benchmarks', 'latest.json'), JSON.stringify({ ...desktop, suites: {} }));
    await expect(promisify(execFile)(process.execPath, [compare, '--update'], { cwd: dir }))
      .rejects.toThrow(/footprint/i);
    await expect(readFile(path.join(dir, 'benchmarks', 'baseline.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('compares a partial run only on measured metrics and never updates from it', async () => {
    dir = await workspace();
    const file = path.join(dir, 'benchmarks', 'tv-baseline.json');
    const input = path.join(dir, 'test-output', 'benchmarks', 'tv-latest.json');
    const baseline = { ...television, suites: { epg: { firstFrameMs: 10 }, memory: { footprint: memoryFootprint(device) } } };
    await writeFile(file, formatBaseline(baseline));
    const save = (firstFrameMs: number) => writeFile(input, JSON.stringify({
      ...television, partialSuites: ['epg'], suites: { epg: { firstFrameMs } },
    }));
    const run = (...args: string[]) => promisify(execFile)(process.execPath, [compare, '--tv', ...args], { cwd: dir });
    await save(10);
    expect((await run()).stdout).toContain('epg.firstFrameMs');
    await expect(run('--update')).rejects.toThrow(/partial|only epg/i);
    expect(await readBaseline(file)).toEqual(baseline);
    await save(50);
    await expect(run()).rejects.toMatchObject({ stdout: expect.stringMatching(/epg\.firstFrameMs.*REGRESSION/) });
  });
});

describe('profile baselines', () => {
  const profile = { liveEntries: 10, movies: 20, series: 5, programmeTotal: 100 };
  const growth = (peak: number) => ({
    label: 'small', ...profile, programmesKept: 100, dropped: 0, cpuRate: 1, browser: 'b',
    heapPeakMiB: 100, heapRetainedMiB: 20, peakRssMiB: 160, retainedRssMiB: 90, unsupported: [],
    combinedPeakMiB: peak, combinedRetainedMiB: 30, firstCandidateMs: 80, allResultsMs: 400,
  });
  const phases = ['cold', 'warm', 'unchanged', 'renewed', 'changed'];
  const writes = phases.map(phase => ({
    label: 'small', phase, cacheTx: 0, userTx: 0, writeRequests: 0, userRequests: 0,
    bodyPuts: 0, metadataPuts: 0, indexPuts: 0, logicalWriteBytes: 0, abortedTx: 0, abortedRequests: 0,
  }));
  const setup = async () => {
    dir = await workspace();
    const output = path.join(dir, 'test-output', 'benchmarks');
    const file = path.join(dir, 'benchmarks', 'baseline.json');
    await writeFile(file, formatBaseline({ ...desktop, suites: {}, memoryGrowth: { other: {} } }));
    return {
      read: () => readBaseline(file),
      save: (name: string, results: object[], extra: object = {}) => writeFile(path.join(output, name), JSON.stringify({
        ...desktop,
        profiles: { small: { ...profile, browserVersion: '1', cpuRate: 1 } },
        results, failures: [], ...extra,
      })),
      run: (...args: string[]) => promisify(execFile)(process.execPath, [compare, ...args], { cwd: dir }),
      runSelected: (selection: string, ...args: string[]) => promisify(execFile)(process.execPath, [compare, ...args], {
        cwd: dir, env: { ...process.env, BENCHMARK_CASE: selection },
      }),
    };
  };

  it.each([{ version: 1 }, { version: undefined }, { target: undefined }, { target: 'desktop' }])(
    'rejects an invalid saved profile header %j even alongside a valid report', async invalid => {
      const { save, read, run } = await setup();
      const before = await read();
      await save('valid.json', [growth(120)]);
      await save('invalid.json', [growth(120)], invalid);
      await expect(run('--growth', '--update', 'test-output/benchmarks/valid.json', 'test-output/benchmarks/invalid.json'))
        .rejects.toThrow(/version|format|target/i);
      expect(await read()).toEqual(before);
    },
  );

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

  it('rejects missing channel associations even when the full guide loaded', async () => {
    const { save, read, run } = await setup();
    const label = 'epg-shared';
    const sample = { ...growth(120), label, liveEntries: 25000, programmeTotal: 100000, programmesKept: 100000 };
    const workload = { ...profile, liveEntries: 25000, programmeTotal: 100000, cpuRate: 1 };
    await save('growth-latest.json', [sample], { profiles: { [label]: workload } });
    await expect(run('--growth', '--update')).rejects.toThrow(/Incomplete epg-shared guide/);
    const profiles = { [label]: { ...workload, epgChannels: 10000, epgProgrammes: 10 } };
    await save('growth-latest.json', [{ ...sample, indexedProgrammes: 100000 }], { profiles });
    await expect(run('--growth', '--update')).rejects.toThrow(/Incomplete epg-shared guide/);
    await save('growth-latest.json', [{ ...sample, indexedProgrammes: 250000 }], { profiles });
    await run('--growth', '--update');
    expect((await read()).memoryGrowth).toMatchObject({ [label]: { indexedProgrammes: 250000, programmesKept: 100000 } });
  });

  it('requires and compares the focused search metrics for the sparse guide', async () => {
    const { save, read, run } = await setup();
    const label = 'epg-sparse';
    const workload = { ...profile, liveEntries: 100, epgChannels: 10000, epgProgrammes: 10, programmeTotal: 100000 };
    const profiles = { [label]: { ...workload, cpuRate: 1 } };
    const sample = { ...growth(120), ...workload, label, programmesKept: 100000, indexedProgrammes: 1000 };
    const metrics = { longQueryScoreBytes: 404100, visibleTokenBytes: 16800, ask1000Ms: 2 };
    await save('growth-latest.json', [sample], { profiles });
    await expect(run('--growth', '--update')).rejects.toThrow(/Incomplete memoryGrowth sample/);
    await save('growth-latest.json', [{ ...sample, ...metrics, longQueryScoreBytes: 0 }], { profiles });
    await expect(run('--growth', '--update')).rejects.toThrow(/Incomplete memoryGrowth sample/);
    await save('growth-latest.json', [{ ...sample, ...metrics }], { profiles });
    await run('--growth', '--update');
    expect((await read()).memoryGrowth).toMatchObject({ [label]: metrics });
    await save('growth-latest.json', [{ ...sample, ...metrics, visibleTokenBytes: 8400000 }], { profiles });
    await expect(run('--growth')).rejects.toMatchObject({ stdout: expect.stringMatching(/visibleTokenBytes.*REGRESSION/) });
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
      other: {}, small: { runs: 3, combinedPeakMiB: 120, maxPeakMiB: 270, unsupported: [],
        heapPeakMiB: 100, heapRetainedMiB: 20, peakRssMiB: 160, maxPeakRssMiB: 160, retainedRssMiB: 90 },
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

  it('checks all saved host samples when combining or comparing profile runs', async () => {
    const { save, run } = await setup();
    await save('growth-latest.json', [growth(120)], { host });
    await run('--growth', '--update');
    await run('--growth');
    await save('other.json', [growth(200)], { host: { ...host, nativeMs: 9, measuredMs: 9 } });
    await expect(run('--growth', 'test-output/benchmarks/other.json')).rejects.toThrow(/nativeMs/);
    await expect(run('--growth', '--update', 'test-output/benchmarks/growth-latest.json',
      'test-output/benchmarks/other.json')).rejects.toThrow(/nativeMs/);
  });

  it.each([
    [{ idleBefore: 0.71 }, { idleBefore: 0.89 }, /CPU load/],
    [{ nativeMs: 5.2, measuredMs: 5.2 }, {}, /nativeMs/],
  ] as const)('rejects mutually incompatible samples before merging: %j', async (second, third, error) => {
    const { save, read, run } = await setup();
    const before = await read();
    const files = [];
    for (const [index, changes] of [{}, second, third].entries()) {
      await save(`${index}.json`, [growth(120)], { host: { ...host, ...changes } });
      files.push(`test-output/benchmarks/${index}.json`);
    }
    await expect(run('--growth', '--update', ...files)).rejects.toThrow(error);
    expect(await read()).toEqual(before);
  });

  it('requires exact growth support declarations and consistent measurements across runs', async () => {
    const { assertProfileSupport, profileBaseline } = await import('./profile-baseline.ts');
    const report = (changes: object) => ({
      ...desktop, profiles: { small: { ...profile, cpuRate: 1 } }, results: [{ ...growth(120), ...changes }],
    });
    for (const invalid of [
      { unsupported: undefined }, { unsupported: 'peakRssMiB' }, { unsupported: [42] },
      { unsupported: ['unknown'] }, { unsupported: ['peakRssMiB'] }, { combinedPeakMiB: null },
      { peakRssMiB: undefined, unsupported: ['peakRssMiB'] },
      { peakRssMiB: null, unsupported: ['peakRssMiB', 'peakRssMiB'] },
      { heapPeakMiB: null, unsupported: ['heapPeakMiB'] }, { allResultsMs: null, unsupported: ['allResultsMs'] },
      { heapRetainedMiB: 0 }, { retainedRssMiB: -1 }, { firstCandidateMs: NaN },
    ]) {
      expect(() => profileBaseline('memoryGrowth', [report(invalid)], desktop.target)).toThrow();
    }
    const unsupported = ['combinedPeakMiB', 'retainedRssMiB'];
    const partial = { combinedPeakMiB: null, retainedRssMiB: null, unsupported };
    const runs = [report(partial), report({ ...partial, unsupported: [...unsupported].reverse() })];
    const { cases } = profileBaseline('memoryGrowth', runs, desktop.target);
    expect(cases.small).toMatchObject({ ...partial, runs: 2, peakRssMiB: 160, combinedRetainedMiB: 30 });
    expect(() => profileBaseline('memoryGrowth', [...runs, report({})], desktop.target)).toThrow(/support/i);
    const full = profileBaseline('memoryGrowth', [report({})], desktop.target).cases.small;
    expect(() => assertProfileSupport('memoryGrowth', 'small', full, cases.small)).toThrow(/support mismatch/i);
    expect(() => assertProfileSupport('memoryGrowth', 'small', cases.small, full)).toThrow(/support mismatch/i);
    expect(() => assertProfileSupport('memoryGrowth', 'small', { ...cases.small, unsupported: [] }, cases.small))
      .toThrow(/unsupported/i);
  });

  it('gates the same growth measurements on desktop and TV, excluding renderer lifetime peaks', async () => {
    const { profileBaseline } = await import('./profile-baseline.ts');
    const report = {
      revision: 'r1', profiles: { small: { ...profile, cpuRate: 1, browserVersion: '1',
        ...device, appVersion: '1', quotaBytes: 1000 } },
      results: [{ ...growth(120), rendererHighWaterMiB: 350 }],
    };
    const expected = ['heapPeakMiB', 'heapRetainedMiB', 'peakRssMiB', 'retainedRssMiB',
      'combinedPeakMiB', 'combinedRetainedMiB', 'firstCandidateMs', 'allResultsMs'];
    for (const target of [desktop.target, television.target]) {
      const { paths } = profileBaseline('memoryGrowth', [{ ...report, target }], target);
      expect(paths.sort()).toEqual(expected.map(key => `memoryGrowth.small.${key}`).sort());
    }
  });

  it('rejects incomplete write phases and detects even one write on a zero-write launch', async () => {
    const { save, read, run } = await setup();
    await save('cache-writes-latest.json', writes);
    await run('--cache-writes', '--update');
    const saved = await read();
    expect(saved.cacheWrites).toMatchObject({ small: { warm: { cacheTx: 0 } } });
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
    expect(before.catalog).toEqual({ small: {
      profile: options.profiles.small, runs: 1, warmMiB: 1, renewalTx: 1,
    } });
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

  it('keeps TV catalog renewal gates when the device cannot measure backing storage', async () => {
    const { profileBaseline } = await import('./profile-baseline.ts');
    const profile = { movies: 10, categories: 2, browserVersion: device.userAgent, cpuRate: 1,
      modelName: device.modelName, sdkVersion: device.sdkVersion, screen: device.screen, appVersion: '1', quotaBytes: 1000 };
    const report = {
      ...television, revision: 'r1', profiles: { movies: profile },
      results: [{ label: 'movies', warmMiB: null, coldMiB: null, jumpMiB: null, renewalTx: 1, renewed: 2 }],
      unsupported: ['catalog.movies.coldMiB', 'catalog.movies.warmMiB', 'catalog.movies.jumpMiB'],
    };
    const { cases, paths } = profileBaseline('catalog', [report], television.target);
    expect(cases.movies).toEqual({ profile, runs: 1, revision: 'r1', warmMiB: null, renewalTx: 1, unsupported: ['warmMiB'] });
    expect(paths).toContain('catalog.movies.renewalTx');
    expect(() => profileBaseline('catalog', [{ ...report, unsupported: [] }], television.target)).toThrow(/unsupported/);
    expect(() => profileBaseline('catalog', [{ ...report, revision: undefined }], television.target)).toThrow(/revision/);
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
    expect((await read()).catalog).toMatchObject({ small: { warmMiB: -0.1 } });
    await save('catalog-latest.json', [{ ...sample, warmMiB: 0.1 }], options);
    expect((await run('--catalog')).stdout).toMatch(/warmMiB.*\+200\.0%/);
    for (const invalid of [{ warmMiB: null }, { warmMiB: -0.1, renewalTx: -1 }]) {
      await save('catalog-latest.json', [{ ...sample, ...invalid }], options);
      await expect(run('--catalog', '--update')).rejects.toThrow(/Incomplete/);
    }
  });

  it('isolates TV profiles from desktop reports, other profiles and ordinary TV measurements', async () => {
    const { save, read, run, runSelected } = await setup();
    const desktopBaseline = await read();
    const file = path.join(dir, 'benchmarks', 'tv-baseline.json');
    const original = {
      ...television, suites: { startup: { hoverFrameMs: 40 } },
      render: { version: 2, target: television.target, scenes: {} }, memoryGrowth: { other: { runs: 2 } },
    };
    await writeFile(file, formatBaseline(original));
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
    await expect(runSelected('account-m', '--tv', '--cache-writes', '--update')).rejects.toThrow(/selection mismatch/);
    expect((await readBaseline(file)).cacheWrites).toBeUndefined();
    await run('--tv', '--cache-writes', '--update');
    const updated = await readBaseline(file);
    expect(updated).toMatchObject({
      ...original, memoryGrowth: { ...original.memoryGrowth, small: { peakRssMiB: 260, maxPeakRssMiB: 260 } },
      cacheWrites: { small: { warm: { cacheTx: 0 } } },
    });
    const withDevice = (fields: object) => ({ ...metadata, profiles: { small: { ...metadata.profiles.small, ...fields } } });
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
    expect(await readBaseline(file)).toEqual(updated);
    expect(await read()).toEqual(desktopBaseline);
  });

  it('refuses to move a full TV baseline and its independent profiles to another model', async () => {
    const { save, run } = await setup();
    const file = path.join(dir, 'benchmarks', 'tv-baseline.json');
    const original = { ...television, suites: { memory: { footprint: memoryFootprint(device) } } };
    await writeFile(file, formatBaseline(original));
    const metadata = {
      target: 'webos-tv', revision: 'r1',
      profiles: { small: { ...profile, modelName: 'tv1', sdkVersion: '1', appVersion: '1', browserVersion: '1', quotaBytes: 1000 } },
    };
    await save('tv-cache-writes-latest.json', writes, metadata);
    await run('--tv', '--cache-writes', '--update');
    const before = await readBaseline(file);
    const other = { ...device, modelName: 'tv2' };
    await save('tv-latest.json', [], {
      ...television, device: other, suites: { memory: { footprint: memoryFootprint(other) } },
    });
    await expect(run('--tv', '--update')).rejects.toThrow(/TV model mismatch/i);
    expect(await readBaseline(file)).toEqual(before);
    await run('--tv', '--cache-writes');
  });

  it('reports optional TV cache and RSS context without gating it', async () => {
    const { save, run } = await setup();
    const file = path.join(dir, 'benchmarks', 'tv-baseline.json');
    await writeFile(file, formatBaseline({ ...television, suites: {} }));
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

describe.each(['desktop', 'TV'])('%s memory footprint', platform => {
  const tv = platform === 'TV';
  const prefix = tv ? 'tv-' : '';
  const footprint = memoryFootprint(tv ? device : undefined);
  const report = (sample: object) => ({
    ...(tv ? television : desktop),
    suites: { memory: { footprint: sample } },
  });
  async function setup() {
    dir = await workspace();
    const output = path.join(dir, 'test-output', 'benchmarks');
    const file = path.join(dir, 'benchmarks', `${prefix}baseline.json`);
    const baseline = {
      ...report(footprint), render: { version: 2, target: tv ? television.target : desktop.target, scenes: {} },
      memoryGrowth: { other: {} },
      suites: { memory: { footprint, afterLeave: { search: { workersAfter: 0 } } } },
    };
    await writeFile(file, formatBaseline(baseline));
    return {
      baseline,
      read: () => readBaseline(file),
      save: (sample: object, full = false) => writeFile(path.join(output, `${prefix}${full ? '' : 'footprint-'}latest.json`),
        JSON.stringify(full ? { ...baseline, suites: { memory: { ...baseline.suites.memory, footprint: sample } } }
          : report(sample))),
      run: (...args: string[]) => promisify(execFile)(process.execPath, [compare, ...(tv ? ['--tv'] : []), ...args], { cwd: dir }),
    };
  }

  it('rejects a small page regression and larger worker, parser and image regressions even in a full run', async () => {
    const { save, run } = await setup();
    const worse = { ...footprint, pageMiB: 105, workerMiB: 78, m3uAllocatedMiB: 390,
      xmltvAllocatedMiB: 184, posterWidthPx: 500 };
    for (const full of [false, true]) {
      await save(worse, full);
      await expect(run(...(full ? [] : ['--footprint']))).rejects.toMatchObject({
        code: 1, stdout: expect.stringMatching(/pageMiB.*REGRESSION[\s\S]*workerMiB.*REGRESSION[\s\S]*m3uAllocatedMiB.*REGRESSION[\s\S]*xmltvAllocatedMiB.*REGRESSION[\s\S]*posterWidthPx.*REGRESSION/),
      });
    }
  });

  it.each([false, true])('rejects missing or changed workloads before updating (full: %s)', async full => {
    const { baseline, save, run, read } = await setup();
    for (const change of [
      { profile: { ...footprint.profile, liveEntries: undefined } },
      { profile: { ...footprint.profile, programmeTotal: 5000 } },
      { profile: { ...footprint.profile, heap: tv ? 'js-and-backing' : 'js-only' } },
      { indexedProgrammes: 9999 },
    ]) {
      await save({ ...footprint, ...change }, full);
      await expect(run(...(full ? [] : ['--footprint']), '--update')).rejects.toThrow(`Incomplete ${platform} memory footprint`);
      expect(await read()).toEqual(baseline);
    }
  });

  it('accepts the exact allocation allowance but rejects the next hundredth of a MiB', async () => {
    const { save, run } = await setup();
    await save({ ...footprint, xmltvAllocatedMiB: 168 });
    await run('--footprint', '--update');
    await save({ ...footprint, xmltvAllocatedMiB: 184.8 });
    await run('--footprint');
    await save({ ...footprint, xmltvAllocatedMiB: 184.81 });
    await expect(run('--footprint')).rejects.toMatchObject({ stdout: expect.stringMatching(/xmltvAllocatedMiB.*REGRESSION/) });
  });

  it('allows exactly 1.25 MiB of page growth but not another hundredth', async () => {
    const { save, run } = await setup();
    await save({ ...footprint, pageMiB: 104.25 });
    await run('--footprint');
    await save({ ...footprint, pageMiB: 104.26 });
    await expect(run('--footprint')).rejects.toMatchObject({ stdout: expect.stringMatching(/pageMiB.*REGRESSION/) });
  });

  it('keeps JS heap gates when backing storage is explicitly unavailable', async () => {
    const { save, run } = await setup();
    const sample = { ...footprint, pageMiB: null, workerMiB: null, unsupported: ['pageMiB', 'workerMiB'] };
    await save({ ...sample, unsupported: [] });
    await expect(run('--footprint', '--update')).rejects.toThrow(/Incomplete/);
    await save(sample);
    await run('--footprint', '--update');
    await save({ ...sample, pageHeapMiB: 100 });
    await expect(run('--footprint')).rejects.toMatchObject({ stdout: expect.stringMatching(/pageHeapMiB.*REGRESSION/) });
    await save(footprint);
    await expect(run('--footprint')).rejects.toThrow(/support mismatch/);
  });

  it.runIf(tv)('refuses to update a different TV model even if the report is internally consistent', async () => {
    const { baseline, read, run } = await setup();
    const other = { ...device, modelName: 'model2' };
    const sample = { ...footprint, profile: footprintProfile('1', other) };
    await writeFile(path.join(dir, 'test-output', 'benchmarks', 'tv-footprint-latest.json'),
      JSON.stringify({ ...report(sample), device: other }));
    await expect(run('--footprint', '--update')).rejects.toThrow('TV model mismatch');
    expect(await read()).toEqual(baseline);
  });

  it('checks the workload and updates only the footprint from a complete sample', async () => {
    const { baseline, save, run, read } = await setup();
    await save({ ...footprint, profile: { ...footprint.profile, browserVersion: '2' } });
    await expect(run('--footprint')).rejects.toThrow(tv ? 'Incomplete TV memory footprint' : 'profile mismatch');
    await save({ ...footprint, workerMiB: undefined });
    await expect(run('--footprint', '--update')).rejects.toThrow(`Incomplete ${platform} memory footprint`);
    expect(await read()).toEqual(baseline);
    const next = { ...footprint, pageMiB: 104 };
    await save(next);
    await run('--footprint');
    await run('--footprint', '--update');
    baseline.suites.memory.footprint = next;
    expect(await read()).toEqual(baseline);
  });
});

describe('compare --interactive', () => {
  it('rechecks an early result against the current tolerance and baseline using the saved samples', async () => {
    dir = await workspace();
    const interactive = { networks: ['link'], flows: ['searchSteady'], runs: 5, minRounds: 3 };
    const report = (values: number[]) => ({
      ...desktop, interactive, suites: { interactive: { link: { searchSteady: aggregateInteractiveRuns(
        values.map(ms => ({
          live: { appInteractiveMs: ms }, heap: { totalPeakMiB: 20, totalRetainedMiB: 10 },
          search: { inputReadyMs: 10, firstCandidateMs: 40, allResultsMs: 100 },
        })),
      ) } } },
    });
    const base = path.join(dir, 'benchmarks', 'baseline.json');
    const latest = path.join(dir, 'test-output', 'benchmarks', 'interactive-latest.json');
    const run = (tolerance: number) => promisify(execFile)(process.execPath, [compare, '--interactive'], {
      cwd: dir, env: { ...process.env, BENCHMARK_TOLERANCE: String(tolerance) },
    });
    await writeFile(base, formatBaseline(report([2000])));
    const early = report([2000, 2200, 2350]);
    await writeFile(latest, JSON.stringify(early));
    await run(0.2);
    await expect(run(0.15)).rejects.toThrow(/Inconclusive.*searchSteady/);
    await writeFile(base, formatBaseline(report([1900])));
    await expect(run(0.2)).rejects.toThrow(/Inconclusive.*searchSteady/);
    early.suites.interactive.link.searchSteady.live.appInteractiveMs.samples.pop();
    await writeFile(latest, JSON.stringify(early));
    await expect(run(0.3)).rejects.toThrow(/samples/);
    await writeFile(latest, JSON.stringify(report([2000, 2200, 2350, 2400, 2400])));
    await expect(run(0.15)).rejects.toMatchObject({ stdout: expect.stringContaining('REGRESSION') });
  });

  it('compares only the requested network and flow without dropping workload checks', async () => {
    dir = await workspace();
    const env = { ...process.env, BENCHMARK_SUITE: 'interactive', BENCHMARK_SCENE: 'searchCold',
      BENCHMARK_NETWORK: '50mbps' };
    const target = path.join(dir, reportDirectory(env));
    await mkdir(target, { recursive: true });
    const config = { networks: ['50mbps'], flows: ['searchCold'], runs: 5 };
    const flow = (ms: number) => ({
      live: { appInteractiveMs: { p50: 10 } },
      heap: { totalPeakMiB: { p50: 4 }, totalRetainedMiB: { p50: 3 } },
      search: { firstCandidateMs: { p50: ms }, allResultsMs: { p50: 200 }, inputReadyMs: { p50: 1 } },
      idb: { readsPerCatalogRequest: { p50: 2 }, commitsPerCatalogRequest: { p50: 1 } },
    });
    const baseline = { ...desktop, interactive: { ...config, networks: ['unthrottled', '50mbps'],
      flows: ['m3u', 'searchCold'], warmNetwork: 'unthrottled' },
      suites: { interactive: { unthrottled: { searchCold: flow(100) }, '50mbps': {
        m3u: { live: { interactiveMs: { p50: 100 } } }, searchCold: flow(100),
      } } } };
    await writeFile(path.join(dir, 'benchmarks', 'baseline.json'), formatBaseline(baseline));
    const measure = async (ms: number, runs = 5) => {
      await writeFile(path.join(target, 'interactive-latest.json'), JSON.stringify({
        ...desktop, interactive: { ...config, runs }, suites: { interactive: { '50mbps': { searchCold: flow(ms) } } },
      }));
      return promisify(execFile)(process.execPath, [compare], { cwd: dir, env });
    };
    expect((await measure(100)).stdout).toContain('interactive.50mbps.searchCold.search.firstCandidateMs');
    await expect(measure(300)).rejects.toMatchObject({ stdout: expect.stringContaining('REGRESSION') });
    await expect(measure(100, 1)).rejects.toThrow(/configuration mismatch/);
  });

  it('refuses to compare or merge standalone TV results across devices sharing a browser', async () => {
    dir = await workspace();
    const file = path.join(dir, 'benchmarks', 'tv-baseline.json');
    const report = { ...television, interactive: { networks: [] }, suites: { memory: { afterLeave: {} } } };
    const original = formatBaseline(report);
    await writeFile(file, original);
    for (const suite of ['interactive', 'after-leave']) {
      await writeFile(path.join(dir, 'test-output', 'benchmarks', `tv-${suite}-latest.json`),
        JSON.stringify({ ...report, device: { ...device, modelName: 'tv2' } }));
      await expect(promisify(execFile)(process.execPath,
        [compare, '--tv', `--${suite}`, ...(suite === 'after-leave' ? ['--update'] : [])], { cwd: dir }))
        .rejects.toThrow(/TV device mismatch/);
    }
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('skips a metric that neither report records', async () => {
    // Worker throttle mode records no projection in either report.
    const report = {
      ...desktop,
      interactive: { networks: ['unthrottled'], workerThrottle: true },
      suites: { interactive: { unthrottled: {} } },
    };
    dir = await workspace();
    await writeFile(path.join(dir, 'benchmarks', 'baseline.json'), formatBaseline(report));
    await writeFile(path.join(dir, 'test-output', 'benchmarks', 'interactive-latest.json'), JSON.stringify(report));
    await expect(promisify(execFile)(process.execPath, [compare, '--interactive'], { cwd: dir }))
      .resolves.toBeDefined();
  });
});

describe('compare', () => {
  const report = (suites: object) => ({
    ...desktop,
    scale: 10,
    cpuRate: 4,
    browser: 'b',
    keySamples: 3,
    querySamples: 1,
    suites,
  });
  const run = async (baseline: object, latest: object) => {
    dir = await workspace();
    await writeFile(path.join(dir, 'benchmarks', 'baseline.json'), formatBaseline(report(baseline)));
    await writeFile(path.join(dir, 'test-output', 'benchmarks', 'latest.json'), JSON.stringify(report(latest)));
    return promisify(execFile)(process.execPath, [compare], { cwd: dir });
  };

  it('gates first, repeated and changed group orders independently of startup', async () => {
    const sample = (ms: number) => ({
      groups: { startupMs: 500, customOrderColdMs: ms, customOrderWarmMs: ms, customOrderChangedMs: ms },
    });
    await expect(run(sample(2), sample(30))).rejects.toMatchObject({
      stdout: expect.stringMatching(/customOrderColdMs.*REGRESSION[\s\S]*customOrderWarmMs.*REGRESSION[\s\S]*customOrderChangedMs.*REGRESSION/),
    });
    await run(sample(1), sample(1.3));
    await expect(run(sample(1), sample(1.9))).rejects.toMatchObject({
      stdout: expect.stringMatching(/customOrderWarmMs.*REGRESSION/),
    });
  });

  it('blocks slower startup, cold loading, group startup and growing playlist heaps', async () => {
    const sample = (ms: number, heap: number, parse = 200) => ({
      startup: { readyMs: ms }, coldLoad: { readyMs: ms }, groups: { startupMs: ms },
      parsers: { m3u: { durationMs: parse }, xmltv: { durationMs: parse } },
      memory: { largePlaylist: { peakHeapMiB: heap, retainedHeapMiB: heap } },
    });
    await run(sample(500, 32), sample(600, 40));
    await expect(run(sample(500, 32), sample(601, 41))).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringMatching(/startup.readyMs.*REGRESSION[\s\S]*coldLoad.readyMs.*REGRESSION[\s\S]*groups.startupMs.*REGRESSION/),
    });
    await expect(run(sample(500, 32), sample(500, 41))).rejects.toMatchObject({
      stdout: expect.stringMatching(/peakHeapMiB.*REGRESSION[\s\S]*retainedHeapMiB.*REGRESSION/),
    });
    await expect(run(sample(500, 32), sample(500, 32, 235))).rejects.toMatchObject({
      stdout: expect.stringMatching(/m3u.durationMs.*REGRESSION[\s\S]*xmltv.durationMs.*REGRESSION/),
    });
  });

  it('warns on slower settling, accumulated long tasks, DOM and worker growth without failing', async () => {
    const sample = (ms: number, nodes: number, workers: number) => ({
      startup: { settle: { settledMs: ms, longTaskTotalMs: ms } }, nodes,
      memory: { afterLeave: { search: { workersHeld: workers } } },
    });
    const { stdout } = await run(sample(200, 1000, 1), sample(350, 1300, 2));
    for (const name of ['settledMs', 'longTaskTotalMs', 'nodes', 'workersHeld']) {
      expect(stdout).toMatch(new RegExp(`${name}.*WARNING`));
    }
    expect(stdout).not.toContain('REGRESSION');
    expect((await run(sample(200, 1000, 1), sample(203, 1001, 1))).stdout).not.toContain('WARNING');
  });

  it('does not warn that RSS grew when both refresh runs released memory', async () => {
    const refresh = (rssGrowthMiB: number) => ({ memory: { largePlaylistRefresh: { rssGrowthMiB } } });
    expect((await run(refresh(-200), refresh(-33))).stdout).not.toContain('WARNING');
    expect((await run(refresh(-200), refresh(16))).stdout).toMatch(/rssGrowthMiB.*WARNING/);
  });

  it('accepts exact decimal heap limits for both gates and warnings', async () => {
    const memory = (a: number, b: number) => ({ memory: { usedHeapMiB: a, rssMiB: b } });
    const { stdout } = await run(memory(8.1, 88), memory(16.1, 101.2));
    expect(stdout).not.toContain('WARNING');
    await expect(run(memory(8.1, 88), memory(16.11, 101.21))).rejects.toMatchObject({
      stdout: expect.stringMatching(/usedHeapMiB.*REGRESSION[\s\S]*rssMiB.*WARNING/),
    });
  });

  it('fails rather than reporting a measured metric missing from the baseline as new', async () => {
    await expect(run({}, { epg: { firstFrameMs: 16.7 } })).rejects.toMatchObject({
      stderr: expect.stringMatching(/Missing metric: epg\.firstFrameMs/i),
    });
  });

  it('compares XMLTV timings only under the same retention policy', async () => {
    const sample = (maxProgrammes: number) => ({
      parsers: { xmltvPipeline: { durationMs: 100, retention: { maxProgrammes, pastWeight: 2, holdForCache: true } } },
    });
    await run(sample(100), sample(100));
    await expect(run({ parsers: { xmltvPipeline: { durationMs: 100 } } }, sample(100)))
      .rejects.toThrow(/XMLTV retention policy mismatch/);
    await expect(run(sample(100), sample(200))).rejects.toThrow(/XMLTV retention policy mismatch/);
  });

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
    const growth = (heapGrowthMiB: number) => ({ memory: { largePlaylistRefresh: { heapGrowthMiB } } });
    await expect(run(growth(0.2), growth(6))).resolves.toBeDefined();
  });

  it('fails a refresh that keeps one stale list, which the rounds after it hide', async () => {
    const refresh = (firstRefreshHeapDeltaMiB: number) => ({
      memory: { largePlaylistRefresh: { firstRefreshHeapDeltaMiB, heapGrowthMiB: 0.2 } },
    });
    await expect(run(refresh(1), refresh(6))).resolves.toBeDefined();
    await expect(run(refresh(1), refresh(30))).rejects.toThrow();
  });

  it('refuses to gate refresh heap measured over a different shape', async () => {
    const refresh = (rounds: number) => ({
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
    const growth = (heapGrowthMiB: number) => ({ memory: { largePlaylistRefresh: { heapGrowthMiB } } });
    await expect(run(growth(0.2), growth(30))).rejects.toThrow();
  });

  const leave = (search: typeof kept) => ({ memory: { afterLeave: { search } } });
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
    const guide = (channels: number) => ({
      memory: { afterLeave: { guide: { ...kept, channels, programmes: 72, offsetMinutes: 60 } } },
    });
    await expect(run(guide(2000), guide(2000))).resolves.toBeDefined();
    await expect(run(guide(2000), guide(500)))
      .rejects.toThrow('memory.afterLeave.guide channels mismatch: baseline=2000, latest=500');
  });
});

describe('compare --after-leave', () => {
  const report = (afterLeave: object, extra: object = {}) => ({
    ...desktop,
    scale: 10,
    cpuRate: 4,
    browser: 'b',
    keySamples: 3,
    querySamples: 1,
    suites: { memory: { afterLeave }, ...extra },
  });
  const kept = { pageRetainedMiB: 1, workerRetainedMiB: 0, workersAfter: 0 };
  const run = async (baseline: ReturnType<typeof report>, latest: ReturnType<typeof report>, update = false) => {
    dir = await workspace();
    await writeFile(path.join(dir, 'benchmarks', 'baseline.json'), formatBaseline(baseline));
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

  it('rejects an after-leave update at a different CPU rate without changing core', async () => {
    const baseline = report({ search: kept });
    const latest = { ...report({ guide: kept }), cpuRate: 6, host: { ...host, rate: 6, measuredMs: 36 } };
    await expect(run(baseline, latest, true)).rejects.toThrow(/CPU rate mismatch/);
    expect(await readFile(path.join(dir, 'benchmarks', 'baseline.json'), 'utf8')).toBe(formatBaseline(baseline));
  });

  it('replaces only the scenarios the run measured', async () => {
    const old = { ...kept, pageRetainedMiB: 3 };
    const baseline = report({ search: old, guide: old }, { epg: { firstFrameMs: 10 } });
    await run(baseline, report({ guide: kept }), true);
    const merged = await readBaseline(path.join(dir, 'benchmarks', 'baseline.json'));
    expect(merged.suites).toEqual({ epg: { firstFrameMs: 10 }, memory: { afterLeave: { search: old, guide: kept } } });
  });
});

describe('compare memory budget', () => {
  const runCompare = async (mode: string | null, file: string, latest: Record<string, unknown>) => {
    dir = await workspace();
    await writeFile(path.join(dir, 'benchmarks', `${mode === '--tv' ? 'tv-' : ''}baseline.json`), formatBaseline(latest));
    await writeFile(path.join(dir, 'test-output', 'benchmarks', file), JSON.stringify(latest));
    const { stdout } = await promisify(execFile)(process.execPath, [compare, ...(mode ? [mode] : [])], { cwd: dir });
    return stdout;
  };

  it('reports an over-budget interactive peak without failing the comparison', async () => {
    const stdout = await runCompare('--interactive', 'interactive-latest.json', {
      ...desktop,
      interactive: { networks: ['unthrottled'] },
      suites: { interactive: { unthrottled: { m3u: { heap: { totalPeakMiB: { p50: 400, max: 410 } } } } } },
    });
    expect(stdout).toMatch(/interactive\.unthrottled\.m3u\.heap\.totalPeakMiB +400\.0 +160\.0% +410\.0 +164\.0% OVER BUDGET/);
  });

  it('reports an over-budget TV high water without failing the comparison', async () => {
    const stdout = await runCompare('--tv', 'tv-latest.json', {
      ...television, scale: 1,
      suites: { memory: { highWaterMiB: 300, largePlaylist: { rendererHighWaterMiB: 300 } } },
    });
    expect(stdout).toMatch(/memory\.highWaterMiB +300\.0 +120\.0% +OVER BUDGET/);
    expect(stdout).not.toContain('rendererHighWaterMiB');
  });

  it('says so when a plain desktop run has no budget metrics, ignoring a merged interactive part', async () => {
    const report = {
      ...desktop,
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
